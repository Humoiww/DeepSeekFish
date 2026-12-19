import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {PromptNumberGuard,privateQQNumbers} from '../agent/prompt-numbers.js';
import type {imageToolPlan} from '../agent/shared-tools.js';
import {sendFailure} from '../agent/tool-feedback.js';
import type {Config} from '../config.js';
import {diagnosticSafe,ProviderError} from '../diagnostics.js';
import {MAX_IMAGE_BYTES} from '../image/limits.js';
import {safePath} from '../paths.js';
import {readReference} from '../image/references.js';
import {imageMime} from '../memory/people.js';
import {hasNurseryToken} from '../nursery/client.js';
import type {QQImageClient} from '../qq/image-client.js';
import type {QQImageLibrary} from '../qq/image-library.js';
import type {QQMedia} from '../qq/media.js';
import type {Store} from '../storage/db.js';
import {projectDay} from '../time.js';
import {codeOf,FishError,type ChatPart,type Message,type Transport} from '../types.js';
import type {WindowsStudioClient,WorkspaceClient} from '../windows-workspace/client.js';
import {expectFields,jobIdPattern,object,workspacePath,type JsonObject,type WorkspaceSubmission} from '../windows-workspace/protocol.js';
import {
 studioAssetPattern,studioChunkLimit,studioFileArgs,studioFileResult,studioImageLimit,studioModes,studioNamePattern,studioOutputPath,
 studioProject,studioRenderResult,studioStageArgs,studioStageResult,type VideoStudioFunction,
} from '../windows-workspace/video-studio-protocol.js';

export const studioMotions=['static','zoom_in','zoom_out','snap_zoom','pan_left','pan_right','shake','freeze'] as const;
export const studioTransitions=['cut','black_beat','flash','fade'] as const;
export const studioSounds=['silence_drop','whoosh','ding','pop','boing','record_scratch','thump'] as const;
export const studioCaptionStyles=['bottom','top_tag','pop_center'] as const;
export const studioArtifacts={compare:'compare.mp4',preview:'preview.mp4',storyboard:'storyboard.png'} as const;
// The reserved prefix cannot collide with a dated workspace project.
export const inkSample='样片·墨水口供';
const bundledFiles=new Set(['receipt.json','preview.mp4','storyboard.png']);
const assets='video-studio/assets/',projects='video-studio/projects/';
const sha=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');
const digest=/^[a-f0-9]{64}$/;
const dated=/(?:^|[-_])(\d{4}-\d{2}-\d{2})(?=$|[-_])/;
const studioInvalid=()=>new FishError('VIDEO_STUDIO_INVALID_INPUT');
const assert=(test:unknown):void=>{if(!test)throw studioInvalid();};
type TextGuard=Pick<PromptNumberGuard,'text'>;
type Operation={key:string;signal:AbortSignal;guard:()=>void;privacy:TextGuard};
type Generation=ReturnType<typeof imageToolPlan>;
type Render=Extract<ReturnType<typeof studioRenderResult>,{ok:true}>;
type Asset=Extract<ReturnType<typeof studioStageResult>,{ok:true;op:'finish'}>['asset'];
type Output=ReturnType<typeof studioFileArgs>['file'];
type Job={
 id:string;owner:string;project:string;request_key:string;job_id:string|null;
 state:'preparing'|'rendering'|'completed'|'failed';study:string|null;timeline:string|null;
 inspect:number;result:string|null;created_at:number;updated_at:number;
};
const result=(value:JsonObject,parts?:ChatPart[])=>({result:value,parts});
const imagePart=(bytes:Buffer):ChatPart=>({type:'image_url',image_url:{url:'data:'+imageMime(bytes)+';base64,'+bytes.toString('base64')}});
const int=(v:unknown,low:number,high:number):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=low&&v<=high;

function bounded(value:unknown,low:number,high:number,whole=false):number{
 if(typeof value!=='number'||!Number.isFinite(value)||value<low||value>high||whole&&!Number.isInteger(value))throw studioInvalid();
 return value;
}
function pick<T extends string>(value:unknown,choices:readonly T[]):T{
 const selected=choices.find(item=>item===value);
 if(selected===undefined)throw studioInvalid();
 return selected;
}
function safeText(value:unknown,max:number,privacy:TextGuard){
 if(typeof value!=='string'||[...value].length>max||/\p{C}/u.test(value))throw studioInvalid();
 const normalized=value.normalize('NFKC');
 if(hasNurseryToken(normalized)||diagnosticSafe(normalized)!==normalized||
  /[\\/]|\bbearer\s|(?:authorization|cookie|token|password|secret|api[_ -]?key|bduss|sessdata|bili_jct|dedeuserid)\s*[:=：]|\b(?:sk|tskey)-[\w-]{8,}|密钥|密码|令牌|凭据/iu.test(normalized)||
  /(?<!\d)\d{5,20}(?!\d)/u.test(normalized))throw new FishError('VIDEO_STUDIO_PRIVATE_DATA');
 privacy.text(normalized);return value;
}
function shortTopic(value:unknown,limit:number){
 if(typeof value!=='string'||[...value].length>limit||!studioNamePattern.test(value)||!/[\p{Unified_Ideograph}\u3007a-zA-Z0-9]/u.test(value)||
  /^[a-f0-9]{16,}$/i.test(value)||jobIdPattern.test(value))throw new FishError('VIDEO_STUDIO_INVALID_NAME');
 return value;
}
function projectName(value:unknown,now:number,privacy:TextGuard){
 const name=shortTopic(value,59),date=dated.exec(name);
 if(date){
  const time=Date.parse(date[1]),topic=name.replace(date[0],'').replace(/^[-_]+|[-_]+$/g,'');
  if(!Number.isFinite(time)||new Date(time).toISOString().slice(0,10)!==date[1])throw new FishError('VIDEO_STUDIO_INVALID_NAME');
  shortTopic(topic,48);
 }else shortTopic(name,48);
 safeText(name,64,privacy);
 const project=date?name:name+'-'+projectDay(now);
 if(!studioProject(project))throw new FishError('VIDEO_STUDIO_INVALID_NAME');
 return project;
}
function assetName(value:unknown,privacy:TextGuard){
 if(typeof value!=='string')throw studioInvalid();
 const name=value.startsWith(assets)?value.slice(assets.length):value;
 if(!studioAssetPattern.test(name))throw studioInvalid();
 safeText(name,64,privacy);return name;
}
function studyJson(raw:unknown,privacy:TextGuard){
 const {refBvid,refTimeSec,...text}=expectFields(raw,['refBvid','refTimeSec','technique','whatHappened','myEdit']);
 if(refBvid!==undefined){
  assert(typeof refBvid==='string'&&/^BV[a-zA-Z0-9]{10}$/.test(refBvid));privacy.text(String(refBvid));
 }
 if(refTimeSec!==undefined)bounded(refTimeSec,0,86400);
 const data={refBvid,refTimeSec,...Object.fromEntries(Object.entries(text).map(([key,value])=>[key,safeText(value,180,privacy)]))};
 return JSON.stringify(data,null,2)+'\n';
}
function timelineJson(raw:unknown,privacy:TextGuard){
 const {mode='compare_sequential',fps=30,width=1280,height=720,before,after,clips}=expectFields(raw,['mode','fps','width','height','before','after','clips']);
 const chosen=pick(mode,studioModes);
 bounded(fps,15,30,true);bounded(width,16,1920,true);bounded(height,16,1080,true);
 function parseClips(value:unknown){
  if(!Array.isArray(value)||value.length<1||value.length>16)throw studioInvalid();
  return value.map(rawClip=>{
   const {asset,durationMs,motion,motionAmount,transitionIn,transitionMs,caption,captionStyle,sfx,voice}=expectFields(rawClip,
    ['asset','durationMs','motion','motionAmount','transitionIn','transitionMs','caption','captionStyle','sfx','voice']);
   if(typeof asset!=='string')throw studioInvalid();
   if(!/^solid:#[a-f0-9]{6}$/i.test(asset)){
    if(asset.startsWith(assets))assetName(asset,privacy);
    else{
     workspacePath(asset,false);
     assert(asset.length<=400&&!/^out(?:\/|$)/i.test(asset)&&/\.(?:png|jpe?g|webp|gif)$/i.test(asset));
     for(const part of asset.split('/'))assert(studioNamePattern.test(safeText(part.replace(/\.[a-z]+$/i,''),64,privacy)));
    }
   }
   const duration=bounded(durationMs,150,8000,true);
   let sounds,spoken;
   if(sfx!==undefined){
    if(!Array.isArray(sfx)||sfx.length>12)throw studioInvalid();
    sounds=sfx.map(rawCue=>{
     const {type,atMs,volume}=expectFields(rawCue,['type','atMs','volume']);
     return {type:pick(type,studioSounds),atMs:atMs===undefined?undefined:bounded(atMs,0,duration-1,true),
      volume:volume===undefined?undefined:bounded(volume,0,1)};
    });
   }
   if(voice!==undefined&&voice!==null){
    const {style,text,pitch,speed,volume}=expectFields(voice,['style','text','pitch','speed','volume']);
    spoken={style:pick(style,['ac_fish']),text:text===undefined?undefined:safeText(text,60,privacy),
     pitch:pitch===undefined?undefined:bounded(pitch,0.5,2),speed:speed===undefined?undefined:bounded(speed,0.5,2),
     volume:volume===undefined?undefined:bounded(volume,0,1)};
   }
   return {asset,durationMs:duration,motion:motion===undefined?undefined:pick(motion,studioMotions),
    motionAmount:motionAmount===undefined?undefined:bounded(motionAmount,0,0.45),
    transitionIn:transitionIn===undefined?undefined:pick(transitionIn,studioTransitions),
    transitionMs:transitionMs===undefined?undefined:bounded(transitionMs,0,1200,true),
    caption:caption===undefined?undefined:safeText(caption,60,privacy),
    captionStyle:captionStyle===undefined?undefined:pick(captionStyle,studioCaptionStyles),sfx:sounds,voice:spoken};
  });
 }
 function variant(value:unknown){
  const {label,clips}=expectFields(value,['label','clips']);
  return {label:label===undefined?undefined:safeText(label,60,privacy),clips:parseClips(clips)};
 }
 assert(chosen==='single'?before===undefined&&after===undefined:clips===undefined);
 const data=chosen==='single'?{clips:parseClips(clips)}:{before:variant(before),after:variant(after)};
 const tracks='before' in data&&data.before&&data.after?[data.before.clips,data.after.clips]:[data.clips!];
 const lengths=tracks.map(track=>track.reduce((sum,clip)=>sum+clip.durationMs,0));
 assert(tracks.reduce((sum,track)=>sum+track.length,0)<=16);
 bounded(chosen==='compare_sequential'?lengths[0]+lengths[1]+300:Math.max(...lengths),1000,20000,true);
 return JSON.stringify({mode:chosen,fps,width,height,...data},null,2)+'\n';
}

const workerError=(error:{code:string})=>new ProviderError('VIDEO_STUDIO_WORKER_FAILED',{workerCode:error.code});
function success<T extends {ok:true}|{ok:false;error:{code:string}}>(value:T):Extract<T,{ok:true}>{
 if(!value.ok)throw workerError(value.error);
 return value as Extract<T,{ok:true}>;
}
function jobReceipt(reply:JsonObject,name?:VideoStudioFunction,id?:string):JsonObject&{jobId:string}{
 if(typeof reply.jobId!=='string'||!jobIdPattern.test(reply.jobId)||id&&reply.jobId!==id||name&&reply.function!==name||
  !['queued','leased','unknown','succeeded'].includes(String(reply.status)))throw new FishError('WINDOWS_WORKSPACE_INVALID_RESULT');
 return {...reply,jobId:reply.jobId};
}
function pendingError(reply:JsonObject){
 return new ProviderError('VIDEO_STUDIO_JOB_PENDING',{jobId:reply.jobId,deliveryStatus:reply.status??reply.deliveryStatus,pending:true,
  requestSent:true,workerOnline:reply.workerOnline});
}

export class VideoStudioService{
 private readonly active=new Set<string>();
 constructor(private root:string,private store:Store,private windows:WindowsStudioClient&WorkspaceClient,
  private library:QQImageLibrary,private media:QQMedia,private images:QQImageClient|undefined,
  private transport:Pick<Transport,'attachment'|'image'>,private cfg:()=>Config,private now=Date.now){
  store.db.exec(`CREATE TABLE IF NOT EXISTS video_studio_jobs(
   id TEXT PRIMARY KEY, owner TEXT NOT NULL, project TEXT NOT NULL, request_key TEXT NOT NULL, job_id TEXT,
   state TEXT NOT NULL, study TEXT, timeline TEXT, inspect INTEGER NOT NULL, result TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
   UNIQUE(owner,request_key));
   CREATE UNIQUE INDEX IF NOT EXISTS video_studio_active_project ON video_studio_jobs(lower(project)) WHERE state IN ('preparing','rendering');
   CREATE INDEX IF NOT EXISTS video_studio_recent ON video_studio_jobs(owner,created_at DESC);
   CREATE TABLE IF NOT EXISTS video_studio_uploads(id TEXT PRIMARY KEY,request_key TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS video_studio_deliveries(id TEXT PRIMARY KEY,owner TEXT NOT NULL,project TEXT NOT NULL,artifact TEXT NOT NULL,
    sha256 TEXT NOT NULL,state TEXT NOT NULL,result TEXT NOT NULL);
   CREATE INDEX IF NOT EXISTS video_studio_delivery_target ON video_studio_deliveries(owner,project,artifact,sha256,state);`);
 }
 private async wait(owner:string,reply:JsonObject,op:Operation){
  const id=reply.jobId as string,stage=reply.function as VideoStudioFunction;
  for(let tries=0;reply.status==='queued'||reply.status==='leased';tries++){
   if(tries>=8||reply.workerOnline!==true)break;
   await delay(500,undefined,{signal:op.signal});op.guard();
   reply=jobReceipt(await this.windows.studioStatus(owner,id,op.signal),stage,id);
  }
  if(reply.status!=='succeeded')throw pendingError(reply);
  return reply.result;
 }
 private async invoke(owner:string,key:string,name:VideoStudioFunction,args:JsonObject,op:Operation){
  op.guard();op.signal.throwIfAborted();
  const receipt=jobReceipt(await this.windows.studioSubmit(owner,key,name,args,op.signal),name);
  return this.wait(owner,receipt,op);
 }
 private async stage(owner:string,id:string,input:unknown,op:Operation){
  const args=studioStageArgs(input);
  return success(studioStageResult(args,await this.invoke(owner,id,'video_edit.stage_asset',args,op)));
 }
 private async upload(owner:string,topic:string,bytes:Buffer,labels:{source:string;note:string;tags:string[]},op:Operation){
  if(!bytes.length||bytes.length>studioImageLimit)throw new FishError('VIDEO_STUDIO_IMAGE_TOO_LARGE');
  imageMime(bytes);
  const date=projectDay(this.now()),sha256=sha(bytes);
  const id=sha(JSON.stringify([owner,topic,date,sha256,labels]));
  // A pending upload can be continued by importing the same image with the
  // same name and labels. The bridge preserves the original job per chunk.
  const key=this.store.transaction(()=>{
   this.store.db.prepare('INSERT OR IGNORE INTO video_studio_uploads VALUES (?,?)').run(id,op.key);
   return String(this.store.db.prepare('SELECT request_key FROM video_studio_uploads WHERE id=?').get(id)!.request_key);
  });
  const started=await this.stage(owner,key+':start',{op:'start',topic,date,totalBytes:bytes.length,sha256,...labels},op);
  if(started.op!=='start')throw new FishError('WINDOWS_WORKSPACE_INVALID_RESULT');
  for(let offset=0;offset<bytes.length;offset+=started.maxChunkBytes){
   await this.stage(owner,key+':chunk:'+offset,{op:'chunk',uploadId:started.uploadId,offset,
    dataBase64:bytes.subarray(offset,offset+started.maxChunkBytes).toString('base64')},op);
  }
  const finished=await this.stage(owner,key+':finish',{op:'finish',uploadId:started.uploadId},op);
  if(finished.op!=='finish'||finished.asset.sha256!==sha256||finished.asset.bytes!==bytes.length)throw new FishError('VIDEO_STUDIO_HASH_MISMATCH');
  this.store.db.prepare('DELETE FROM video_studio_uploads WHERE id=? AND request_key=?').run(id,key);
  return finished.asset;
 }
 private assetView(asset:Asset|Omit<Asset,'bytes'|'sha256'>,privacy:TextGuard){
  assetName(asset.fileName,privacy);
  return {assetPath:assets+asset.fileName,fileName:asset.fileName,width:asset.width,height:asset.height,...('bytes' in asset?{bytes:asset.bytes}:{}),
   createdAt:asset.createdAt,source:safeText(asset.source,180,privacy),tags:asset.tags.map(tag=>safeText(tag,24,privacy)),note:safeText(asset.note,180,privacy)};
 }
 async asset(message:Message,input:unknown,op:Operation,generation?:Generation){
  const args=expectFields(input,['op','offset','limit','name','imageId','generation','tags','note','fileName','assetPath']);
  const owner=message.user;
  if(args.op==='list'){
   expectFields(args,['op','offset','limit']);
   const r=await this.stage(owner,op.key,{op:'list',offset:args.offset,limit:args.limit??24},op);
   if(r.op!=='list')throw new FishError('WINDOWS_WORKSPACE_INVALID_RESULT');
   const entries=r.assets.flatMap(item=>{
    try{return [this.assetView(item,op.privacy)];}catch{return [];}
   });
   return result({ok:true,assets:entries,total:r.total,nextOffset:r.nextOffset});
  }
  if(args.op==='delete'){
   expectFields(args,['op','fileName','assetPath']);
   assert((args.fileName===undefined)!==(args.assetPath===undefined));
   const r=await this.stage(owner,op.key,{op:'delete',fileName:assetName(args.fileName??args.assetPath,op.privacy)},op);
   if(r.op!=='delete')throw new FishError('WINDOWS_WORKSPACE_INVALID_RESULT');
   return result({...r,assetPath:assets+r.fileName});
  }
  if(args.op!=='import'&&args.op!=='generate')throw studioInvalid();
  expectFields(args,['op','name','tags','note',args.op==='generate'?'generation':'imageId']);
  const requested=shortTopic(args.name,40);
  safeText(requested,40,op.privacy);
  const topic=requested;
  const note=safeText(args.note??'',180,op.privacy);
  const tags=args.tags??[];
  if(!Array.isArray(tags)||tags.length>12)throw studioInvalid();
  const labels={note,tags:tags.map(tag=>safeText(tag,24,op.privacy))};
  if(args.op==='import'){
   if(typeof args.imageId!=='string')throw studioInvalid();
   const imageId=/^[mM]\d+$/.test(args.imageId)?this.media.resolve(message.group,args.imageId):args.imageId;
   const [entry]=this.library.select(message.group,owner,[imageId],1);
   if(fs.lstatSync(entry.path).size>studioImageLimit)throw new FishError('VIDEO_STUDIO_IMAGE_TOO_LARGE');
   const {bytes}=readReference(this.root,path.relative(this.root,entry.path).split(path.sep).join('/'),studioImageLimit);
   const asset=await this.upload(owner,topic,bytes,{...labels,source:entry.id.startsWith('generated-')?'gpt':'gallery'},op);
   return result({ok:true,...this.assetView(asset,op.privacy),catalogId:entry.id,ref:entry.ref,storedOnly:true});
  }
  if(!this.images||!this.cfg().images)throw new FishError('IMAGE_DISABLED');
  if(!generation||generation.plan.gif)throw studioInvalid();
  op.guard();
  const {plan,referenceIds,referenceNotes}=generation;
  const design=Object.values(plan).filter(value=>typeof value==='string').join('，').slice(0,1800);
  const image=await this.images.generate({...message,id:message.id.startsWith('explore:')?message.id:'studio:'+sha(op.key),text:design},
   plan,this.cfg().codexTimeoutMs,op.signal,referenceIds,{referenceNotes});
  if(image.ok===false)return result(image);
  if(image.alreadyRequested&&image.state!=='completed')return result({ok:false,pending:true,error:'VIDEO_STUDIO_IMAGE_PENDING'});
  if(typeof image.imageId!=='string'||!jobIdPattern.test(image.imageId))throw new FishError('WINDOWS_WORKSPACE_INVALID_RESULT');
  const catalogId='generated-'+image.imageId;
  try{
   if(typeof image.manifest?.bytes==='number'&&image.manifest.bytes>studioImageLimit)throw new FishError('VIDEO_STUDIO_IMAGE_TOO_LARGE');
   const file=image.alreadyRequested?this.library.select(message.group,owner,[catalogId],1)[0].path:
    this.images.verifiedImage(image.imageId,image.manifest,Math.min(studioImageLimit,this.cfg().maxArtifactBytes));
   const {bytes,mime}=readReference(this.root,path.relative(this.root,file).split(path.sep).join('/'),studioImageLimit);
   if(mime!=='image/png')throw studioInvalid();
   const asset=await this.upload(owner,topic,bytes,{...labels,source:'gpt'},op);
   return result({ok:true,...this.assetView(asset,op.privacy),catalogId,ref:image.ref,storedOnly:true},[imagePart(bytes)]);
  }catch(error){
   op.signal.throwIfAborted();
   const code=codeOf(error),pending=code==='VIDEO_STUDIO_JOB_PENDING';
   return result({ok:false,isError:!pending,pending,catalogId,ref:image.ref,error:code,
    ...(pending&&error instanceof ProviderError?{jobId:error.diagnostic.jobId}:{}),
    hint:code==='VIDEO_STUDIO_IMAGE_TOO_LARGE'?'图已在 QQ 图库，但超过工坊的 10 MiB 上限。':
     '图已在 QQ 图库。用 catalogId、原素材名和原标签备注调用 op=import 继续入库，无需重新生图。'});
  }
 }
 private find(owner:string,id:string){
  return this.store.db.prepare('SELECT * FROM video_studio_jobs WHERE owner=? AND (id=? OR job_id=?)').get(owner,id,id) as Job|undefined;
 }
 private update(id:string,state:Job['state'],jobId:string|null,value:JsonObject|null){
  this.store.db.prepare('UPDATE video_studio_jobs SET state=?,job_id=?,result=?,updated_at=? WHERE id=?')
   .run(state,jobId,value===null?null:JSON.stringify(value),this.now(),id);
 }
 private view(job:Job){
  return {project:job.project,jobId:job.job_id??job.id,state:job.state,createdAt:job.created_at,updatedAt:job.updated_at,
   ...(job.state==='completed'?{receiptPath:studioOutputPath(job.project,'receipt.json')}:{})};
 }
 private async workspace(job:Job,key:string,submission:WorkspaceSubmission,op:Operation){
  op.guard();op.signal.throwIfAborted();
  let response=await this.windows.submit(job.owner,key,submission,op.signal);
  for(let i=0;response.pending===true&&response.deliveryStatus!=='unknown'&&response.workerOnline===true&&i<6;i++){
   if(typeof response.jobId!=='string'||!jobIdPattern.test(response.jobId))throw new FishError('WINDOWS_WORKSPACE_INVALID_RESULT');
   await delay(500,undefined,{signal:op.signal});op.guard();
   response=await this.windows.status(job.owner,response.jobId,op.signal);
  }
  if(response.pending===true)throw pendingError(response);
  if(response.ok!==true)throw workerError({code:typeof response.error==='string'?response.error:'WORKSPACE_WRITE_FAILED'});
  return response;
 }
 private async checkDocument(job:Job,file:'study.json'|'timeline.json',op:Operation){
  const path=projects+job.project+'/'+file,key='studio:prepare:'+job.id+':check:'+file;
  const stat=await this.workspace(job,key+':stat',{args:{op:'stat',path}},op);
  if(stat.exists===false){
   if(file==='study.json')return;
   throw new FishError('VIDEO_STUDIO_TIMELINE_REQUIRED');
  }
  const limit=file==='study.json'?24576:128*1024;
  let offset=0,content='';
  for(;;){
   const page=await this.workspace(job,key+':'+offset,{args:{op:'read_text',path},page:{offset,maxChars:7000}},op);
   if(typeof page.content!=='string')throw new FishError('WINDOWS_WORKSPACE_INVALID_RESULT');
   content+=page.content;
   if(Buffer.byteLength(content)>limit)throw studioInvalid();
   if(page.nextOffset===null)break;
   if(!int(page.nextOffset,offset+1,limit))throw new FishError('WINDOWS_WORKSPACE_INVALID_RESULT');
   offset=page.nextOffset;
  }
  let value:unknown;
  try{value=JSON.parse(content.replace(/^\uFEFF/,''));}catch{throw studioInvalid();}
  if(file==='study.json')studyJson(value,op.privacy);else timelineJson(value,op.privacy);
 }
 private async advance(job:Job,op:Operation,inspect:boolean){
  if(this.active.has(job.id))return result({ok:false,...this.view(job),pending:true});
  this.active.add(job.id);
  try{
   if(job.state==='failed')return result({...this.view(job),...JSON.parse(job.result!)});
   if(job.state==='completed')return this.completed(job,JSON.parse(job.result!),inspect,op);
   let current:JsonObject;
   try{
    if(job.state==='preparing'){
     const directory=projects+job.project,key='studio:prepare:'+job.id;
     if(job.study||job.timeline)await this.workspace(job,key+':mkdir',{args:{op:'mkdir',path:directory}},op);
     if(!job.study)await this.checkDocument(job,'study.json',op);
     if(!job.timeline)await this.checkDocument(job,'timeline.json',op);
     if(job.study)await this.workspace(job,key+':study',{args:{op:'write_text',mode:'overwrite',path:directory+'/study.json',content:job.study}},op);
     if(job.timeline)await this.workspace(job,key+':timeline',{args:{op:'write_text',mode:'overwrite',path:directory+'/timeline.json',content:job.timeline}},op);
    }
    op.guard();op.signal.throwIfAborted();
    current=jobReceipt(job.job_id?await this.windows.studioStatus(job.owner,job.job_id,op.signal):
     await this.windows.studioSubmit(job.owner,'studio:render:'+job.id,'video_edit.render',{project:job.project},op.signal),'video_edit.render',job.job_id??undefined);
   }catch(error){
    if(codeOf(error)==='VIDEO_STUDIO_JOB_PENDING')return result({ok:false,...this.view(job),pending:true,workspaceJobId:(error as ProviderError).diagnostic.jobId,
     deliveryStatus:(error as ProviderError).diagnostic.deliveryStatus});
    const code=codeOf(error);
    if(!['VIDEO_STUDIO_WORKER_FAILED','VIDEO_STUDIO_INVALID_INPUT','VIDEO_STUDIO_PRIVATE_DATA','VIDEO_STUDIO_TIMELINE_REQUIRED',
     'WINDOWS_WORKSPACE_INVALID_ARGS','WINDOWS_WORKSPACE_INVALID_PATH','PROMPT_NUMBER_BLOCKED'].includes(code))throw error;
    const failure={ok:false,error:code,...(error instanceof ProviderError?{workerCode:error.diagnostic.workerCode}:{})};
    this.update(job.id,'failed',job.job_id,failure);
    return result({...this.view(job),state:'failed',...failure});
   }
   if(current.status!=='succeeded'){
    this.update(job.id,'rendering',String(current.jobId),null);
    return result({ok:false,...this.view(job),state:'rendering',jobId:current.jobId,pending:true,deliveryStatus:current.status,workerOnline:current.workerOnline});
   }
   const validated=studioRenderResult({project:job.project},current.result);
   if(!validated.ok){
    const failure={ok:false,error:'VIDEO_STUDIO_WORKER_FAILED',workerCode:validated.error.code};
    this.update(job.id,'failed',String(current.jobId),failure);
    return result({...this.view(job),state:'failed',jobId:current.jobId,...failure});
   }
   this.update(job.id,'completed',String(current.jobId),validated);
   return this.completed({...job,job_id:String(current.jobId),state:'completed'},validated,inspect,op);
  }finally{this.active.delete(job.id);}
 }
 async render(owner:string,input:unknown,op:Operation){
  const {project:requested,study,timeline,inspectStoryboard=true}=expectFields(input,['project','study','timeline','inspectStoryboard']);
  assert(typeof inspectStoryboard==='boolean');
  const project=projectName(requested,this.now(),op.privacy);
  const documents={study:study===undefined?null:studyJson(study,op.privacy),timeline:timeline===undefined?null:timelineJson(timeline,op.privacy)};
  op.guard();
  const job=this.store.transaction(()=>{
   const prior=this.store.db.prepare('SELECT * FROM video_studio_jobs WHERE owner=? AND request_key=?').get(owner,op.key) as Job|undefined;
   if(prior){
    if(prior.project!==project||prior.study!==documents.study||prior.timeline!==documents.timeline)throw new FishError('VIDEO_STUDIO_REQUEST_CONFLICT');
    return prior;
   }
   if(this.store.db.prepare("SELECT 1 FROM video_studio_jobs WHERE lower(project)=lower(?) AND state IN ('preparing','rendering')").get(project)){
    const current=this.store.db.prepare("SELECT id,job_id FROM video_studio_jobs WHERE owner=? AND lower(project)=lower(?) AND state IN ('preparing','rendering')").get(owner,project);
    throw new ProviderError('VIDEO_STUDIO_PROJECT_BUSY',{jobId:current?.job_id??current?.id});
   }
   const id=randomUUID(),now=this.now();
   this.store.db.prepare("INSERT INTO video_studio_jobs VALUES (?,?,?,?,NULL,'preparing',?,?,?,NULL,?,?)")
    .run(id,owner,project,op.key,documents.study,documents.timeline,Number(inspectStoryboard),now,now);
   return this.find(owner,id)!;
  });
  return this.advance(job,op,Boolean(inspectStoryboard));
 }
 async status(owner:string,input:unknown,op:Operation){
  const {jobId,inspectStoryboard}=expectFields(input,['jobId','inspectStoryboard']);
  assert(inspectStoryboard===undefined||typeof inspectStoryboard==='boolean');
  if(jobId===undefined){
   const rows=this.store.db.prepare('SELECT * FROM video_studio_jobs WHERE owner=? ORDER BY created_at DESC,rowid DESC LIMIT 20').all(owner) as unknown as Job[];
   const samples=fs.existsSync(safePath(this.root,'assets/ink-stage/receipt.json'))?
    [{project:inkSample,artifacts:['preview','storyboard'],durationMs:12000,description:'暖木纸片舞台手偶喜剧，模切立牌、纸片翻面与动森式拟声，1080p'}]:[];
   return result({ok:true,projects:[...new Set(rows.map(row=>row.project))],jobs:rows.map(row=>this.view(row)),samples});
  }
  if(typeof jobId!=='string'||!jobIdPattern.test(jobId))throw studioInvalid();
  const job=this.find(owner,jobId);
  if(job)return this.advance(job,op,inspectStoryboard===undefined?job.inspect===1:Boolean(inspectStoryboard));
  op.guard();
  const remote=jobReceipt(await this.windows.studioStatus(owner,jobId,op.signal),undefined,jobId);
  // Upload receipts can contain filenames and metadata; file chunks contain raw bytes.
  return result({ok:remote.status==='succeeded'&&object(remote.result)&&remote.result.ok===true,jobId,pending:remote.status!=='succeeded',
   deliveryStatus:remote.status,function:remote.function,workerOnline:remote.workerOnline});
 }
 private async completed(job:Job,receipt:Render,inspect:boolean,op:Operation){
  const view={...this.view(job),...receipt,storedOnly:true};
  if(!inspect)return result(view);
  try{
   const board=await this.download(job.owner,job.project,'storyboard.png',op,studioImageLimit,receipt.storyboardSha256,receipt.storyboardBytes);
   if(imageMime(board)!=='image/png')throw new FishError('VIDEO_STUDIO_INVALID_ARTIFACT');
   const guard=()=>{op.signal.throwIfAborted();op.guard();};
   guard();
   const storyboard=await this.media.fromWorkspace(job.owner,board,studioOutputPath(job.project,'storyboard.png'),guard,'studio')
    .catch(error=>({storageError:codeOf(error)}));
   guard();
   return result({...view,storyboardInspected:true,storyboard},[imagePart(board)]);
  }catch(error){
   op.signal.throwIfAborted();
   return result({...view,previewError:codeOf(error),storyboardInspected:false});
  }
 }
 private async download(owner:string,project:string,file:Output,op:Operation,limit:number,expectedSha?:string,expectedBytes?:number){
  if(expectedBytes!==undefined&&!int(expectedBytes,1,limit))throw new FishError('VIDEO_STUDIO_ARTIFACT_TOO_LARGE');
  if(project===inkSample){
   op.guard();op.signal.throwIfAborted();
   if(!bundledFiles.has(file))throw new FishError('VIDEO_STUDIO_ARTIFACT_NOT_FOUND');
   const local=safePath(this.root,'assets/ink-stage/'+file),stat=fs.lstatSync(local,{throwIfNoEntry:false});
   if(!stat?.isFile()||stat.nlink!==1||!stat.size)throw new FishError('VIDEO_STUDIO_ARTIFACT_NOT_FOUND');
   if(stat.size>limit)throw new FishError('VIDEO_STUDIO_ARTIFACT_TOO_LARGE');
   const bytes=fs.readFileSync(local);
   if(bytes.length!==stat.size||expectedBytes!==undefined&&bytes.length!==expectedBytes||expectedSha&&sha(bytes)!==expectedSha)
    throw new FishError('VIDEO_STUDIO_HASH_MISMATCH');
   return bytes;
  }
  const transfer=expectedSha??randomUUID(),parts:Buffer[]=[];
  let offset=0,sha256=expectedSha,total=expectedBytes;
  for(;;){
   const args=studioFileArgs({project,file,offset,maxBytes:studioChunkLimit,sha256});
   const chunk=success(studioFileResult(args,await this.invoke(owner,'studio:read:'+project+':'+file+':'+transfer+':'+offset,'video_edit.file_chunk',args,op)));
   if(!int(chunk.totalBytes,1,limit))throw new FishError('VIDEO_STUDIO_ARTIFACT_TOO_LARGE');
   if(total!==undefined&&total!==chunk.totalBytes||sha256!==undefined&&sha256!==chunk.sha256)throw new FishError('VIDEO_STUDIO_HASH_MISMATCH');
   total=chunk.totalBytes;sha256=chunk.sha256;
   parts.push(Buffer.from(chunk.dataBase64,'base64'));
   offset=chunk.nextOffset;
   if(chunk.eof)break;
  }
  const bytes=Buffer.concat(parts);
  if(bytes.length!==total||sha(bytes)!==sha256)throw new FishError('VIDEO_STUDIO_HASH_MISMATCH');
  return bytes;
 }
 async deliver(message:Message,input:unknown,op:Operation,origin:string){
  const {project:raw,artifact}=expectFields(input,['project','artifact']);
  const project=raw===inkSample?inkSample:projectName(raw,this.now(),op.privacy),owner=message.user;
  if(typeof artifact!=='string'||!Object.hasOwn(studioArtifacts,artifact))throw studioInvalid();
  const file=studioArtifacts[artifact as keyof typeof studioArtifacts],isImage=file==='storyboard.png';
  const send=isImage?this.transport.image:this.transport.attachment;
  if(!send)throw new FishError('VIDEO_STUDIO_DELIVERY_UNAVAILABLE');
  const limit=Math.min(MAX_IMAGE_BYTES,this.cfg().maxArtifactBytes);
  const receipt=await this.download(owner,project,'receipt.json',op,128*1024);
  let parsed:unknown;
  try{parsed=JSON.parse(receipt.toString('utf8'));}catch{throw new FishError('VIDEO_STUDIO_INVALID_ARTIFACT');}
  if(!object(parsed)||parsed.project!==project||!Array.isArray(parsed.outputs))throw new FishError('VIDEO_STUDIO_INVALID_ARTIFACT');
  const output=parsed.outputs.find(row=>object(row)&&row.path==='out/'+file);
  if(!object(output)||typeof output.sha256!=='string'||!digest.test(output.sha256)||!int(output.bytes,1,Number.MAX_SAFE_INTEGER))
   throw new FishError('VIDEO_STUDIO_INVALID_ARTIFACT');
  const bytes=await this.download(owner,project,file,op,limit,output.sha256,output.bytes);
  if(isImage?imageMime(bytes)!=='image/png':bytes.subarray(4,8).toString()!=='ftyp')throw new FishError('VIDEO_STUDIO_INVALID_ARTIFACT');
  const id=sha(JSON.stringify([owner,origin,project,artifact,output.sha256]));
  const name=project+'-'+file;
  op.privacy.text(name);op.guard();op.signal.throwIfAborted();
  const started={ok:false,project,artifact,fileName:name,bytes:bytes.length,deliveryStatus:'unconfirmed',retryScheduled:false};
  const prior=this.store.transaction(()=>{
   const prior=this.store.db.prepare("SELECT result FROM video_studio_deliveries WHERE id=? OR (owner=? AND project=? AND artifact=? AND sha256=? AND state='unconfirmed') LIMIT 1")
    .get(id,owner,project,artifact,output.sha256 as string);
   if(prior)return JSON.parse(String(prior.result)) as JsonObject;
   this.store.db.prepare("INSERT INTO video_studio_deliveries VALUES (?,?,?,?,?,'unconfirmed',?)")
    .run(id,owner,project,artifact,output.sha256 as string,JSON.stringify(started));
  });
  if(prior)return result({...prior,reused:true});
  let outcome:JsonObject;
  try{
   const delivered=isImage?await this.transport.image!(message,bytes):await this.transport.attachment!(message,bytes,name);
   outcome=delivered?.messageId?{...started,ok:true,delivered:true,deliveryStatus:'confirmed',qqMessageId:delivered.messageId}:
    {...started,error:'VIDEO_STUDIO_DELIVERY_UNCONFIRMED'};
  }catch(error){outcome={...started,...sendFailure(error,'video_studio_deliver','dispatch')};}
  this.store.db.prepare('UPDATE video_studio_deliveries SET state=?,result=? WHERE id=?')
   .run(String(outcome.deliveryStatus),JSON.stringify(outcome),id);
  return result(outcome);
 }
}

export function studioPrivacy(cfg:Config,store:Store,owner:string,self?:string,privacy?:TextGuard):TextGuard{
 const local=new PromptNumberGuard([],store,true,privateQQNumbers(cfg,owner,self));
 return {text(value){local.text(value);privacy?.text(value);}};
}
