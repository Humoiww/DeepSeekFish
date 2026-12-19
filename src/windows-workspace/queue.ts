import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {isDeepStrictEqual} from 'node:util';
import {FishError} from '../types.js';
import {functionPolicies,object,readText,workspacePage,type FunctionName,type JsonObject,type Page} from './protocol.js';
import {videoFunctions} from './video-protocol.js';
import {singFunctions} from './sing-protocol.js';
import {videoStudioFunctions} from './video-studio-protocol.js';

type Row={
 id:string;owner:string;request_key:string;function_name:FunctionName;args_json:string;result_json:string|null;
 page_json:string|null;progress_json:string|null;idempotent_retryable:number;created_at:number;lease_token:string|null;
 lease_expires_at:number|null;finished_at:number|null;
};
const leaseMs=60_000;
const modelMetadataLimit=16*1024;
const progressOf=(row:Pick<Row,'progress_json'>):JsonObject|null=>row.progress_json?JSON.parse(row.progress_json):null;
const createdAt=(row:Pick<Row,'created_at'>)=>new Date(row.created_at).toISOString();
const finishedAt=(row:Pick<Row,'finished_at'>)=>row.finished_at===null?undefined:new Date(row.finished_at).toISOString();

export class WorkspaceQueue{
 private readonly db:DatabaseSync;
 constructor(file:string,private now:()=>number=Date.now){
  this.db=new DatabaseSync(file);
  this.db.exec(`
   PRAGMA busy_timeout=1000;
   PRAGMA journal_mode=WAL;
   PRAGMA synchronous=FULL;
   CREATE TABLE IF NOT EXISTS windows_jobs (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    request_key TEXT NOT NULL,
    function_name TEXT NOT NULL,
    args_json TEXT NOT NULL,
    result_json TEXT,
    page_json TEXT,
    progress_json TEXT,
    idempotent_retryable INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    lease_token TEXT,
    lease_expires_at INTEGER,
    finished_at INTEGER,
    UNIQUE(owner,request_key)
   );
   CREATE INDEX IF NOT EXISTS windows_jobs_claim
    ON windows_jobs(function_name,created_at) WHERE result_json IS NULL;
   CREATE INDEX IF NOT EXISTS windows_jobs_owner_recent ON windows_jobs(owner,created_at);
   CREATE UNIQUE INDEX IF NOT EXISTS windows_jobs_song_id ON windows_jobs(json_extract(args_json,'$.songId'))
    WHERE function_name='sing.generate';
  `);
  const columns=this.db.prepare('PRAGMA table_info(windows_jobs)').all();
  if(!columns.some(column=>column.name==='progress_json'))this.db.exec('ALTER TABLE windows_jobs ADD COLUMN progress_json TEXT');
 }
 close(){this.db.close();}
 private row(id:string):Row|undefined{
  return this.db.prepare('SELECT * FROM windows_jobs WHERE id=?').get(id) as Row|undefined;
 }

 submit(owner:string,requestKey:string,name:FunctionName,input:unknown,page?:Page){
  const policy=functionPolicies[name],args=policy.args(input),argsJson=JSON.stringify(args);
  const pageJson=page===undefined?null:JSON.stringify(workspacePage(page));
  this.db.exec('BEGIN IMMEDIATE');
  try{
   if(name==='dev.blob'&&owner.startsWith('gallery:')&&args.op==='stat'){
    // Completed gallery transfers are temporary retry receipts, not a second archive.
    this.db.prepare("DELETE FROM windows_jobs WHERE owner=? AND function_name='dev.blob' AND finished_at<?")
     .run(owner,this.now()-10*60_000);
   }
   if((name==='dev.logs'||name==='dev.cancel')&&
     !this.db.prepare('SELECT 1 FROM windows_jobs WHERE id=? AND owner=?').get(String(args.targetJobId),owner)){
    throw new FishError('WINDOWS_WORKSPACE_JOB_NOT_FOUND');
   }
   const prior=this.db.prepare('SELECT * FROM windows_jobs WHERE owner=? AND request_key=?').get(owner,requestKey) as Row|undefined;
   if(prior&&(prior.function_name!==name||prior.args_json!==argsJson||prior.page_json!==pageJson))throw new FishError('WINDOWS_WORKSPACE_REQUEST_CONFLICT');
   if(!prior&&(name==='sing.audio_chunk'||name==='sing.generate'&&typeof args.sourceSongId==='string')){
    const source=name==='sing.audio_chunk'?args.songId:args.sourceSongId;
    if(!this.db.prepare(`SELECT 1 FROM windows_jobs WHERE function_name='sing.generate' AND owner=?
     AND json_extract(args_json,'$.songId')=? AND json_extract(result_json,'$.ok')=1`).get(owner,String(source))){
     throw new FishError('WINDOWS_WORKSPACE_JOB_NOT_FOUND');
    }
   }
   if(!prior&&name==='sing.generate'&&this.db.prepare(`SELECT 1 FROM windows_jobs
    WHERE function_name='sing.generate' AND json_extract(args_json,'$.songId')=?`).get(String(args.songId))){
    throw new FishError('WINDOWS_WORKSPACE_REQUEST_CONFLICT');
   }
   const preparing=name==='video.prepare'&&!prior?this.db.prepare(`
    SELECT id FROM windows_jobs WHERE function_name='video.prepare' AND owner=? AND result_json IS NULL
    AND json_extract(args_json,'$.bvid')=? AND json_extract(args_json,'$.page')=? ORDER BY created_at LIMIT 1
   `).get(owner,String(args.bvid),Number(args.page)):undefined;
   const id=prior?.id??(preparing?String(preparing.id):randomUUID());
   if(!prior&&!preparing)this.db.prepare(`
    INSERT INTO windows_jobs(id,owner,request_key,function_name,args_json,page_json,idempotent_retryable,created_at)
    VALUES(?,?,?,?,?,?,?,?)
   `).run(id,owner,requestKey,name,argsJson,pageJson,Number(policy.retryable(args)),this.now());
   // A cancellation submitted before claim must win the race with the worker.
   // Once leased, only the worker can confirm termination of the process tree.
   if(name==='dev.cancel'&&!prior){
    const now=this.now();
    const cancelled=this.db.prepare(`UPDATE windows_jobs SET result_json=?,finished_at=?
     WHERE id=? AND owner=? AND function_name IN ('dev.exec','dev.gpu_run') AND lease_token IS NULL AND result_json IS NULL`)
     .run(JSON.stringify({ok:false,cancelled:true,error:{code:'CANCELLED',message:'Cancelled before claim'}}),now,String(args.targetJobId),owner);
    if(cancelled.changes)this.db.prepare('UPDATE windows_jobs SET result_json=?,finished_at=? WHERE id=?')
     .run(JSON.stringify({ok:true,cancelled:true}),now,id);
   }
   this.db.exec('COMMIT');
   return id;
  }catch(error){
   this.db.exec('ROLLBACK');
   throw error;
  }
 }

 claim(capabilities:readonly FunctionName[]){
  if(!capabilities.length)return null;
  const now=this.now(),leaseToken=randomUUID(),expires=now+leaseMs;
  const types=capabilities.map(()=>'?').join(',');
  const row=this.db.prepare(`
   UPDATE windows_jobs SET lease_token=?,lease_expires_at=?,progress_json=NULL
   WHERE id=(
    SELECT id FROM windows_jobs WHERE result_json IS NULL AND function_name IN (${types})
     AND (lease_token IS NULL OR (idempotent_retryable=1 AND lease_expires_at<=?))
    ORDER BY created_at,rowid LIMIT 1
   )
   RETURNING id,function_name,args_json
  `).get(leaseToken,expires,...capabilities,now) as Pick<Row,'id'|'function_name'|'args_json'>|undefined;
  return row?{jobId:row.id,function:row.function_name,args:JSON.parse(row.args_json) as JsonObject,
   leaseToken,leaseExpiresAt:new Date(expires).toISOString()}:null;
 }

 complete(id:string,leaseToken:string,input:unknown){
  const row=this.row(id);
  if(!row||row.lease_token!==leaseToken)throw new FishError('WINDOWS_WORKSPACE_LEASE_CONFLICT');
  const args=JSON.parse(row.args_json) as JsonObject;
  const result=functionPolicies[row.function_name].result(args,input);
  // An expired write lease still owns this job. Only a different lease or a
  // different completion can invalidate a late receipt.
  const updated=this.db.prepare(`
   UPDATE windows_jobs SET result_json=?,finished_at=?
   WHERE id=? AND lease_token=? AND result_json IS NULL RETURNING finished_at
  `).get(JSON.stringify(result),this.now(),id,leaseToken);
  const stored=updated?undefined:this.row(id);
  if(!updated&&(!stored?.result_json||stored.lease_token!==leaseToken||!isDeepStrictEqual(JSON.parse(stored.result_json),result))){
   throw new FishError('WINDOWS_WORKSPACE_LEASE_CONFLICT');
  }
  return {jobId:id,function:row.function_name,args,status:'succeeded',result,
   createdAt:new Date(row.created_at).toISOString(),finishedAt:new Date(Number(updated?.finished_at??stored!.finished_at)).toISOString()};
 }

 heartbeat(id:string,leaseToken:string,progress?:unknown){
  const progressJson=progress===undefined?null:JSON.stringify(progress);
  if(progress!==undefined&&(!object(progress)||!progressJson||Buffer.byteLength(progressJson)>4096)){
   throw new FishError('WINDOWS_WORKSPACE_INVALID_ARGS');
  }
  const expires=this.now()+leaseMs;
  const changed=this.db.prepare(`
   UPDATE windows_jobs SET lease_expires_at=?,progress_json=coalesce(?,progress_json)
   WHERE id=? AND lease_token=? AND result_json IS NULL
  `).run(expires,progressJson,id,leaseToken);
  if(!changed.changes)throw new FishError('WINDOWS_WORKSPACE_LEASE_CONFLICT');
  return {jobId:id,leaseExpiresAt:new Date(expires).toISOString()};
 }

 private delivery(row:Pick<Row,'lease_expires_at'|'lease_token'|'idempotent_retryable'>){
  const expired=row.lease_expires_at!==null&&row.lease_expires_at<=this.now();
  return !row.lease_token||expired&&row.idempotent_retryable?'queued':expired?'unknown':'leased';
 }

 progress({owner,excludeOwner}:{owner?:string;excludeOwner?:string}={}){
  const row=this.db.prepare(`
   SELECT id,function_name,progress_json FROM windows_jobs
   WHERE progress_json IS NOT NULL AND result_json IS NULL AND lease_expires_at>:now
    AND (:owner IS NULL OR owner=:owner) AND (:excludeOwner IS NULL OR owner<>:excludeOwner)
   ORDER BY lease_expires_at DESC LIMIT 1
  `).get({now:this.now(),owner:owner??null,excludeOwner:excludeOwner??null}) as
   Pick<Row,'id'|'function_name'|'progress_json'>|undefined;
  return row?{jobId:row.id,function:row.function_name,progress:progressOf(row)}:null;
 }

 activeJobs(limit=16,owner?:string){
  const rows=this.db.prepare(`
   SELECT id,function_name,progress_json,created_at,lease_expires_at FROM windows_jobs
   WHERE result_json IS NULL AND lease_expires_at>? AND (? IS NULL OR owner=?)
   ORDER BY lease_expires_at DESC,rowid DESC LIMIT ?
  `).all(this.now(),owner??null,owner??null,limit) as Pick<Row,'id'|'function_name'|'progress_json'|'created_at'|'lease_expires_at'>[];
  return rows.map(row=>({jobId:row.id,function:row.function_name,status:'leased',progress:progressOf(row),
   createdAt:createdAt(row),leaseExpiresAt:new Date(row.lease_expires_at!).toISOString()}));
 }

 devJobId(owner:string,requestId:string){
  const row=this.db.prepare('SELECT id FROM windows_jobs WHERE owner=? AND request_key=?').get(owner,requestId);
  if(!row)throw new FishError('WINDOWS_WORKSPACE_JOB_NOT_FOUND');
  return String(row.id);
 }

 devReceipt(owner:string,id:string,workerOnline:boolean|((name:FunctionName)=>boolean)){
  const row=this.row(id);
  if(!row||row.owner!==owner)throw new FishError('WINDOWS_WORKSPACE_JOB_NOT_FOUND');
  return {...this.summary(row),ok:true,workerOnline:typeof workerOnline==='boolean'?workerOnline:workerOnline(row.function_name),
   ...(row.result_json===null?{}:{result:JSON.parse(row.result_json) as JsonObject})};
 }

 listJobs(owner:string,limit:number){
  const rows=this.db.prepare(`
   SELECT id,function_name,progress_json,created_at,finished_at,lease_token,lease_expires_at,idempotent_retryable
   FROM windows_jobs WHERE owner=? ORDER BY created_at DESC,rowid DESC LIMIT ?
  `).all(owner,limit) as Omit<Row,'owner'|'request_key'|'args_json'|'page_json'|'result_json'>[];
  return rows.map(row=>this.summary(row));
 }

 private summary(row:Omit<Row,'owner'|'request_key'|'args_json'|'page_json'|'result_json'>){
  return {jobId:row.id,function:row.function_name,status:row.finished_at===null?this.delivery(row):'succeeded',
   progress:progressOf(row),createdAt:createdAt(row),finishedAt:finishedAt(row)};
 }

 videoReceipt(owner:string,id:string,workerOnline:boolean){
  return this.functionReceipt(owner,id,workerOnline,videoFunctions);
 }

 singReceipt(owner:string,id:string,workerOnline:boolean){
  return this.functionReceipt(owner,id,workerOnline,singFunctions);
 }
 studioReceipt(owner:string,id:string,workerOnline:boolean){
  const receipt=this.functionReceipt(owner,id,workerOnline,videoStudioFunctions);
  return {...receipt,pending:receipt.status!=='succeeded'};
 }

 private functionReceipt(owner:string,id:string,workerOnline:boolean,functions:readonly FunctionName[]){
  const row=this.row(id);
  if(!row||row.owner!==owner||!functions.includes(row.function_name)){
   throw new FishError('WINDOWS_WORKSPACE_JOB_NOT_FOUND');
  }
  const job={jobId:id,function:row.function_name,workerOnline,progress:row.progress_json?JSON.parse(row.progress_json):null};
  if(row.result_json===null)return {...job,status:this.delivery(row)};
  return {...job,status:'succeeded',result:JSON.parse(row.result_json)};
 }

 receipt(owner:string,id:string,workerOnline:boolean):JsonObject{
  const row=this.row(id);
  if(!row||row.owner!==owner||row.function_name!=='workspace.fs')throw new FishError('WINDOWS_WORKSPACE_JOB_NOT_FOUND');
  const {op,path}=JSON.parse(row.args_json) as {op:string;path:string};
  const job={jobId:id,op,path,workerOnline};
  if(row.result_json===null){
   const deliveryStatus=this.delivery(row);
   return {ok:false,isError:false,pending:true,deliveryStatus,...job,
    message:deliveryStatus==='unknown'?'执行结果未知。请查询原任务或核对文件，勿重复提交。':'已提交后台任务。可用 win_workspace_job_status 查原任务。'};
  }
  const result=JSON.parse(row.result_json) as JsonObject;
  if(result.ok===false){
   const error=result.error as {code:string;message:string};
   return {ok:false,isError:true,...job,error:error.code,message:error.message.slice(0,1024)};
  }
  const success={ok:true,isError:false,...job};
  if(op==='read_text'){
   const text=readText(result)!;
   const {offset,maxChars}=workspacePage(row.page_json===null?{}:JSON.parse(row.page_json));
   const characters=Array.from(text),end=Math.min(characters.length,offset+maxChars);
   return {...success,content:characters.slice(offset,end).join(''),offset,totalCharacters:characters.length,
    nextOffset:end<characters.length?end:null,truncated:end<characters.length};
  }
  const {status:_status,args:_args,ok:_ok,error:_error,isError:_isError,jobId:_id,op:_op,path:_path,
   deliveryStatus:_delivery,pending:_pending,workerOnline:_online,leaseToken:_lease,...metadata}=result;
  if(Buffer.byteLength(JSON.stringify(metadata))<=modelMetadataLimit)return {...metadata,...success};
  const entries=metadata.entries??(object(metadata.data)?metadata.data.entries:undefined);
  if(Array.isArray(entries)){
   const page:unknown[]=[];
   let bytes=0;
   for(const entry of entries){
    bytes+=Buffer.byteLength(JSON.stringify(entry))+1;
    if(bytes>modelMetadataLimit)break;
    page.push(entry);
   }
   return {...success,entries:page,totalEntries:entries.length,truncated:true};
  }
  return {...success,truncated:true,message:'Windows 已执行成功，返回的元数据超过工具显示上限。'};
 }
}
