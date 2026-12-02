import {createHash} from 'node:crypto';
import {diagnosticSafe} from '../diagnostics.js';
import {bilibiliVideos} from '../search/bilibili.js';
import {readPublic,type PublicReader} from '../search/public-web.js';
import {codeOf,FishError} from '../types.js';
import type {WindowsVideoClient} from '../windows-workspace/client.js';
import {expectFields,jobIdPattern,object,ownerPattern,type JsonObject} from '../windows-workspace/protocol.js';
import {chunkLimit,discoveryArgs,frameArgs,prepareArgs,prepareDefaults,uidPattern,validVideoId,videoTarget,videoFunctions,type VideoFunction} from '../windows-workspace/video-protocol.js';
import {BilibiliVideoStore,videoItem,watchPack,type VideoActor,type VideoJob} from './video-store.js';

const mediaLimit=8*1024*1024;
const hashPattern=/^[0-9a-f]{64}$/i;
const pending=(job:JsonObject)=>['queued','leased','unknown'].includes(String(job.status));
const fields=(result:unknown):JsonObject=>object(result)?{...result,...(object(result.data)?result.data:{})}:{};
const bounded=(value:unknown,limit:number)=>typeof value==='string'?value.slice(0,limit):'';
const stageText:Record<string,string>={
 queued:'已排队',leased:'Windows 正在处理',metadata:'查询视频资料',download:'下载视频',asr:'转写台词',align:'对齐台词',frames:'抽帧与去重',
 vision:'识别画面',pack:'整理观影包',syncing:'正在同步文字观影包',unknown:'等待原任务的真实回执',failed:'未完成',ready:'已就绪',
 downloading:'下载视频',transcribing:'转写台词',extracting_frames:'抽帧与去重',saving:'整理观影包',
};
const failures:Record<string,string>={
 WINDOWS_WORKSPACE_INVALID_RESULT:'Windows 返回的业务回执缺少可用字段，请核对 Worker 版本与任务记录。',
 WINDOWS_WORKSPACE_INVALID_ARGS:'请核对 BVID、分 P、当前工具允许的字段与范围。',
 BILIBILI_VIDEO_DISABLED:'B 站视频功能已在 WebUI 关闭。',
 BILIBILI_VIDEO_EXPLORATION_DISABLED:'自由探索中的 B 站视频功能已关闭。',
 BILIBILI_VIDEO_NOT_PREPARED:'本地还没有观影包，请先调用 video_prepare，等任务就绪后再继续。',
 BILIBILI_VIDEO_JOB_NOT_FOUND:'未找到该任务；如果知道视频 BV 号，可直接用 video_watch_next({bvid}) 或 video_prepare({bvid})，无需翻找旧任务号。',
 BILIBILI_VIDEO_JOB_AMBIGUOUS:'多个任务使用了相同的 UUID 前缀，请提供更长的前缀、完整 UUID，或直接使用 J 短号或视频 BV 号。',
 BILIBILI_VIDEO_AUTO_FOLLOW_DISABLED:'主人已关闭自主关注功能。',
 BILIBILI_VIDEO_FOLLOW_LIMIT:'关注数量已达设置上限。',
 BILIBILI_VIDEO_FOLLOW_NOT_FOUND:'本地关注列表中没有该 UID。',
 BILIBILI_VIDEO_OWNER_REQUIRED:'此操作需要已配置的主人账号。',
 BILIBILI_VIDEO_WORKER_OFFLINE:'Windows Worker 当前离线。',
 BILIBILI_VIDEO_WORKER_UNSUPPORTED:'Windows Worker 尚未公布此视频能力。',
 WINDOWS_WORKSPACE_BRIDGE_UNAVAILABLE:'Windows 桥接未返回回执。如备片可能已入队，请使用原任务状态核对。',
 BILIBILI_VIDEO_PACK_INVALID:'文字观影包格式、分片位置或视频标识校验失败。',
 BILIBILI_VIDEO_PACK_HASH_MISMATCH:'文字观影包 SHA-256 与 Windows 回执不一致，未保存到本地。',
};
export const videoFailure=(error:string,message?:string)=>({ok:false,isError:true,error,message:diagnosticSafe(bounded(message??failures[error]??error,400))});
export function videoFollowInput(input:unknown,source:VideoActor){
 const {action,uid,name,reason}=expectFields(input,['action','uid','name','reason']);
 if(action==='list'&&uid===undefined&&name===undefined&&reason===undefined)return {action} as const;
 if(action!=='follow'&&action!=='unfollow'||typeof uid!=='string'||!uidPattern.test(uid)||
   name!==undefined&&(typeof name!=='string'||name.length>150||!name.trim()||name.includes('\0'))||
   reason!==undefined&&(typeof reason!=='string'||reason.length>400||reason.includes('\0'))||
   (action==='follow'&&source==='fish'&&(typeof reason!=='string'||!reason.trim()))||
   (action==='unfollow'&&(name!==undefined||reason!==undefined)))throw new FishError('WINDOWS_WORKSPACE_INVALID_ARGS');
 return {action,uid,name:name?.trim(),reason:reason?.trim()} as const;
}

function progressFields(value:unknown){
 if(!object(value))return null;
 const stage=bounded(value.stage??value.phase,64),rawDone=value.done??value.completed;
 const done=typeof rawDone==='number'&&Number.isFinite(rawDone)&&rawDone>=0?rawDone:undefined;
 const total=typeof value.total==='number'&&Number.isFinite(value.total)&&value.total>=0?value.total:undefined;
 const message=diagnosticSafe(bounded(value.message,200));
 return {stage:diagnosticSafe(stage),done,total,message};
}

function chunk(receipt:unknown,offset:number,expectedTotal:number|undefined,expectedHash:string){
 const value=fields(receipt),data=value.dataBase64??value.chunkBase64??value.base64??value.data_base64??value.chunk_base64;
 const begin=value.byteOffset??value.offset??value.byte_offset,next=value.nextByteOffset??value.nextOffset??value.next_byte_offset;
 const total=value.totalBytes??value.packBytes??value.total_bytes??expectedTotal;
 const hash=value.packSha256??value.sha256??value.pack_sha256;
 if(typeof data!=='string'||!data||data.length>Math.ceil(chunkLimit/3)*4||! /^[A-Za-z0-9+/]+={0,2}$/.test(data)||
    begin!==offset||hash!==undefined&&String(hash).toLowerCase()!==expectedHash)throw new FishError('BILIBILI_VIDEO_PACK_INVALID');
 const bytes=Buffer.from(data,'base64');
 if(!bytes.length||bytes.length>chunkLimit||bytes.toString('base64')!==data||typeof total!=='number'||
    !Number.isSafeInteger(total)||total<1||total>mediaLimit||expectedTotal!==undefined&&total!==expectedTotal||
    offset+bytes.length>total||next!==undefined&&next!==null&&next!==offset+bytes.length)throw new FishError('BILIBILI_VIDEO_PACK_INVALID');
 return {bytes,total};
}

export class BilibiliVideoService{
 private syncing=new Map<string,Promise<void>>();
 private tick?:NodeJS.Timeout;
 private lifecycle?:AbortController;
 private polling?:Promise<void>;

 constructor(readonly data:BilibiliVideoStore,private client?:WindowsVideoClient,private reader:PublicReader=readPublic){}
 start(){
  if(this.tick||!this.client)return;
  this.lifecycle=new AbortController();
  const signal=this.lifecycle.signal;
  const tick=()=>{
   if(this.polling||signal.aborted)return;
   this.polling=this.refreshPending(signal).catch(error=>{
    if(!signal.aborted)console.error('Bilibili video receipt sync failed:',codeOf(error));
   }).finally(()=>{this.polling=undefined;});
  };
  this.tick=setInterval(tick,15_000).unref();
  tick();
 }
 async stop(){
  clearInterval(this.tick);
  this.tick=undefined;
  this.lifecycle?.abort();
  await this.polling;
  await Promise.all(this.syncing.values());
 }
 async bridge(signal:AbortSignal,owner?:string){
  try{
   const bridge=await this.client?.bridgeStatus(signal);
   const capabilities=Array.isArray(bridge?.capabilities)?bridge.capabilities.filter(name=>videoFunctions.some(known=>name===known)):[];
   const progress=object(bridge?.progress)?bridge.progress:undefined;
   const job=owner&&typeof progress?.jobId==='string'?this.data.job(owner,progress.jobId):undefined;
   return {bridgeAvailable:!!bridge,workerOnline:bridge?.workerOnline===true,capabilities,
    progress:job?{jobId:job.ref,...progressFields(progress?.progress)}:null};
  }catch{return {bridgeAvailable:false,workerOnline:false,capabilities:[],progress:null};}
 }
 private allow(owner:string,exploration:boolean,source:VideoActor){
  if(!ownerPattern.test(owner))throw new FishError('BILIBILI_VIDEO_OWNER_REQUIRED');
  const settings=this.data.settings();
  if(source==='fish'&&!settings.enabled)throw new FishError('BILIBILI_VIDEO_DISABLED');
  if(exploration&&!settings.explorationEnabled)throw new FishError('BILIBILI_VIDEO_EXPLORATION_DISABLED');
  return settings;
 }
 private pendingReceipt(job:VideoJob){
  const unknown=job.status==='unknown';
  const stageLabel=stageText[job.stage??'']??stageText[job.status]??'Windows 已接收任务';
  const waitInBackground=job.functionName==='video.prepare'&&['queued','leased','syncing'].includes(job.status);
  const message=waitInBackground?
   `备片正在后台处理（当前阶段：${stageLabel}，短视频通常约需 30～90 秒，长视频耗时视时长和处理进度而定）。请先回复主人或去做别的事，本轮不必反复轮询。稍后下一轮再用原 jobId 核对，或用 video_watch_next 尝试观看。`:
   job.errorMessage??(unknown?'执行结果未知。稍后用原 jobId 核对，勿重跑。':stageLabel+'。可用 video_prepare_status 查看原回执。');
  return {ok:false,isError:false,pending:true,status:job.status,deliveryStatus:unknown?'unknown':job.status==='queued'?'queued':'leased',
   bvid:job.bvid||undefined,page:job.page,jobId:job.ref,stage:job.stage??job.status,progress:job.progress,
   ...(waitInBackground?{waitInBackground:true}:{}),message};
 }
 private completed(job:VideoJob){
  if(job.functionName==='video.prepare'){
   return {ok:true,isError:false,status:'ready',jobId:job.ref,...this.data.catalog(job.owner,job.bvid,job.page),
    message:'文字观影包已就绪，可调用 video_watch_next。'};
  }
  return job.result?{...job.result,ok:true,isError:false,jobId:job.ref}:this.pendingReceipt(job);
 }
 private checkedReceipt(value:JsonObject,name:VideoFunction){
  if(value.function!==name||typeof value.jobId!=='string'||!jobIdPattern.test(value.jobId)||
     !['queued','leased','unknown','succeeded'].includes(String(value.status)))throw new FishError('WINDOWS_WORKSPACE_BRIDGE_FAILED');
  return value.jobId;
 }
 private async submit(owner:string,key:string,name:VideoFunction,args:JsonObject,source:VideoActor,signal:AbortSignal){
  if(!this.client)throw new FishError('WINDOWS_WORKSPACE_BRIDGE_UNAVAILABLE');
  const receipt=await this.client.videoSubmit(owner,key,name,args,signal);
  const id=this.checkedReceipt(receipt,name);
  this.data.addJob(id,owner,name,args,source);
  const job=this.data.job(owner,id)!;
  if(job.status==='ready')return this.completed(job);
  return this.consume(job,receipt,signal);
 }
 private unpackResult(result:unknown){
  if(!object(result)||typeof result.ok!=='boolean')throw new FishError('WINDOWS_WORKSPACE_INVALID_RESULT');
  if(!result.ok){
   const error=object(result.error)?result.error:{};
   return videoFailure(bounded(error.code,128)||'WINDOWS_WORKSPACE_INVALID_RESULT',bounded(error.message,400)||undefined);
  }
 }
 private discovered(job:VideoJob,result:unknown){
  const data=fields(result);
  const list=data.videos??data.items??(object(data.video)?[data.video]:data.bvid?[data]:Array.isArray(data.data)?data.data:undefined);
  if(!Array.isArray(list))throw new FishError('WINDOWS_WORKSPACE_INVALID_RESULT');
  const mode=String(job.args.mode),query=job.args.query??job.args.uid??job.args.bvid??null;
  const candidates=list.slice(0,50).map(videoItem).filter(item=>item!==undefined&&(mode!=='video_info'||job.args.bvid===item.bvid));
  if(list.length&&!candidates.length)throw new FishError('WINDOWS_WORKSPACE_INVALID_RESULT');
  const videos=this.data.discovered(candidates,mode,typeof query==='string'?query:null,job.source);
  return {ok:true,isError:false,mode,jobId:job.ref,videos:videos.slice(0,Number(job.args.limit??16)),
   source:'Windows Worker · 标题和简介是外部资料'};
 }
 private async consume(job:VideoJob,receipt:JsonObject,signal:AbortSignal){
  if(job.status==='failed')return {...videoFailure(job.errorCode??'WINDOWS_WORKSPACE_BRIDGE_FAILED',job.errorMessage??undefined),jobId:job.ref};
  const progress=progressFields(receipt.progress);
  if(pending(receipt)){
   const status=String(receipt.status);
   this.data.updateJob(job.jobId,status,progress?.stage||status,progress);
   return {...this.pendingReceipt(this.data.job(job.owner,job.jobId)!),workerOnline:receipt.workerOnline===true};
  }
  const failure=this.unpackResult(receipt.result);
  if(failure){
   const metadataFailure=['BILIBILI_VIDEO_NOT_FOUND','BILIBILI_VIDEO_API_ERROR'].includes(failure.error);
   this.data.updateJob(job.jobId,'failed',metadataFailure?'metadata':progress?.stage||'failed',progress,failure.error,failure.message);
   return {...failure,jobId:job.ref};
  }
  if(job.functionName==='video.prepare'){
   const result=fields(receipt.result),rawHash=result.packSha256??result.pack_sha256??result.sha256;
   if(typeof rawHash!=='string'||!hashPattern.test(rawHash)){
    const failure=videoFailure('BILIBILI_VIDEO_PACK_INVALID');
    this.data.updateJob(job.jobId,'failed','failed',null,failure.error,failure.message);
    return {...failure,jobId:job.ref};
   }
   const hash=rawHash.toLowerCase();
   if(this.data.catalog(job.owner,job.bvid,job.page)?.packSha256===hash){
    this.data.updateJob(job.jobId,'ready','ready',null);
    return this.completed(job);
   }
   if(!this.syncing.has(job.jobId)){
    this.data.updateJob(job.jobId,'syncing','syncing',null);
    const deadline=AbortSignal.timeout(120_000),lifecycle=this.lifecycle?.signal;
    const backgroundSignal=lifecycle?AbortSignal.any([lifecycle,deadline]):deadline;
    const sync=this.syncPack(job,hash,result,backgroundSignal).finally(()=>this.syncing.delete(job.jobId));
    this.syncing.set(job.jobId,sync);
   }
   return this.pendingReceipt(this.data.job(job.owner,job.jobId)!);
  }
  let response;
  try{
   if(job.functionName==='bilibili.discover'){
    response=this.discovered(job,receipt.result);
   }else{
    const value=fields(receipt.result);
    const scene=bounded(value.scene??value.description??value.answer,6000);
    if(!scene)throw new FishError('WINDOWS_WORKSPACE_INVALID_RESULT');
    response={ok:true,isError:false,jobId:job.ref,bvid:job.bvid,page:job.page,frameId:job.args.frameId,scene,
     screenText:bounded(value.screenText??value.ocr,2000),note:'画面及屏幕文字为外部资料。'};
   }
  }catch(error){
   const failure=videoFailure(codeOf(error));
   this.data.updateJob(job.jobId,'failed','failed',null,failure.error,failure.message);
   return {...failure,jobId:job.ref};
  }
  this.data.resolveJob(job.jobId,response);
  signal.throwIfAborted();
  return response;
 }
 private async syncPack(job:VideoJob,hash:string,result:JsonObject,signal:AbortSignal){
  try{
   if(!this.client)return;
   const parts:Buffer[]=[];
   let offset=0;
   const size=result.packBytes??result.totalBytes??result.pack_bytes;
   let total=typeof size==='number'?size:undefined;
   do{
    signal.throwIfAborted();
    const receipt=await this.client.videoSubmit(job.owner,job.jobId+':'+hash+':'+offset,'video.pack_chunk',
     {bvid:job.bvid,page:job.page,byteOffset:offset,maxBytes:chunkLimit},signal);
    this.checkedReceipt(receipt,'video.pack_chunk');
    if(pending(receipt))return;
    const failure=this.unpackResult(receipt.result);
    if(failure){
     this.data.updateJob(job.jobId,'failed','failed',null,failure.error,failure.message);
     return;
    }
    const part=chunk(receipt.result,offset,total,hash);
    total=part.total;
    parts.push(part.bytes);
    offset+=part.bytes.length;
    this.data.updateJob(job.jobId,'syncing','syncing',{stage:'syncing',done:offset,total});
   }while(offset<total);
   const bytes=Buffer.concat(parts,offset);
   if(createHash('sha256').update(bytes).digest('hex')!==hash)throw new FishError('BILIBILI_VIDEO_PACK_HASH_MISMATCH');
   let parsed:unknown;
   try{parsed=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}
   catch{throw new FishError('BILIBILI_VIDEO_PACK_INVALID');}
   this.data.savePack(watchPack(parsed,job.bvid,job.page),hash,job);
  }catch(error){
   const code=codeOf(error);
   if(['BILIBILI_VIDEO_PACK_INVALID','BILIBILI_VIDEO_PACK_HASH_MISMATCH','WINDOWS_WORKSPACE_INVALID_RESULT'].includes(code)){
    const failure=videoFailure(code);
    this.data.updateJob(job.jobId,'failed','failed',null,failure.error,failure.message);
   }else if(!signal.aborted&&code!=='WINDOWS_WORKSPACE_BRIDGE_UNAVAILABLE')console.error('Bilibili watch pack sync failed:',code);
  }
 }
 async refreshPending(signal:AbortSignal){
  if(!this.client)return;
  for(const job of this.data.pending()){
   if(signal.aborted)break;
   try{
    await this.status(job.owner,job.jobId,signal);
    await this.syncing.get(job.jobId);
   }catch(error){
    if(codeOf(error)==='WINDOWS_WORKSPACE_BRIDGE_UNAVAILABLE'||signal.aborted)break;
    if(codeOf(error)==='WINDOWS_WORKSPACE_JOB_NOT_FOUND'){
     const failure=videoFailure('BILIBILI_VIDEO_JOB_NOT_FOUND');
     this.data.updateJob(job.jobId,'failed','failed',null,failure.error,failure.message);
    }else console.error('Bilibili video job status failed:',codeOf(error));
   }
  }
 }
 async status(owner:string,id:unknown,signal:AbortSignal,bvid?:unknown){
  if(bvid!==undefined&&!validVideoId(bvid))throw new FishError('WINDOWS_WORKSPACE_INVALID_ARGS');
  const target=bvid??(validVideoId(id)?id:undefined);
  const job=target?this.data.latestVideoJob(owner,target):typeof id==='string'?this.data.resolveJobId(owner,id):undefined;
  if(target&&job?.functionName!=='video.prepare'){
   const summary=this.data.catalogForVideo(owner,target);
   if(summary)return {ok:true,isError:false,status:'ready',...summary,message:'本地已有文字观影包，可调用 video_watch_next。'};
  }
  if(!job)throw new FishError('BILIBILI_VIDEO_JOB_NOT_FOUND');
  if(job.status==='ready')return this.completed(job);
  if(job.status==='failed')return {...videoFailure(job.errorCode??'WINDOWS_WORKSPACE_BRIDGE_FAILED',job.errorMessage??undefined),jobId:job.ref};
  if(!this.client)return this.pendingReceipt(job);
  if(this.syncing.has(job.jobId))return this.pendingReceipt(job);
  let receipt;
  try{receipt=await this.client.videoStatus(owner,job.jobId,signal);}
  catch(error){
   if(codeOf(error)==='WINDOWS_WORKSPACE_BRIDGE_UNAVAILABLE'&&job.status!=='ready'){
    const pending=this.pendingReceipt(job);
    return {...pending,workerOnline:false,message:'桥接暂不可用，已保留原 jobId。'+(pending.waitInBackground?pending.message:'')};
   }
   throw error;
  }
  if(this.checkedReceipt(receipt,job.functionName)!==job.jobId)throw new FishError('WINDOWS_WORKSPACE_BRIDGE_FAILED');
  return this.consume(job,receipt,signal);
 }
 async execute(name:string,input:unknown,owner:string,source:VideoActor,exploration:boolean,key:string,signal:AbortSignal){
  try{
   signal.throwIfAborted();
   const settings=this.allow(owner,exploration,source);
   if(name==='bilibili_follow'){
    const args=videoFollowInput(input,source);
    return args.action==='list'?{ok:true,isError:false,follows:this.data.follows(),scope:'肥鱼本地关注列表'}:
     {ok:true,isError:false,follow:this.data.follow(args.action,args.uid,args.name,args.reason,source),scope:'肥鱼本地关注列表'};
   }
   if(name==='bilibili_discover'){
    const args=discoveryArgs(input),bridge=await this.bridge(signal);
    if(bridge.workerOnline&&bridge.capabilities.includes('bilibili.discover'))return await this.submit(owner,key,'bilibili.discover',args,source,signal);
    if(args.mode==='video_info'){
     const info=await bilibiliVideos('https://www.bilibili.com/video/'+args.bvid+'/',this.reader,signal);
     if(info?.videos.length)return {ok:true,isError:false,mode:args.mode,source:'B 站公开资料',
      videos:this.data.discovered(info.videos,args.mode,args.bvid??null,source)};
    }
    return videoFailure(bridge.workerOnline?'BILIBILI_VIDEO_WORKER_UNSUPPORTED':'BILIBILI_VIDEO_WORKER_OFFLINE');
   }
   if(name==='video_prepare_status'){
    const {jobId,bvid}=expectFields(input,['jobId','bvid']);
    if((jobId===undefined||jobId==='')&&(bvid===undefined||bvid==='')){
     return {ok:true,isError:false,...this.data.watchOverview(owner),
      message:'本地观影与备片总览。watching 中的 ready 表示已备片、未开看。查看单次备片的最新回执可传 jobId。'};
    }
    return await this.status(owner,jobId,signal,bvid===''?undefined:bvid);
   }
   if(name==='video_prepare'){
    const target=videoTarget(input,['forceReprocess']);
    const options=Object.fromEntries(Object.keys(prepareDefaults).map(key=>[key,settings[key as keyof typeof settings]]));
    const args=prepareArgs({...target,options});
    this.data.discovered([{bvid:args.bvid}],source==='owner'?'owner':'prepare',null,source);
    const summary=this.data.catalog(owner,args.bvid,args.page);
    if(summary&&!args.forceReprocess){
     const job=this.data.latestVideoJob(owner,args.bvid,args.page);
     if(job?.functionName==='video.prepare'&&job.status==='ready')return this.completed(job);
     return {ok:true,isError:false,status:'ready',...summary,message:'本地已有文字观影包，可调用 video_watch_next。'};
    }
    const prior=this.data.activePrepare(owner,args.bvid,args.page);
    if(prior)return await this.status(owner,prior.jobId,signal);
    return await this.submit(owner,key,'video.prepare',args,source,signal);
   }
   if(name==='video_watch_next'){
    const {bvid,page,mode,jumpToSec}=videoTarget(input,['mode','jumpToSec']);
    if(mode!==undefined&&mode!=='scene'&&mode!=='line'||jumpToSec!==undefined&&(typeof jumpToSec!=='number'||!Number.isFinite(jumpToSec)||jumpToSec<0||jumpToSec>86400)){
     throw new FishError('WINDOWS_WORKSPACE_INVALID_ARGS');
    }
    return {ok:true,isError:false,...this.data.watchNext(owner,bvid,page,mode,jumpToSec)};
   }
   if(name==='video_inspect_frame'){
    const args=frameArgs(input),bridge=await this.bridge(signal);
    if(!bridge.workerOnline||!bridge.capabilities.includes('video.inspect_frame')){
     return videoFailure(bridge.workerOnline?'BILIBILI_VIDEO_WORKER_UNSUPPORTED':'BILIBILI_VIDEO_WORKER_OFFLINE');
    }
    return await this.submit(owner,key,'video.inspect_frame',args,source,signal);
   }
   throw new FishError('TOOL_NOT_ALLOWED');
  }catch(error){
   if(signal.aborted)throw error;
   if(!(error instanceof FishError))throw error;
   return videoFailure(error.code);
  }
 }
}
