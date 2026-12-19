import fs from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {FishError,codeOf} from '../types.js';
import {safePath,writePrivateAtomic} from '../paths.js';
import {boundedInteger,devPolicies} from '../windows-workspace/dev-protocol.js';
import {expectFields,workspaceArgs,type JsonObject} from '../windows-workspace/protocol.js';
import {taskIdPattern,type BridgeEvent} from './agy-bridge-types.js';
import {bridgeText} from './bridge-records.js';
import {hash} from './workspace.js';
import {AstraWorkspace,fingerprint,invalid,pending,preview,studioPath,type Receipt} from './astra-workspace.js';

const str={type:'string'},integer={type:'integer'},choice=(...values:string[])=>({...str,enum:values});
function tool(name:string,description:string,properties:JsonObject={},required=Object.keys(properties)){
 return {type:'function',name,description,inputSchema:{type:'object',additionalProperties:false,properties,required}};
}

export const windowsTools=[
 tool('windows_file','工作区相对路径。list、stat、mkdir、read_text 或 write_text。文本最大 256 KiB，写入默认 create，改已有脚本需明确指定 overwrite。用它传完整 Blender 脚本。',
  {op:choice('list','stat','mkdir','read_text','write_text'),path:str,content:str,mode:choice('create','overwrite')},['op','path']),
 tool('windows_reference','直接同步肥鱼的官方角色设定图到工作区并查看实际图片。返回已校验的相对路径，可交给 Blender。'),
 tool('windows_view_image','查看 Windows 工作区实际的 PNG、JPEG 或 WebP 图片，最大 16 MiB。优先渲染小尺寸检查图、三视图或关键帧拼图。',{path:str}),
 tool('windows_run','启动 Windows 程序，每个参数最多 4096 字符。cwd 默认工作区根。CPU 最长 900 秒，GPU 最长 3600 秒。长任务用 background=true，保留 jobId。已成功的相同命令会复用，修改脚本后可再跑。',
  {program:choice('python','python-video','node','git','pwsh'),args:{type:'array',items:str},cwd:str,gpu:{type:'boolean'},timeoutSec:integer,background:{type:'boolean'}},['program','args']),
 tool('windows_job','限当前任务作业。status 查进度，wait 等待完成（默认等到结束），cancel 取消，logs 按字节偏移读增量日志。普通任务直接看最终 tail，禁止高频轮询。',
  {jobId:str,action:choice('status','wait','cancel','logs'),seconds:integer,byteOffset:integer},['jobId','action']),
 tool('windows_checkpoint','在关键阶段保存已做事项、工作区路径、验收发现与下一步，便于中断后续作。不要保存代码、密钥和完整日志。',{note:str}),
];

type Job={id?:string;name:string;requestId:string;signature:string;status:string;started:number;ok?:boolean;cancelRequested?:boolean};
type State={threadId:string;taskId:string;started:number;revision:number;note?:string;jobs:Job[];lastFile?:string;lastImage?:string;visual?:boolean;done?:boolean};
type Input={threadId:string;taskId:string;started:number;root:string;stateDir:string;socket:string;resume:boolean;visual:boolean;
 signal:AbortSignal;event:(e:BridgeEvent)=>void};
type ViewedFrame={path:string;sha256:string;jobId?:string;revision:number};
type ImageDelivery={tool:string;path:string;digest:string;title:string;text:string;
 preview?:ViewedFrame};
type ToolResult={success:boolean;contentItems:({type:'inputText';text:string}|{type:'inputImage';imageUrl:string})[]};
const answer=(data:unknown,success=true,imageUrl?:string):ToolResult=>{
 const result:ToolResult={success,contentItems:[{type:'inputText',text:bridgeText(JSON.stringify(data),20000)??''}]};
 if(imageUrl)result.contentItems.push({type:'inputImage',imageUrl});
 return result;
};
export const toolError=(reason:string)=>answer({error:reason},false);
const good=(r:Receipt)=>r.status==='succeeded'&&r.result?.ok===true&&!!r.finishedAt&&Number.isFinite(Date.parse(r.finishedAt))&&
 r.result.exitCode===0&&!r.result.timedOut&&!r.result.cancelled;

// Copy before switching the binding. Keep the old checkpoint intact on any failure.
export function carryWindowsCheckpoint(directory:string,source:string,destination:string){
 if(!taskIdPattern.test(source)||!taskIdPattern.test(destination)||source===destination)throw invalid();
 const old=safePath(directory,'astra-windows-'+source+'.json'),name='astra-windows-'+destination+'.json';
 if(!fs.existsSync(old))return;
 if(fs.existsSync(safePath(directory,name)))throw invalid();
 const state=JSON.parse(fs.readFileSync(old,'utf8')) as State;
 if(state.threadId!==source||!taskIdPattern.test(state.taskId)||!Array.isArray(state.jobs))throw invalid();
 writePrivateAtomic(directory,name,JSON.stringify({...state,threadId:destination}));
}

export class AstraWindows{
 private readonly client:AstraWorkspace;
 private readonly filename:string;
 private state:State;
 private stop=new AbortController();
 private watches=new Map<Job,Promise<void>>();
 private receipts=new Map<Job,Receipt>();
 private seen=new Map<string,Promise<ToolResult>>();
 private logs=new Map<string,{at:number;result:ToolResult}>();
 private images=new Map<string,ImageDelivery>();
 // Only this turn's acknowledged pixels count. Checkpoint paths are hints, never evidence.
 private frames=new Map<string,ViewedFrame>();
 private latestImage=new Map<string,string>();
 private failedImage=false;
 private fileReceipt?:Receipt;
 private referencePath?:string;
 private previousJobs:Job[]=[];
 private submitting=false;
 private failed=false;
 private touched=new Set<Job>();

 constructor(private options:Input){
  const {root,stateDir,socket,taskId,threadId,started,resume}=options;
  this.client=new AstraWorkspace(socket,root);
  this.filename='astra-windows-'+threadId+'.json';
  this.state={taskId,threadId,started,jobs:[],revision:0};
  const file=safePath(stateDir,this.filename);
  if(fs.existsSync(file)){
   const previous=JSON.parse(fs.readFileSync(file,'utf8')) as State;
   if(previous.threadId!==threadId||!taskIdPattern.test(previous.taskId)||!Array.isArray(previous.jobs))throw invalid();
   if(previous.taskId===taskId||resume&&!previous.done){
    this.state=previous;
    this.state.taskId=taskId;
   }else if(resume){
    this.state.note=previous.note;
    this.state.lastFile=previous.lastFile;
    this.state.lastImage=previous.lastImage;
   }else{
    this.previousJobs=previous.jobs.filter(j=>pending(j.status)||j.status==='unknown');
   }
  }
  this.state.visual||=options.visual;
 }

 private save(){writePrivateAtomic(this.options.stateDir,this.filename,JSON.stringify(this.state));}
 private emit(title:string,text?:string){this.options.event({role:'bridge',title,text:bridgeText(text,650)});}

 async start(){
  await this.client.online(this.options.signal);
  for(const job of this.previousJobs){
   if((await this.client.status(job,this.options.signal)).status!=='succeeded')
    throw new FishError('WINDOWS_PREVIOUS_TASK_PENDING');
  }
  for(const job of this.state.jobs){
   if(pending(job.status)||job.status==='unknown'){
    try{this.update(job,await this.client.status(job,this.options.signal));}
    catch(error){
     // A crash between persisting the key and submitting the request leaves no job.
     if(job.id||codeOf(error)!=='WINDOWS_WORKSPACE_JOB_NOT_FOUND')throw error;
     job.status='not_submitted';
    }
    if(pending(job.status))this.watch(job);
   }
  }
  this.save();
  const {note,lastFile,lastImage,jobs}=this.state;
  if(note||lastFile||lastImage||jobs.length)this.emit('已读取 Windows 断点',note??lastImage??lastFile);
  return {note,lastFile,lastImage,visual:this.state.visual,jobs:jobs.filter((j,i)=>pending(j.status)||j.status==='unknown'||i>=jobs.length-6).map(j=>({jobId:j.id,status:j.status,ok:j.ok}))};
 }

 // Record the request key before crossing the socket. Recovery queries it without replaying a command.
 private update(job:Job,r:Receipt){
  if(!(Date.parse(r.createdAt)>=job.started)||job.id&&r.jobId!==job.id||r.function!==job.name)throw invalid();
  const prior=this.receipts.get(job);
  this.receipts.set(job,r);
  if(!prior||prior.status!==r.status||JSON.stringify(prior.progress)!==JSON.stringify(r.progress)){
   job.id=r.jobId;
   job.status=r.status;
   job.ok=good(r);
   this.save();
   const title=pending(r.status)?r.status==='leased'?'Windows 正在执行':'Windows 已排队':
    job.ok?'Windows 执行成功':r.result?.cancelled?'Windows 已取消':r.status==='unknown'?'Windows 状态待核对':'Windows 执行失败';
   this.emit(title,[job.id,r.progress?JSON.stringify(r.progress):'',r.result?.exitCode!=null?'退出码 '+r.result.exitCode:''].filter(Boolean).join(' · '));
  }
 }

 private watch(job:Job){
  if(this.watches.has(job))return;
  const signal=AbortSignal.any([this.stop.signal,this.options.signal,AbortSignal.timeout(3800_000)]);
  const monitor=async()=>{
   while(pending(job.status)){
    const t=Date.now();
    const next=await this.client.status(job,signal,8000);
    this.update(job,next);
    if(pending(job.status)&&Date.now()-t<500)await delay(1000,undefined,{signal});
   }
  };
  const promise=monitor().catch(()=>{
   if(!signal.aborted||!this.stop.signal.aborted&&!this.options.signal.aborted)this.emit('Windows 进度暂不可用，保留断点',job.id);
  }).finally(()=>this.watches.delete(job));
  this.watches.set(job,promise);
 }

 private async wait(job:Job,signal:AbortSignal,seconds?:number){
  if(pending(job.status)){
   this.watch(job);
   const controller=new AbortController();
   try{
    const wait=delay((seconds??3900)*1000,undefined,{signal:AbortSignal.any([signal,controller.signal]),ref:false});
    await Promise.race([wait,this.watches.get(job)]);
   }finally{controller.abort();}
  }
  if(!this.receipts.has(job))this.update(job,await this.client.status(job,signal));
 }

 private async cancel(job:Job,signal:AbortSignal){
  if(!job.id)this.update(job,await this.client.status(job,signal));
  if(job.status==='succeeded'||job.cancelRequested)return;
  const receipt=await this.client.submit('dev.cancel',{targetJobId:job.id,reason:'Astra task stopped'},signal,fingerprint('cancel',job.requestId),0);
  if(receipt.status==='unknown'||receipt.result?.ok===false)throw invalid();
  job.cancelRequested=true;
  this.save();
  this.emit('已请求停止 Windows 作业',job.id);
 }

 private async jobCommand(job:Job,a:JsonObject,signal:AbortSignal){
  this.touched.add(job);
  if(a.action==='logs'){
   const offset=boundedInteger(a.byteOffset??0,0);
   const key=job.id+'@'+offset,cached=this.logs.get(key);
   if(cached&&Date.now()-cached.at<10_000)return cached.result;
   const receipt=await this.client.perform('dev.logs',{targetJobId:job.id,byteOffset:offset,maxBytes:8192},signal);
   const value=receipt.result!;
   if(!value.ok)throw invalid();
   const text=typeof value.text==='string'?value.text:typeof value.dataBase64==='string'?Buffer.from(value.dataBase64,'base64').toString():'';
   const result=answer({byteOffset:offset,nextByteOffset:value.nextByteOffset??offset+Buffer.byteLength(text),text:bridgeText(text,8192)});
   this.logs.set(key,{at:Date.now(),result});
   return result;
  }
  if(a.action==='cancel'){
   await this.cancel(job,signal);
   // Preserve the difference between a queued request and a confirmed process stop.
   if(pending(job.status))await this.wait(job,signal,12);
  }
  else if(a.action==='wait')await this.wait(job,signal,a.seconds===undefined?undefined:boundedInteger(a.seconds,1,3800));
  else if(a.action!=='status')throw invalid();
  if(!this.receipts.has(job)||job.status==='unknown'||pending(job.status)&&!this.watches.has(job))this.update(job,await this.client.status(job,signal));
  const r=this.receipts.get(job)!;
  return answer({jobId:job.id,status:r.status,progress:r.progress,cancelRequested:job.cancelRequested,ok:job.ok,
   exitCode:r.result?.exitCode,cancelled:r.result?.cancelled,timedOut:r.result?.timedOut,tail:bridgeText(r.result?.tail,4000),
   error:r.result?.error},pending(r.status)||good(r)||a.action==='cancel');
 }

 private async run(a:JsonObject,signal:AbortSignal){
  if(this.submitting||a.gpu!==undefined&&typeof a.gpu!=='boolean'||a.background!==undefined&&typeof a.background!=='boolean')throw invalid();
  const name=a.gpu?'dev.gpu_run':'dev.exec';
  const args=devPolicies[name].args({program:a.program,args:a.args,cwd:studioPath(a.cwd??'.',true),timeoutSec:a.timeoutSec??(a.gpu?3600:900)});
  const signature=fingerprint(name,args,this.state.revision);
  let job=this.state.jobs.findLast(j=>j.signature===signature);
  if(!job||job.status==='not_submitted'||job.status==='succeeded'&&!job.ok){
   if(this.state.jobs.some(j=>j.status==='unknown'||!j.id&&j.status!=='not_submitted'))throw new FishError('WINDOWS_WORKSPACE_RECEIPT_UNKNOWN');
   signal.throwIfAborted();
   this.submitting=true;
   try{
    await this.client.online(signal);
    const requestId=fingerprint(this.options.taskId,signature,this.state.jobs.length);
    job={requestId,name,signature,status:'queued',started:Date.now()};
    this.state.jobs.push(job);
    this.save();
    const receipt=await this.client.submit(name,args,signal,requestId,0);
    this.update(job,receipt);
    if(pending(job.status))this.watch(job);
   }finally{this.submitting=false;}
  }
  return this.jobCommand(job,{action:a.background?'status':'wait'},signal);
 }

 private async execute(name:string,raw:unknown,callId:string,signal:AbortSignal){
  signal.throwIfAborted();
  const spec=windowsTools.find(t=>t.name===name);
  if(!spec)throw invalid();
  const a=expectFields(raw,Object.keys(spec.inputSchema.properties));
  if(name==='windows_run')return this.run(a,signal);
  if(name==='windows_job'){
   const job=this.state.jobs.find(j=>j.id&&j.id===a.jobId);
   if(!job)throw new FishError('WINDOWS_JOB_OUT_OF_SCOPE');
   return this.jobCommand(job,a,signal);
  }
  if(name==='windows_checkpoint'){
   const note=bridgeText(a.note,1200)?.trim();
   if(!note)throw invalid();
   this.state.note=note;
   this.save();
   this.emit('Windows 断点已保存',note);
   return answer({saved:true});
  }
  if(name==='windows_file'){
   if(typeof a.op!=='string'||!['mkdir','read_text','stat','list','write_text'].includes(a.op)||a.mode==='append')throw invalid();
   const args=workspaceArgs({...a,path:studioPath(a.path,a.op==='list'||a.op==='stat'),...(a.op==='write_text'?{mode:a.mode??'create'}:{})});
   const writing=args.op==='write_text'||args.op==='mkdir';
   if(writing&&/^whalechan-reference-/i.test(args.path))throw invalid();
   const r=await this.client.perform('workspace.fs',args,signal,fingerprint('workspace.fs',this.options.taskId,callId));
   if(r.result?.ok!==true)return answer(r.result,false);
   if(writing){
    this.state.revision++;
    this.state.lastFile=args.path;
    this.save();
   }
   if(writing||!this.fileReceipt)this.fileReceipt=r;
   return answer(r.result);
  }
  if(name==='windows_reference'){
   const {bytes,info,reused}=await this.client.syncReference(signal);
   const {imageUrl,width,height}=await preview(bytes);
   this.images.set(callId,{tool:name,path:info.path,digest:hash(imageUrl),title:reused?'已核对角色参考图':'已同步角色参考图',text:info.path});
   return answer({path:info.path,reused,width,height},true,imageUrl);
  }
  if(name==='windows_view_image'){
   const path=studioPath(a.path);
   if(!/\.(?:jpe?g|png|webp)$/i.test(path))throw new FishError('WINDOWS_PREVIEW_FORMAT');
   const job=this.state.jobs.at(-1);
   const revision=this.state.revision;
   this.latestImage.set(path,callId);
   this.frames.delete(path);
   const info=await this.client.stat(path,signal);
   const {imageUrl,width,height}=await preview(await this.client.download(info,signal));
   // Other jobs can be rendering different files. Compare this file again after they finish.
   const candidate=info.sha256!==this.client.reference().info.sha256;
   this.images.set(callId,{tool:name,path,digest:hash(imageUrl),title:'Codex 已收到画面',text:path+' · '+width+' × '+height,
    preview:candidate?{path,sha256:info.sha256,jobId:job?.id,revision}:undefined});
   return answer({path,width,height},true,imageUrl);
  }
  throw invalid();
 }

 get pendingImageIds(){return [...this.images.keys()];}

 // Reading bytes locally is not proof that Codex accepted our tool response.
 acknowledge(item:{id:string;tool:string;success?:boolean;status:string;contentItems?:{type:string;imageUrl?:string}[]}){
  const expected=this.images.get(item.id);
  if(!expected)return;
  const accepted=expected.tool===item.tool&&item.status==='completed'&&item.success===true&&
   Array.isArray(item.contentItems)&&item.contentItems.some(part=>part?.type==='inputImage'&&
    typeof part.imageUrl==='string'&&hash(part.imageUrl)===expected.digest);
  if(!accepted){
   this.emit('Codex 未确认图片回执',expected.path);
   return;
  }
  this.images.delete(item.id);
  if(expected.tool==='windows_reference')this.referencePath=expected.path;
  const proof=expected.preview;
  if(proof&&this.latestImage.get(proof.path)===item.id){
   this.frames.set(proof.path,proof);
   this.state.lastImage=proof.path;
   try{this.save();}
   catch{this.emit('图片验收断点保存失败');}
  }
  this.emit(expected.title,expected.text);
 }

 async call(name:string,args:unknown,callId:string,signal:AbortSignal){
  if(typeof callId!=='string'||!callId||callId.length>256||this.stop.signal.aborted)return toolError('INVALID_CALL');
  const cached=this.seen.get(callId);
  if(cached)return cached;
  const operation=this.execute(name,args,callId,AbortSignal.any([this.options.signal,this.stop.signal,signal]))
   .catch(error=>toolError(codeOf(error))).then(result=>{
    if(name==='windows_view_image')this.failedImage=!result.success;
    else this.failed=!result.success;
    if(!result.success)this.emit('Windows 工具未完成',name);
    return result;
   });
  this.seen.set(callId,operation);
  // Do not retain base64 previews or scripts over an entire modeling session.
  if(this.seen.size>5)this.seen.delete(this.seen.keys().next().value!);
  return operation;
 }

 // Visual evidence is advisory. Never fetch a path supplied only in a model reply.
 private async reviewPictures(input:unknown){
  const {signal}=this.options;
  const until=AbortSignal.any([signal,AbortSignal.timeout(12_000)]);
  const paths=new Set<string>(),matched:string[]=[],notes=new Set<string>();
  if(Array.isArray(input)){
   for(const value of input){
    try{paths.add(studioPath(value));}catch{notes.add('预览路径无效');}
   }
  }else notes.add('缺少成品图清单');
  // The fallback below is evidence only. Never publish drafts inferred from tool history.
  const explicit=paths.size>0;
  if(!paths.size){
   const last=this.state.jobs.at(-1);
   for(const f of this.frames.values()){
    if(f.jobId===last?.id&&f.revision===this.state.revision)paths.add(f.path);
   }
  }
  for(const [id,item] of this.images){
   if(item.tool==='windows_reference'||this.latestImage.get(item.path)===id)notes.add(item.path+' 未确认收到');
  }
  if(this.failedImage)notes.add('最后一次看图未成功');
  if(!paths.size&&!notes.size&&(this.state.visual||this.frames.size))notes.add('缺少本轮成品图回执');
  for(const path of paths){
   const frame=this.frames.get(path);
   if(!frame){notes.add(path+' 未确认收到');continue;}
   try{
    until.throwIfAborted();
    if((await this.client.stat(path,until)).sha256===frame.sha256)matched.push(path);
    else notes.add(path+' 已变化');
   }catch(error){
    signal.throwIfAborted();
    notes.add(path+(codeOf(error)==='WINDOWS_FILE_MISSING'?' 已找不到':' 暂时无法复核'));
   }
  }
  const pictures=explicit?matched.map(path=>({path,sha256:this.frames.get(path)!.sha256})):[];
  return {pictures,preview:matched.join('、')||undefined,warning:bridgeText([...notes].join('，'),420)};
 }

 async verify(previewPaths:unknown=[]){
  const {signal}=this.options;
  const last=this.state.jobs.at(-1);
  // A watcher may have lost its last long poll. Reconcile by id without replaying the command.
  for(const job of this.state.jobs){
   if(pending(job.status)||job.status==='unknown')this.update(job,await this.client.status(job,signal,1200));
  }
  if(this.state.jobs.some(j=>pending(j.status)))throw new FishError('WINDOWS_STILL_RUNNING');
  const pictureActivity=this.frames.size||this.images.size||this.failedImage;
  if(this.failed||this.state.jobs.some(j=>j.status==='unknown')||
     last&&(!last.ok||last.cancelRequested||!this.touched.has(last)&&!pictureActivity))
   throw new FishError('WINDOWS_UNCONFIRMED');
  if(!last&&!pictureActivity&&!this.fileReceipt&&!this.referencePath)
   throw new FishError('WINDOWS_UNCONFIRMED');
  const checks=[];
  for(const job of this.state.jobs){
   if(!job.ok||!this.touched.has(job)&&job!==last)continue;
   const r=await this.client.status(job,signal);
   if(!good(r)||!(Date.parse(r.createdAt)>=job.started))throw invalid();
   checks.push({jobId:r.jobId,function:r.function,createdAt:r.createdAt,finishedAt:r.finishedAt!,exitCode:0});
  }
  if(this.fileReceipt){
   const {jobId:id}=this.fileReceipt;
   const r=await this.client.status({id,requestId:'',name:'workspace.fs'},signal);
   if(r.status!=='succeeded'||!r.result?.ok||!r.finishedAt||!(Date.parse(r.createdAt)>=this.options.started))throw invalid();
   checks.push({jobId:id,function:r.function,createdAt:r.createdAt,finishedAt:r.finishedAt});
  }
  const pictures=await this.reviewPictures(previewPaths);
  signal.throwIfAborted();
  this.state.done=true;
  this.save();
  return {checks,...pictures,reference:this.referencePath};
 }

 async close(cancel:boolean){
  this.stop.abort();
  await Promise.allSettled(this.watches.values());
  if(cancel){
   const timeout=AbortSignal.timeout(6000);
   await Promise.all(this.state.jobs.filter(j=>pending(j.status)||j.status==='unknown').map(async j=>{
    try{await this.cancel(j,timeout);}
    catch{this.emit('停止回执未确认，请续接核查',j.id);}
   }));
  }
 }
}
