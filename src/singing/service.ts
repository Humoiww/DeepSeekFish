import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {PromptNumberGuard} from '../agent/prompt-numbers.js';
import {sendFailure} from '../agent/tool-feedback.js';
import {diagnosticSafe} from '../diagnostics.js';
import {curiosityPublicText} from '../exploration/state.js';
import {MemoryJournal} from '../memory/journal.js';
import {redactNurserySecrets} from '../nursery/client.js';
import {makeDir,safePath} from '../paths.js';
import type {Store} from '../storage/db.js';
import {codeOf,FishError,type Message,type Transport} from '../types.js';
import type {WindowsSingClient} from '../windows-workspace/client.js';
import {expectFields,jobIdPattern,object,ownerPattern,type JsonObject} from '../windows-workspace/protocol.js';
import {maxSongAudioBytes,singChunkArgs,singChunkLimit,singChunkResult,singGenerateArgs,singGenerateResult,type SingFunction} from '../windows-workspace/sing-protocol.js';
import {SingingStore,autoSendContext,type DeliveryMode,type Song,type SongDelivery} from './store.js';

const directory='runtime/outputs/singing';
const sha256=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const bounded=(value:string,max:number)=>(diagnosticSafe(value) as string).trim().slice(0,max);
const terminal=(song:Song)=>song.status==='ready'||song.status==='failed';
const waiting=(song:Song)=>!terminal(song)&&song.status!=='syncing';
const invalid=()=>new FishError('WINDOWS_WORKSPACE_INVALID_RESULT');
type SingingTransport=Pick<Transport,'canSendRecord'|'voice'|'attachment'>;
type Delivery='auto'|DeliveryMode;
type SingingOptions={
 now?:()=>number;
 allowAutoSend?:(owner:string,conversation:string)=>boolean;
 privateAccounts?:()=>readonly (string|undefined)[];
};

function receipt(value:JsonObject,name:SingFunction,expectedId?:string){
 const {jobId,status,workerOnline,progress,result}=value;
 if(typeof jobId!=='string'||!jobIdPattern.test(jobId)||expectedId&&jobId!==expectedId||value.function!==name||
  status!=='queued'&&status!=='leased'&&status!=='unknown'&&status!=='succeeded')throw invalid();
 return {jobId,status,workerOnline:workerOnline===true,progress,result} as const;
}

function progressView(value:unknown){
 if(!object(value))return null;
 const {stage,message,done,total,percent}=value;
 return {stage:typeof stage==='string'?bounded(stage,80):undefined,message:typeof message==='string'?bounded(message,240):undefined,
  done:typeof done==='number'&&Number.isFinite(done)?done:undefined,total:typeof total==='number'&&Number.isFinite(total)?total:undefined,
  percent:typeof percent==='number'&&Number.isFinite(percent)?percent:undefined};
}

function songView(song:Song,autoReceipt?:SongDelivery){
 const activity=song.status==='submitting'?{deliveryStatus:'unknown'}:song.status==='syncing'?
  {deliveryStatus:'running',submissionStatus:'running'}:terminal(song)?{}:{deliveryStatus:song.status};
 const autoSend=song.auto_send_conversation!==null;
 const autoSendState=autoReceipt&&autoReceipt.state!=='sending'?autoReceipt.state:song.auto_send_state;
 const message=song.status==='ready'?
  autoSendState==='sent'?'MP3 已同步，QQ 已确认送达。':autoSendState==='unconfirmed'?'发送回执未确认，请勿重复发送。':
  autoSendState==='pending'?'MP3 已同步，正在准备自动发送。':autoSendState==='failed'?'MP3 已同步，自动发送未完成，请查看回执。':
  'MP3 已同步，可以用 send_song 发送。':
  autoSend?'唱完后会自动发给主人，请直接回复主人，不要在当前回合反复查 sing_status。':
  '唱歌任务在后台进行，先回复或做别的事，下轮用 sing_status 查询原短号。';
 return {ok:song.status==='ready',isError:song.status==='failed',pending:!terminal(song),songId:song.ref,uuid:song.id,
  title:bounded(song.title,200),mode:song.mode,engine:song.engine?bounded(song.engine,80):null,status:song.status,stage:song.stage,
  progress:song.progress_json?JSON.parse(song.progress_json):null,durationSec:song.duration_sec,totalBytes:song.audio_bytes,
  audioSha256:song.audio_sha256,peakVramMb:song.peak_vram_mb,elapsedSec:song.elapsed_sec,createdAt:song.created_at,updatedAt:song.updated_at,
  ...activity,autoSend,autoSendState,...(autoReceipt?{autoSendReceipt:deliveryView(song,autoReceipt,true)}:{}),
  ...(song.status==='failed'?{error:song.error_code,message:song.error_message}:{message})};
}

function deliveryView(song:Song,row:SongDelivery,reused=false){
 const deliveryStatus=row.state==='sent'?'confirmed':row.state==='failed'?'failed':'unconfirmed';
 return {ok:row.state==='sent',isError:row.state==='failed',songId:song.ref,deliveryStatus,deliveryMode:row.mode,
  fallbackReason:row.fallback_reason,qqMessageId:row.qq_message_id,reused,...(row.error?{error:row.error}:{})};
}

export class SingingService{
 readonly data:SingingStore;
 private timer?:NodeJS.Timeout;
 private controller?:AbortController;
 private polling?:Promise<void>;
 private refreshes=new Map<string,Promise<void>>();
 private syncs=new Map<string,Promise<void>>();
 private autoSends=new Map<string,Promise<void>>();
 private memory?:MemoryJournal;
 private readonly options:SingingOptions;
 private readonly interactiveSync:boolean;
 constructor(private root:string,private store:Store,private client:WindowsSingClient,private transport:SingingTransport,options?:SingingOptions|(()=>number)){
  this.options=typeof options==='function'?{now:options}:options??{};
  // The original constructor reported 'syncing' to direct status callers.
  // The tool entry point and callers using the new options get immediate sync.
  this.interactiveSync=typeof options==='object';
  this.data=new SingingStore(store,this.options.now);
 }
 start(){
  if(this.timer)return;
  this.controller=new AbortController();
  const signal=this.controller.signal;
  this.timer=setInterval(()=>{
   if(!this.polling)this.polling=this.refreshPending(signal)
    .catch(error=>{if(!signal.aborted)this.store.audit('singing','',codeOf(error));}).finally(()=>{this.polling=undefined;});
  },15000);
  this.timer.unref();
 }
 async stop(){
  clearInterval(this.timer);this.timer=undefined;this.controller?.abort();
  await this.polling;
 }
 overview(owner:string){return {songs:this.data.recent(owner).map(song=>this.view(song))};}
 snapshot(owner:string,ref:string){return this.view(this.resolve(owner,ref));}
 private view(song:Song){
  const receipt=song.auto_send_conversation?this.data.delivery(song,song.auto_send_conversation,autoSendContext(song)):undefined;
  return songView(song,receipt);
 }
 private resolve(owner:string,ref:string){
  const song=this.data.resolve(owner,ref);
  if(!song)throw new FishError('SING_SONG_NOT_FOUND');
  return song;
 }
 async generate(owner:string,mode:'original'|'cover',input:unknown,requestKey:string,signal:AbortSignal,
  conversation=this.interactiveSync?'private:'+owner:undefined){
  signal.throwIfAborted();
  if(!ownerPattern.test(owner))throw new FishError('TOOL_NOT_ALLOWED');
  const {autoSend,...args}=expectFields(input,mode==='original'?['title','lyrics','style','durationSec','engine','refAudioPath','seed','autoSend']:
   ['title','sourceSongId','sourceAudioPath','refAudioPath','engine','lyrics','pitchShift','separateVocals','autoSend']);
  if(autoSend!==undefined&&typeof autoSend!=='boolean')throw new FishError('WINDOWS_WORKSPACE_INVALID_ARGS');
  if(conversation!==undefined&&conversation!=='private:'+owner)throw new FishError('TOOL_NOT_ALLOWED');
  let sourceSongId:string|undefined;
  if(args.sourceSongId!==undefined){
   if(typeof args.sourceSongId!=='string'||args.sourceAudioPath!==undefined)throw new FishError('WINDOWS_WORKSPACE_INVALID_ARGS');
   const source=this.resolve(owner,args.sourceSongId);
   if(source.status!=='ready')throw new FishError('SING_SOURCE_NOT_READY');
   sourceSongId=source.id;
  }
  const target=(autoSend??(conversation!==undefined))?'private:'+owner:null;
  const song=this.data.create(owner,requestKey,songId=>singGenerateArgs({...args,songId,mode,sourceSongId}),target);
  if(song.status==='submitting')await this.refresh(song,signal);
  return this.snapshot(owner,song.id);
 }
 async status(owner:string,ref:unknown,signal:AbortSignal,waitForSync=this.interactiveSync){
  signal.throwIfAborted();
  if(ref===undefined)return this.overview(owner);
  if(typeof ref!=='string')throw new FishError('SING_SONG_ID_INVALID');
  const song=this.resolve(owner,ref);
  if(waiting(song))await this.refresh(song,signal);
  const updated=this.resolve(owner,song.id);
  if(waitForSync||updated.auto_send_conversation)await this.completeReady(updated,signal);
  return this.snapshot(owner,song.id);
 }
 private refresh(song:Song,signal:AbortSignal){
  const active=this.refreshes.get(song.id);
  if(active)return active;
  const current=this.resolve(song.owner,song.id);
  if(!waiting(current))return;
  const work=this.readGeneration(current,signal).finally(()=>this.refreshes.delete(song.id));
  this.refreshes.set(song.id,work);
  return work;
 }
 private async readGeneration(song:Song,signal:AbortSignal){
  try{
   const args=singGenerateArgs(JSON.parse(song.args_json));
   const response=song.job_id?await this.client.singStatus(song.owner,song.job_id,signal):
    await this.client.singSubmit(song.owner,'sing-generate:'+song.request_key,'sing.generate',args,signal);
   signal.throwIfAborted();
   const current=receipt(response,'sing.generate',song.job_id??undefined);
   if(current.status!=='succeeded'){
    const progress=progressView(current.progress);
    this.data.progress(song,current.jobId,current.status,progress?.stage||current.status,progress);
    return;
   }
   const result=singGenerateResult(args,current.result);
   if(result.ok)this.data.generated(song,current.jobId,result);
   else this.data.failed(song,bounded(result.error.code,128),bounded(result.error.message,400),current.jobId);
  }catch(error){
   if(signal.aborted)throw error;
   this.refreshFailure(song,error);
  }
 }
 async refreshPending(signal:AbortSignal){
  for(const candidate of this.data.pending()){
   if(signal.aborted)break;
   try{
    if(waiting(candidate))await this.refresh(candidate,signal);
    await this.completeReady(this.resolve(candidate.owner,candidate.id),signal);
   }catch(error){
    if(signal.aborted)break;
    this.refreshFailure(candidate,error);
   }
  }
 }
 private async completeReady(song:Song,signal:AbortSignal){
  if(song.status==='syncing')await this.ensureSync(song,signal);
  signal.throwIfAborted();
  await this.tryAutoSend(this.resolve(song.owner,song.id),signal);
 }
 private ensureSync(song:Song,signal:AbortSignal){
  const active=this.syncs.get(song.id);
  if(active)return active;
  const current=this.resolve(song.owner,song.id);
  if(current.status!=='syncing')return;
  const work=this.sync(current,signal).catch(error=>{
   if(signal.aborted)throw error;
   this.refreshFailure(current,error);
  }).finally(()=>this.syncs.delete(song.id));
  this.syncs.set(song.id,work);
  return work;
 }
 private tryAutoSend(song:Song,signal:AbortSignal){
  const conversation=song.auto_send_conversation;
  if(song.status!=='ready'||song.auto_send_state!=='pending'||!conversation)return;
  const active=this.autoSends.get(song.id);
  if(active)return active;
  const work=this.deliverAutomatically(song,conversation,signal).finally(()=>this.autoSends.delete(song.id));
  this.autoSends.set(song.id,work);
  return work;
 }
 private async deliverAutomatically(song:Song,conversation:string,signal:AbortSignal){
  const guard=()=>{
   signal.throwIfAborted();
   if(conversation!=='private:'+song.owner||this.options.allowAutoSend&&this.options.allowAutoSend(song.owner,conversation)!==true)
    throw new FishError('SING_AUTO_SEND_NOT_ALLOWED');
  };
  const context=autoSendContext(song);
  const privacy={text:(value:string)=>new PromptNumberGuard([],this.store,true,[song.owner,...(this.options.privateAccounts?.()??[])]).text(value)};
  try{
   const result=await this.send({id:context,group:conversation,user:song.owner,text:'',at:this.options.now?.()??Date.now(),
    mentioned:false,event:'ordinary'},song.id,'auto',context,guard,privacy);
   const state=result.deliveryStatus;
   this.data.settleAutoSend(song,state==='confirmed'?'sent':state==='unconfirmed'?'unconfirmed':'failed');
  }catch(error){
   if(signal.aborted)return;
   this.data.settleAutoSend(song,'failed');
   this.store.audit('singing-auto-send','',codeOf(error));
  }
 }
 private refreshFailure(song:Song,error:unknown){
  const code=codeOf(error);
  if(code==='SING_CHUNK_PENDING'||code==='WINDOWS_WORKSPACE_BRIDGE_UNAVAILABLE'||code==='INTERNAL_ERROR'){
   this.data.deferred(song);
   if(code==='INTERNAL_ERROR')this.store.audit('singing','',code);
  }else this.data.failed(song,code,code);
 }
 private async chunk(song:Song,offset:number,signal:AbortSignal){
  const args=singChunkArgs({songId:song.id,byteOffset:offset,maxBytes:singChunkLimit});
  let state=receipt(await this.client.singSubmit(song.owner,`sing-chunk:${song.id}:${song.audio_sha256}:${offset}`,'sing.audio_chunk',args,signal),'sing.audio_chunk');
  for(let attempt=0;state.status!=='succeeded';attempt++){
   if(attempt===5||!state.workerOnline||state.status==='unknown')throw new FishError('SING_CHUNK_PENDING');
   await delay(1000,undefined,{signal});
   state=receipt(await this.client.singStatus(song.owner,state.jobId,signal),'sing.audio_chunk',state.jobId);
  }
  const result=singChunkResult(args,state.result);
  if(!result.ok)throw new FishError('SING_AUDIO_CHUNK_FAILED');
  if(result.totalBytes!==song.audio_bytes||result.audioSha256!==song.audio_sha256)throw new FishError('SING_AUDIO_HASH_MISMATCH');
  return Buffer.from(result.dataBase64,'base64');
 }
 private async sync(song:Song,signal:AbortSignal){
  const total=song.audio_bytes??0;
  if(!Number.isSafeInteger(total)||total<1||total>maxSongAudioBytes)throw invalid();
  const bytes=Buffer.alloc(total);
  for(let offset=0;offset<total;){
   signal.throwIfAborted();
   const chunk=await this.chunk(song,offset,signal);
   offset+=chunk.copy(bytes,offset);
  }
  if(sha256(bytes)!==song.audio_sha256)throw new FishError('SING_AUDIO_HASH_MISMATCH');
  signal.throwIfAborted();
  makeDir(this.root,directory);
  const relative=directory+'/'+song.id+'.mp3',file=safePath(this.root,relative);
  const temp=safePath(this.root,relative+'.'+randomUUID()+'.tmp');
  try{
   fs.writeFileSync(temp,bytes,{flag:'wx',mode:0o600});
   fs.renameSync(temp,file);
   this.data.ready(song,relative);
  }finally{fs.rmSync(temp,{force:true});}
 }
 private audio(song:Song){
  if(song.status!=='ready'||song.local_path!==directory+'/'+song.id+'.mp3')throw new FishError('SING_NOT_READY');
  const file=safePath(this.root,song.local_path),stat=fs.lstatSync(file,{throwIfNoEntry:false});
  if(!stat?.isFile()||stat.nlink!==1||stat.size!==song.audio_bytes||stat.size<1||stat.size>maxSongAudioBytes)
   throw new FishError('SING_AUDIO_NOT_AVAILABLE');
  const bytes=fs.readFileSync(file);
  if(bytes.length!==stat.size||sha256(bytes)!==song.audio_sha256)throw new FishError('SING_AUDIO_HASH_MISMATCH');
  return bytes;
 }
 private archiveDelivery(song:Song,row:SongDelivery){
  if(row.state!=='sent'||!row.qq_message_id)return;
  try{
   const id='singing:'+createHash('sha256').update(JSON.stringify([song.id,row.context_id])).digest('hex');
   const memory=this.memory??=new MemoryJournal(this.root,this.store);
   if(this.store.db.prepare('SELECT 1 FROM memory_events WHERE conversation=? AND event_id=?').get(row.conversation,id))return;
   const title=curiosityPublicText(bounded(redactNurserySecrets(song.title),200)).replace(/https?:\/\/\S+/giu,'[链接]')
    .replace(/[\s\u0000-\u001f\u007f]+/gu,' ').trim();
   const duration=song.duration_sec===null?'时长未知':`${Math.round(song.duration_sec)} 秒`;
   const text=`已发送${row.mode==='voice'?'语音条':'MP3 文件'}《${title||'未命名歌曲'}》（${song.ref}，${duration}）。`;
   memory.record({id,conversation:row.conversation,actor:'DeepSeekFish',replyTo:song.owner,role:'assistant',text,
    at:row.updated_at,source:'singing',nativeMessageId:row.qq_message_id});
   this.store.db.prepare('INSERT OR IGNORE INTO messages(id,grp,usr,text,at,mentioned,event,reply_to) VALUES (?,?,?,?,?,?,?,?)')
    .run(id,row.conversation,'DeepSeekFish',text,row.updated_at,0,'ordinary',song.owner);
  }catch(error){this.store.audit('singing-archive','',codeOf(error));}
 }
 async send(message:Message,ref:unknown,delivery:unknown='auto',contextId=message.id,guard=()=>{},privacy?:Pick<PromptNumberGuard,'text'>){
  guard();
  if(!ownerPattern.test(message.user)||message.group!=='private:'+message.user)throw new FishError('TOOL_NOT_ALLOWED');
  if(typeof ref!=='string')throw new FishError('SING_SONG_ID_INVALID');
  if(delivery!=='auto'&&delivery!=='voice'&&delivery!=='file')throw new FishError('WINDOWS_WORKSPACE_INVALID_ARGS');
  const choice:Delivery=delivery,song=this.resolve(message.user,ref),conversation=message.group;
  const old=this.data.delivery(song,conversation,contextId);
  if(old){this.archiveDelivery(song,old);return deliveryView(song,old,true);}
  const content=[song.title,song.lyrics,song.style].filter(Boolean).join('\n');
  privacy?.text(content);
  const bytes=this.audio(song),name=song.ref+'.mp3';
  let mode:DeliveryMode=choice==='file'?'file':'voice',fallbackReason:string|null=null;
  if(choice==='auto'){
   const canRecord=this.transport.voice&&await this.transport.canSendRecord?.().catch(()=>false);
   if(canRecord!==true){mode='file';fallbackReason='record_unavailable';}
  }
  if(mode==='voice'&&!this.transport.voice||mode==='file'&&!this.transport.attachment)throw new FishError('SING_DELIVERY_UNAVAILABLE');
  guard();
  privacy?.text(content);
  const existing=this.data.claimDelivery(song,conversation,contextId,mode,fallbackReason);
  if(existing){this.archiveDelivery(song,existing);return deliveryView(song,existing,true);}
  const finish=(state:Exclude<SongDelivery['state'],'sending'>,messageId:string|null,error:string|null)=>{
   const row=this.data.updateDelivery(song,conversation,contextId,state,mode,fallbackReason,messageId,error);
   this.archiveDelivery(song,row);
   if(row.state==='sent'&&song.auto_send_conversation===conversation)this.data.settleAutoSend(song,'sent');
   return deliveryView(song,row);
  };
  let response:{messageId?:string}|undefined;
  if(mode==='voice'){
   try{response=await this.transport.voice!(message,bytes,name);}
   catch(error){
    const code=codeOf(error);
    if(code!=='ONEBOT_ACTION_FAILED'){
     const failure=sendFailure(error,'send_song','dispatch');
     return finish(failure.submissionStatus==='not_submitted'?'failed':'unconfirmed',null,code);
    }
    if(choice!=='auto'||!this.transport.attachment)return finish('failed',null,code);
    try{guard();privacy?.text(content);}catch(revoked){return finish('failed',null,codeOf(revoked));}
    mode='file';fallbackReason='voice_rejected';
    this.data.updateDelivery(song,conversation,contextId,'sending',mode,fallbackReason,null,null);
   }
  }
  if(mode==='file'){
   try{response=await this.transport.attachment!(message,bytes,name);}
   catch(error){
    const code=codeOf(error),failure=sendFailure(error,'send_song','dispatch');
    const detail=object(error)&&object(error.diagnostic)?error.diagnostic:undefined;
    const knownNotSent=failure.submissionStatus==='not_submitted'||failure.submissionStatus==='rejected'&&
     detail?.status==='failed'&&Number.isSafeInteger(detail.retcode)&&detail.retcode!==0;
    return finish(knownNotSent?'failed':'unconfirmed',null,code);
   }
  }
  const id=response?.messageId;
  return typeof id==='string'&&/^-?\d{1,20}$/.test(id)&&!/^-?0+$/.test(id)?finish('sent',id,null):finish('unconfirmed',null,'ONEBOT_SEND_UNCONFIRMED');
 }
}
