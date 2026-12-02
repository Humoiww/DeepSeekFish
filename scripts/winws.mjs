#!/usr/bin/env node
import {createHash,randomBytes} from 'node:crypto';
import {createReadStream,constants} from 'node:fs';
import {lstat,mkdtemp,open,readdir,rename,rm} from 'node:fs/promises';
import {request} from 'node:http';
import path from 'node:path';
import {StringDecoder} from 'node:string_decoder';
import {setTimeout as delay} from 'node:timers/promises';
import {parseArgs} from 'node:util';

const socketPath=process.env.FISH_WINDOWS_DEV_SOCKET??'/run/deepseekfish-windows-dev.sock';
const chunkLimit=256*1024;
const maxUpload=64*1024*1024;
const maxText=256*1024;
const hashPattern=/^[0-9a-f]{64}$/i;
const uuidPattern=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const usage="winws [--json] status|env|jobs|job|ls|stat|read|write|mkdir|mv|rm|pull|push|sync|run|logs|cancel|worker";
const string={type:'string'};
const flag={type:'boolean'};

class RemoteError extends Error{
 constructor(code,message,jobId){
  super(message);
  this.code=code;
  this.jobId=jobId;
 }
}

function rpc(route,input,signal){
 const payload=input===undefined?undefined:Buffer.from(JSON.stringify(input));
 const timeout=AbortSignal.timeout(13_000);
 return new Promise((resolve,reject)=>{
  const req=request({socketPath,path:route,method:payload===undefined?'GET':'POST',agent:false,
   signal:signal?AbortSignal.any([signal,timeout]):timeout,
   headers:payload&&{'Content-Type':'application/json','Content-Length':payload.length}},res=>{
   const parts=[];
   let size=0;
   res.on('error',reject);
   res.on('data',part=>{
    size+=part.length;
    if(size>2*1024*1024+4096)res.destroy(new Error('Windows workspace response exceeds the size limit'));
    else parts.push(part);
   });
   res.on('end',()=>{
    try{
     const data=JSON.parse(Buffer.concat(parts).toString('utf8'));
     if(res.statusCode!==200||data?.ok!==true){
      throw new RemoteError(data?.code??'WINDOWS_WORKSPACE_BRIDGE_FAILED',data?.detail??('HTTP '+res.statusCode));
     }
     resolve(data);
    }catch(error){reject(error);}
   });
  });
  req.on('error',reject);
  req.end(payload);
 });
}

function receipt(data){
 if(!uuidPattern.test(data?.jobId??'')||!['queued','leased','unknown','succeeded'].includes(data.status)){
  throw new Error('Invalid job receipt from the Windows workspace bridge');
 }
 return data;
}

async function jobStatus(jobId,signal){
 if(!uuidPattern.test(jobId))throw new Error('Expected a job UUID');
 return receipt(await rpc('/v1/dev/status',{jobId},signal));
}

async function submit(name,args,{waitMs=1800,signal}={}){
 const input={requestId:randomBytes(32).toString('hex'),function:name,args,waitMs};
 try{return receipt(await rpc('/v1/dev/submit',input,signal));}
 catch(error){
  if(signal?.aborted||!['ECONNRESET','EPIPE','ABORT_ERR'].includes(error.code))throw error;
  // Reuse the request ID if a receipt may have been lost after submission.
  return receipt(await rpc('/v1/dev/submit',input,signal));
 }
}

function checkPending(job,deadline){
 if(job.status==='unknown')throw new RemoteError('WINDOWS_WORKSPACE_RESULT_UNKNOWN','The original job has no confirmed result',job.jobId);
 if(Date.now()>=deadline)throw new RemoteError('WINDOWS_WORKSPACE_WAIT_TIMEOUT',
  job.workerOnline===false?'No compatible Windows Worker responded in time':'The Windows job has not finished',job.jobId);
}

function resultOf(job){
 const result=job.result;
 if(result?.ok!==true){
  throw new RemoteError(result?.error?.code??'WINDOWS_WORKSPACE_INVALID_RESULT',
   result?.error?.message??'The worker did not provide a success result',job.jobId);
 }
 return result;
}

async function finish(job,{signal,timeoutMs=90_000}={}){
 const deadline=Date.now()+timeoutMs;
 while(job.status!=='succeeded'){
  checkPending(job,deadline);
  await delay(350,undefined,{signal});
  job=await jobStatus(job.jobId,signal);
 }
 return job;
}

async function perform(name,args,options){
 return resultOf(await finish(await submit(name,args,options),options));
}

const fs=(op,args={})=>perform('workspace.fs',{op,...args});
const blob=(op,args={})=>perform('dev.blob',{op,...args});

function count(value,min,max,label){
 if(typeof value==='string'&&!/^\d+$/.test(value))throw new Error(label+' must be an integer');
 const parsed=Number(value);
 if(!Number.isSafeInteger(parsed)||parsed<min||parsed>max)throw new Error(label+' is out of range');
 return parsed;
}

function mode(value,allowed){
 if(!allowed.includes(value))throw new Error('Expected --mode '+allowed.join('|'));
 return value;
}

async function readInput(stream){
 const chunks=[];
 let size=0;
 for await(const chunk of stream){
  size+=chunk.length;
  if(size>maxText)throw new Error('Text exceeds 256 KiB. Use winws push for binary files.');
  chunks.push(chunk);
 }
 return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(Buffer.concat(chunks));
}

function isMissing(error){
 return /(?:^|[_-])(?:not[_-]found|missing|no[_-]such[_-]file)$/i.test(error.code??'');
}

function fileInfo(result){
 const totalBytes=result.totalBytes??result.bytes??result.size;
 if(!Number.isSafeInteger(totalBytes)||totalBytes<0||typeof result.sha256!=='string'||!hashPattern.test(result.sha256)){
  throw new Error('Invalid file size or SHA-256 from the Windows Worker');
 }
 return {totalBytes,sha256:result.sha256.toLowerCase()};
}

function decodeBase64(encoded,maxBytes){
 if(typeof encoded!=='string'||encoded.length>4*Math.ceil(maxBytes/3)){
  throw new Error('Invalid chunk from the Windows Worker');
 }
 const bytes=Buffer.from(encoded,'base64');
 if(bytes.toString('base64')!==encoded||bytes.length>maxBytes){
  throw new Error('Invalid chunk encoding from the Windows Worker');
 }
 return bytes;
}

function decodeChunk(result,byteOffset,maxBytes){
 const bytes=decodeBase64(result.dataBase64,maxBytes);
 if(result.byteOffset!==undefined&&result.byteOffset!==byteOffset||
   result.nextByteOffset!=null&&result.nextByteOffset!==byteOffset+bytes.length){
  throw new Error('Invalid chunk offset from the Windows Worker');
 }
 return bytes;
}

async function inspectLocal(file){
 const digest=createHash('sha256');
 let totalBytes=0;
 for await(const chunk of file.createReadStream({autoClose:false,start:0})){
  totalBytes+=chunk.length;
  if(totalBytes>maxUpload)throw new Error('Local upload exceeds 64 MiB');
  digest.update(chunk);
 }
 return {totalBytes,sha256:digest.digest('hex')};
}

async function localFile(name,callback){
 const file=await open(name,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  const stats=await file.stat();
  if(!stats.isFile()||stats.size>maxUpload)throw new Error('Expected a regular local file of at most 64 MiB');
  return await callback(file,await inspectLocal(file));
 }finally{await file.close();}
}

async function push(file,remotePath,writeMode,info){
 const {totalBytes,sha256}=info;
 const opened=await blob('write_start',{path:remotePath,totalBytes,expectedSha256:sha256,mode:writeMode});
 const {uploadId}=opened;
 if(!uuidPattern.test(uploadId??''))throw new Error('Worker returned an invalid upload ID');
 const bytes=Buffer.alloc(chunkLimit);
 const sentDigest=createHash('sha256');
 let byteOffset=0;
 try{
  while(byteOffset<totalBytes){
   const {bytesRead}=await file.read(bytes,0,Math.min(chunkLimit,totalBytes-byteOffset),byteOffset);
   if(!bytesRead)throw new Error('Local file changed during the upload');
   const chunk=bytes.subarray(0,bytesRead);
   sentDigest.update(chunk);
   await blob('write_chunk',{uploadId,byteOffset,dataBase64:chunk.toString('base64')});
   byteOffset+=bytesRead;
  }
  if(sentDigest.digest('hex')!==sha256)throw new Error('Local file changed during the upload');
  const committed=await blob('write_commit',{uploadId});
  if(committed.sha256!==undefined&&committed.sha256?.toLowerCase()!==sha256){
   throw new Error('Worker reported a different SHA-256 after commit');
  }
  return {ok:true,path:remotePath,totalBytes,sha256};
 }catch(error){
  try{await perform('dev.blob',{op:'write_abort',uploadId},{timeoutMs:10_000});}
  catch(abortError){process.stderr.write('Upload cleanup failed for '+uploadId+' ('+abortError.message+')\n');}
  throw error;
 }
}

async function pull(remotePath,localPath){
 const {totalBytes,sha256}=fileInfo(await blob('stat',{path:remotePath}));
 const scratch=await mkdtemp(path.join(path.dirname(path.resolve(localPath)),'.winws-'));
 const temporary=path.join(scratch,'download');
 const digest=createHash('sha256');
 try{
  const file=await open(temporary,'wx',0o600);
  try{
   let byteOffset=0;
   while(byteOffset<totalBytes){
    const maxBytes=Math.min(totalBytes-byteOffset,chunkLimit);
    const result=await blob('read_chunk',{path:remotePath,byteOffset,maxBytes,expectedSha256:sha256});
    const bytes=decodeChunk(result,byteOffset,maxBytes);
    if(!bytes.length)throw new Error('Remote file ended before its declared size');
    await file.writeFile(bytes);
    digest.update(bytes);
    byteOffset+=bytes.length;
   }
   if(digest.digest('hex')!==sha256)throw new Error('Remote file failed SHA-256 verification');
  }finally{await file.close();}
  await rename(temporary,localPath);
  return {ok:true,path:localPath,totalBytes,sha256};
 }finally{await rm(scratch,{recursive:true,force:true});}
}

const excluded=name=>/^(?:\.git$|node_modules$|__pycache__$|\.venv|\.env|\.video-cache$|\.dev-jobs$)/i.test(name);
const joinRemote=(parent,name)=>parent==='.'?name:parent+'/'+name;
function remoteComponent(name){
 if(typeof name!=='string'||!name||name==='.'||name==='..'||name.length>255||
   /[\\/:*?"<>|\u0000-\u001f]|[. ]$/u.test(name)||
   /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:\.|$)/iu.test(name)){
  throw new Error('Invalid Windows path component '+JSON.stringify(name));
 }
 return name;
}

async function optional(work){
 try{
  const result=await work();
  return result.exists===false?undefined:result;
 }catch(error){
  if(!isMissing(error))throw error;
 }
}

function entryType(entry){
 return entry?.kind??entry?.type;
}

async function sync(localDir,remoteDir,options){
 if(!(await lstat(localDir)).isDirectory())throw new Error('Expected a local directory');
 const parts=remoteDir==='.'?[]:remoteDir.split('/').map(remoteComponent);
 if(parts.some(excluded))throw new Error('Sync destination uses an excluded directory');
 const plan=[];
 const addDir=remote=>plan.push({action:'mkdir',path:remote});
 let cursor='.';
 let exists=true;
 for(const name of parts){
  cursor=joinRemote(cursor,name);
  const remote=exists?await optional(()=>fs('stat',{path:cursor})):undefined;
  exists=!!remote;
  if(remote&&entryType(remote)!=='directory')throw new Error(cursor+' is not a remote directory');
  if(!exists)addDir(cursor);
 }

 async function remoteEntries(remote){
  const result=await fs('list',{path:remote});
  if(!Array.isArray(result.entries)||result.truncated){
   throw new Error('A complete remote listing is required for --delete ('+remote+')');
  }
  return result.entries;
 }

 async function removeTree(remote){
  let kept=false;
  for(const entry of await remoteEntries(remote)){
   if(excluded(entry.name)){kept=true;continue;}
   if(await remove(joinRemote(remote,remoteComponent(entry.name)),entry))kept=true;
  }
  if(!kept)plan.push({action:'delete',path:remote});
  return kept;
 }

 async function remove(remote,entry){
  if(entryType(entry)==='directory')return removeTree(remote);
  if(entryType(entry)!=='file')throw new Error('Unexpected remote entry type for '+remote);
  plan.push({action:'delete',path:remote});
  return false;
 }

 async function walk(local,remote,remoteExists){
  const entries=(await readdir(local,{withFileTypes:true})).filter(entry=>!excluded(entry.name))
   .sort((a,b)=>a.name.localeCompare(b.name));
  const names=new Set();
  for(const entry of entries){
   const leaf=remoteComponent(entry.name),folded=leaf.toLowerCase();
   if(names.has(folded))throw new Error('Local names collide on Windows in '+local);
   names.add(folded);
   const source=path.join(local,leaf),target=joinRemote(remote,leaf);
   if(entry.isDirectory()){
    const current=remoteExists?await optional(()=>fs('stat',{path:target})):undefined;
    if(current&&entryType(current)!=='directory')throw new Error(target+' is not a remote directory');
    if(!current)addDir(target);
    await walk(source,target,!!current);
   }else if(entry.isFile()){
    const current=remoteExists?await optional(()=>blob('stat',{path:target})):undefined;
    const info=await localFile(source,(_file,info)=>info);
    if(!current||fileInfo(current).sha256!==info.sha256){
     plan.push({action:'push',path:target,source,mode:current?'overwrite':'create',sha256:info.sha256});
    }
   }else throw new Error('Unsupported local file type for '+source);
  }
  if(options.delete&&remoteExists){
   for(const entry of await remoteEntries(remote)){
    const leaf=remoteComponent(entry.name);
    if(!excluded(leaf)&&!names.has(leaf.toLowerCase()))await remove(joinRemote(remote,leaf),entry);
   }
  }
 }

 await walk(localDir,remoteDir,exists);
 if(!options['dry-run']){
  // Finish uploads before deleting old remote files.
  for(const change of plan.filter(change=>change.action!=='delete')){
   if(change.action==='mkdir')await fs('mkdir',{path:change.path});
   else await localFile(change.source,(file,info)=>{
    if(info.sha256!==change.sha256)throw new Error('Local file changed while planning sync: '+change.source);
    return push(file,change.path,change.mode,info);
   });
  }
  for(const change of plan.filter(change=>change.action==='delete'))await fs('delete',{path:change.path});
 }
 return {ok:true,dryRun:!!options['dry-run'],changes:plan};
}

function logReader(jobId,emit,signal){
 let byteOffset=0;
 const maxBytes=65536;
 return async({maxChunks=Infinity,ignoreMissing=false,tail}={})=>{
  for(let i=0;i<maxChunks;i++){
   let result;
   try{
    result=await perform('dev.logs',{targetJobId:jobId,byteOffset,maxBytes},{signal,timeoutMs:15_000});
   }catch(error){
    if(!ignoreMissing||error.code!=='LOG_NOT_FOUND')throw error;
    if(typeof tail==='string'&&tail.length)await emit(Buffer.from(tail,'utf8'),byteOffset);
    return;
   }
   const bytes=result.dataBase64==null&&typeof result.text==='string'?
    Buffer.from(result.text,'utf8'):decodeBase64(result.dataBase64,maxBytes);
   // The worker's byte cursor measures the file, even when decoding replaced bytes.
   const next=result.nextByteOffset??byteOffset+bytes.length;
   if(!Number.isSafeInteger(next)||next<byteOffset||next-byteOffset>maxBytes||
     result.byteOffset!==undefined&&result.byteOffset!==byteOffset||bytes.length>0&&next===byteOffset){
    throw new Error('Invalid log offset from the Windows Worker');
   }
   if(next===byteOffset)return;
   if(bytes.length)await emit(bytes,byteOffset);
   byteOffset=next;
   if(result.nextByteOffset===null||result.totalBytes===byteOffset)return;
  }
 };
}

function writeOut(stream,chunk){
 return new Promise((resolve,reject)=>stream.write(chunk,error=>error?reject(error):resolve()));
}

function stdout(data){
 return writeOut(process.stdout,JSON.stringify(data)+'\n');
}

function textOutput(stream){
 const decoder=new StringDecoder('utf8');
 return {
  emit:async bytes=>{const value=decoder.write(bytes);if(value)await writeOut(stream,value);},
  end:async()=>{const last=decoder.end();if(last)await writeOut(stream,last);},
 };
}

async function run(program,programArgs,options,json){
 const env=Object.fromEntries((options.env??[]).map(pair=>{
  const equals=pair.indexOf('=');
  if(equals<1)throw new Error('Expected --env KEY=VALUE');
  return [pair.slice(0,equals),pair.slice(equals+1)];
 }));
 const timeoutSec=count(options.timeout??(options.gpu?600:180),5,options.gpu?3600:900,'--timeout');
 const name=options.gpu?'dev.gpu_run':'dev.exec';
 const args={program,args:programArgs,cwd:options.cwd,env,timeoutSec};
 if(options['no-wait'])return submit(name,args,{waitMs:0});
 const output=textOutput(json?process.stderr:process.stdout);
 const controller=new AbortController();
 let job,interrupted,cancellation;
 function cancel(){
  if(!job||job.status==='succeeded'||cancellation)return;
  cancellation=perform('dev.cancel',{targetJobId:job.jobId,reason:'winws received '+interrupted},{timeoutMs:15_000})
   .then(()=>undefined,error=>error);
 }
 function interrupt(signal){
  if(interrupted)return;
  interrupted=signal;
  controller.abort();
  cancel();
 }
 const onInt=()=>interrupt('SIGINT'),onTerm=()=>interrupt('SIGTERM');
 process.on('SIGINT',onInt);
 process.on('SIGTERM',onTerm);
 try{
  job=await submit(name,args,{waitMs:0});
  if(interrupted)cancel();
  const read=logReader(job.jobId,output.emit,controller.signal);
  const deadline=Date.now()+(timeoutSec+90)*1000;
  while(job.status!=='succeeded'){
   controller.signal.throwIfAborted();
   checkPending(job,deadline);
   if(job.status==='leased')await read({maxChunks:4,ignoreMissing:true});
   await delay(350,undefined,{signal:controller.signal});
   job=await jobStatus(job.jobId,controller.signal);
  }
  const result=resultOf(job);
  await read({ignoreMissing:true,tail:result.tail});
  if(!Number.isSafeInteger(result.exitCode))throw new Error('Worker did not report a process exit code');
  process.exitCode=result.exitCode>=0&&result.exitCode<=255?result.exitCode:1;
  return job;
 }catch(error){
  if(!interrupted)throw error;
  const problem=cancellation?await cancellation:job?undefined:error;
  process.exitCode=interrupted==='SIGINT'?130:143;
  if(problem)process.stderr.write('Windows cancellation failed: '+problem.message+'\n');
  return {ok:!problem,jobId:job?.jobId,interrupted,exitCode:process.exitCode};
 }finally{
  process.off('SIGINT',onInt);
  process.off('SIGTERM',onTerm);
  await output.end();
 }
}

async function logs(jobId,options,json){
 const output=textOutput(process.stdout);
 const read=logReader(jobId,json?(bytes,byteOffset)=>stdout({jobId,byteOffset,dataBase64:bytes.toString('base64')}):output.emit);
 try{
  let job=await jobStatus(jobId);
  if(!options.follow){
   await read();
   return;
  }
  while(job.status==='queued'||job.status==='leased'){
   await read({maxChunks:4,ignoreMissing:true});
   await delay(500);
   job=await jobStatus(jobId);
  }
  if(job.status==='succeeded'){
   const result=resultOf(job);
   await read({ignoreMissing:true,tail:result.tail});
  }else{
   await read({maxChunks:4});
  }
 }finally{
  await output.end();
 }
}

const commands={
 status:[0,0,{},()=>rpc('/v1/status')],
 env:[0,0,{},()=>perform('dev.env',{})],
 jobs:[0,0,{limit:string},(_,{limit})=>rpc('/v1/dev/jobs',{limit:count(limit??20,1,50,'--limit')})],
 job:[1,1,{},([id])=>jobStatus(id)],
 ls:[0,1,{},([name='.'])=>fs('list',{path:name})],
 stat:[1,1,{},([name])=>fs('stat',{path:name})],
 read:[1,1,{},([name])=>fs('read_text',{path:name})],
 write:[1,1,{file:string,mode:string},async([name],options)=>fs('write_text',{
  path:name,mode:mode(options.mode??'overwrite',['create','overwrite','append']),
  content:await readInput(options.file?createReadStream(options.file):process.stdin),
 })],
 mkdir:[1,1,{},([name])=>fs('mkdir',{path:name})],
 mv:[2,2,{},([src,dst])=>fs('move',{path:src,destination:dst})],
 rm:[1,1,{},([name])=>fs('delete',{path:name})],
 pull:[2,2,{},([remote,local])=>pull(remote,local)],
 push:[2,2,{mode:string},([local,remote],options)=>localFile(local,(file,info)=>
  push(file,remote,mode(options.mode??'overwrite',['create','overwrite']),info))],
 sync:[2,2,{'dry-run':flag,delete:flag},([local,remote],options)=>sync(local,remote,options)],
 run:[0,0,{gpu:flag,cwd:string,timeout:string,env:{...string,multiple:true},'no-wait':flag}],
 logs:[1,1,{follow:flag},([id],options,json)=>logs(id,options,json)],
 cancel:[1,1,{reason:string},([id],options)=>perform('dev.cancel',{targetJobId:id,reason:options.reason})],
 worker:[1,3,{},([action,...args])=>{
  if(action==='status'&&!args.length)return perform('worker.manage',{op:'status'});
  if(action==='stage'&&args.length===2)return perform('worker.manage',{op:'stage_update',sourceDir:args[0],version:args[1]});
  if(action==='apply'&&args.length===1)return perform('worker.manage',{op:'apply_update',version:args[0]},{timeoutMs:180_000});
  if(action==='rollback'&&!args.length)return perform('worker.manage',{op:'rollback'},{timeoutMs:180_000});
  throw new Error('Expected worker status|stage <sourceDir> <version>|apply <version>|rollback');
 }],
};

const cli=process.argv.slice(2);
const separator=cli.indexOf('--');
const args=separator<0?cli:cli.slice(0,separator);
const json=args.includes('--json');

async function main(){
 const [name,...rest]=args.filter(arg=>arg!=='--json');
 if(!name||name==='--help'||name==='help'){
  if(json)await stdout({usage});
  else console.log(usage);
  return;
 }
 if(!Object.hasOwn(commands,name))throw new Error('Unknown command '+name+'. '+usage);
 const [min,max,options,execute]=commands[name];
 const {positionals,values}=parseArgs({args:rest,options,allowPositionals:true});
 if(positionals.length<min||positionals.length>max||separator>=0&&name!=='run'){
  throw new Error('Invalid positional arguments for '+name);
 }
 let result;
 if(name==='run'){
  const [program,...programArgs]=separator>=0?cli.slice(separator+1):[];
  if(!program)throw new Error('Expected winws run [options] -- <program> [args...]');
  result=await run(program,programArgs,values,json);
 }else result=await execute(positionals,values,json);
 if(result===undefined)return;
 if(json){await stdout(result);return;}
 if(name==='read'){
  const content=result.content??result.text??result.data?.content??result.data?.text;
  if(typeof content!=='string')throw new Error('Worker did not return text');
  await writeOut(process.stdout,content);
 }else if(name!=='run'||values['no-wait']||result.interrupted){
  console.log(JSON.stringify(result,null,2));
 }
}

try{await main();}
catch(error){
 const details={ok:false,error:{code:error.code??'WINWS_FAILED',message:error.message},jobId:error.jobId};
 if(json)await stdout(details);
 else console.error('winws: '+error.message+(error.jobId?' ('+error.jobId+')':''));
 process.exitCode=1;
}
