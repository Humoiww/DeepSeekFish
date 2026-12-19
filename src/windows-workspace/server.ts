import {createHash,timingSafeEqual} from 'node:crypto';
import {EventEmitter,once} from 'node:events';
import fs from 'node:fs';
import {createServer,STATUS_CODES,type IncomingMessage,type Server,type ServerResponse} from 'node:http';
import net from 'node:net';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {FishError} from '../types.js';
import {
 expectFields,functionNames,jobIdPattern,object,ownerPattern,qqFunctions,workspaceArgs,workspaceCompletionLimit,workspacePage,
 type FunctionName,type JsonObject,
} from './protocol.js';
import {videoFunctions,waitsForInteractiveVideoReceipt} from './video-protocol.js';
import {singFunctions} from './sing-protocol.js';
import {videoStudioFunctions} from './video-studio-protocol.js';
import {boundedInteger,devFunctions,devOwner,devWritablePath,imageReadArgs} from './dev-protocol.js';
import {WorkspaceQueue} from './queue.js';
import {queueOutputAccess} from './output-access.js';

const digest=(text:string)=>createHash('sha256').update(text).digest();
const compatibleTimeout=60_000;

class HttpProblem extends Error{
 constructor(readonly status:number,readonly code:string,message:string){super(message);}
}

function json(response:ServerResponse,status:number,body:JsonObject,type='application/json'){
 const value=JSON.stringify(body);
 response.writeHead(status,{'Content-Type':type,'Content-Length':Buffer.byteLength(value),'Cache-Control':'no-store'});
 response.end(value);
}

function hasBody(request:IncomingMessage){
 return !!request.headers['transfer-encoding']||Number(request.headers['content-length']??0)>0;
}

async function readJson(request:IncomingMessage,limit=workspaceCompletionLimit):Promise<unknown>{
 if(request.headers['content-type']?.split(';')[0].trim().toLowerCase()!=='application/json'){
  throw new HttpProblem(415,'unsupported_media_type','Send application/json.');
 }
 if(Number(request.headers['content-length'])>limit)throw new HttpProblem(413,'body_too_large','JSON body exceeds the size limit.');
 const chunks:Buffer[]=[];
 let size=0;
 for await(const chunk of request.iterator({destroyOnReturn:false})){
  size+=chunk.length;
  if(size>limit)throw new HttpProblem(413,'body_too_large','JSON body exceeds the size limit.');
  chunks.push(chunk);
 }
 try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}
 catch{throw new HttpProblem(400,'invalid_json','Expected a valid JSON object.');}
}

function http(handler:(req:IncomingMessage,res:ServerResponse)=>Promise<void>,idleTimeoutMs=10_000):Server{
 const server=createServer(async(request,response)=>{
  try{await handler(request,response);}
  catch(error){
   if(response.destroyed)return;
   if(response.headersSent){response.destroy();return;}
   const status=error instanceof HttpProblem?error.status:
    error instanceof FishError?error.code==='WINDOWS_WORKSPACE_JOB_NOT_FOUND'?404:
     /_CONFLICT$/.test(error.code)?409:400:500;
   const code=error instanceof HttpProblem||error instanceof FishError?error.code:'internal_error';
   const detail=error instanceof HttpProblem?error.message:status===500?'The workspace bridge could not process the request.':code;
   if(!request.complete)response.setHeader('Connection','close');
   if(status===500)console.error('Windows workspace request failed:',error instanceof Error?error.name:'unknown');
   json(response,status,{type:'about:blank',title:STATUS_CODES[status],status,code,detail},'application/problem+json');
  }
 });
 server.headersTimeout=5000;
 server.requestTimeout=20_000;
 server.keepAliveTimeout=5000;
 server.setTimeout(idleTimeoutMs,socket=>socket.destroy());
 return server;
}

function capabilities(value:unknown):FunctionName[]{
 if(!Array.isArray(value)||value.length>64||value.some(name=>typeof name!=='string'||name.length>128)){
  throw new HttpProblem(400,'invalid_capabilities','Send a capabilities array of function names.');
 }
 return functionNames.filter(name=>value.includes(name));
}

async function claimOptions(request:IncomingMessage){
 const input=hasBody(request)?expectFields(await readJson(request,128*1024),['capabilities','supportedCapabilities','workerInfo']):{};
 const {capabilities:offered,supportedCapabilities,workerInfo}=input;
 if(workerInfo!==undefined&&(!object(workerInfo)||Buffer.byteLength(JSON.stringify(workerInfo))>4096)){
  throw new FishError('WINDOWS_WORKSPACE_INVALID_ARGS');
 }
 const claimable=offered===undefined?(supportedCapabilities===undefined?capabilities(['demo.echo']):[]):capabilities(offered);
 const supported=supportedCapabilities===undefined?claimable:capabilities(supportedCapabilities);
 return {claimable,supported,workerInfo:workerInfo??null};
}

function waitForReceipt(events:EventEmitter,id:string,response:ServerResponse,waitMs:number){
 return new Promise<void>(resolve=>{
  const done=()=>{
   clearTimeout(timer);
   events.off(id,done);
   response.off('close',done);
   resolve();
  };
  const timer=setTimeout(done,waitMs);
  events.once(id,done);
  response.once('close',done);
 });
}

export function workspaceBridge(queue:WorkspaceQueue,{
 peer,token,outputAccess=false,now=Date.now,shortWaitMs=1800,interactiveVideoWaitMs=8000,studioRenderWaitMs=15000,studioTransferWaitMs=8000,
}:{peer:string;token:string;outputAccess?:boolean;now?:()=>number;shortWaitMs?:number;interactiveVideoWaitMs?:number;studioRenderWaitMs?:number;studioTransferWaitMs?:number}){
 const expected=digest('Bearer '+token);
 let lastWorkerPoll:number|undefined;
 let workerCapabilities:FunctionName[]=[];
 let claimableCapabilities:FunctionName[]=[];
 let workerInfo:JsonObject|null=null;
 const workerOnline=(name?:FunctionName)=>lastWorkerPoll!==undefined&&now()-lastWorkerPoll<=compatibleTimeout&&
  (name===undefined||workerCapabilities.includes(name));
 const events=new EventEmitter();

 const remote=http(async(request,response)=>{
  if(request.socket.remoteAddress!==peer)throw new HttpProblem(403,'peer_not_allowed','Peer is outside the workspace bridge.');
  if(!timingSafeEqual(digest(request.headers.authorization??''),expected)){
   response.setHeader('WWW-Authenticate','Bearer realm="windows-workspace"');
   throw new HttpProblem(401,'unauthorized','A valid worker token is required.');
  }
  if(request.method==='GET'&&request.url==='/v1/health'){
   return json(response,200,{ok:true,protocolVersion:1,serverTime:new Date(now()).toISOString()});
  }
  if(request.method==='POST'&&request.url==='/v1/jobs/claim'){
   const state=await claimOptions(request);
   lastWorkerPoll=now();
   workerCapabilities=state.supported;
   claimableCapabilities=state.claimable;
   workerInfo=state.workerInfo;
   const claimed=queue.claim(claimableCapabilities);
   if(claimed){
    if(claimed.function==='dev.exec'||claimed.function==='dev.gpu_run')events.emit('progress:'+claimed.jobId);
    return json(response,200,claimed);
   }
   response.writeHead(204,{'Cache-Control':'no-store'});
   response.end();
   return;
  }
  const heartbeat=/^\/v1\/jobs\/([^/]+)\/heartbeat$/.exec(request.url??'');
  if(request.method==='POST'&&heartbeat&&jobIdPattern.test(heartbeat[1])){
   const {leaseToken,progress}=expectFields(await readJson(request,8192),['leaseToken','progress']);
   if(typeof leaseToken!=='string'||!jobIdPattern.test(leaseToken))throw new FishError('WINDOWS_WORKSPACE_INVALID_ARGS');
   const lease=queue.heartbeat(heartbeat[1],leaseToken,progress);
   if(progress!==undefined)events.emit('progress:'+heartbeat[1]);
   lastWorkerPoll=now();
   return json(response,200,{ok:true,...lease});
  }
  const match=/^\/v1\/jobs\/([^/]+)\/completion$/.exec(request.url??'');
  if(request.method==='PUT'&&match&&jobIdPattern.test(match[1])){
   const {leaseToken,result}=expectFields(await readJson(request),['leaseToken','result']);
   if(typeof leaseToken!=='string'||!jobIdPattern.test(leaseToken)||result===undefined){
    throw new HttpProblem(400,'invalid_result','Send leaseToken and result.');
   }
   const receipt=queue.complete(match[1],leaseToken,result);
   if(outputAccess&&workerCapabilities.includes('dev.exec')){
    // A maintenance failure must not invalidate the original command receipt.
    try{queueOutputAccess(queue,receipt);}
    catch{console.warn('Could not queue Windows output access check',receipt.jobId);}
   }
   events.emit(match[1]);
   events.emit('progress:'+match[1]);
   return json(response,200,receipt);
  }
  throw new HttpProblem(404,'not_found','No route matches this request.');
 });

 const local=http(async(request,response)=>{
  if(request.method==='GET'&&request.url==='/v1/status'){
   return json(response,200,{ok:true,protocolVersion:1,workerOnline:workerOnline(),
    capabilities:qqFunctions.filter(name=>workerCapabilities.includes(name)),progress:queue.progress({excludeOwner:devOwner})});
  }
  const route=request.url??'';
  if(request.method==='POST'&&route==='/v1/image-read'){
   const {owner,requestId,args}=expectFields(await readJson(request),['owner','requestId','args']);
   if(typeof owner!=='string'||!ownerPattern.test(owner)||typeof requestId!=='string'||!/^[a-f0-9]{64}$/.test(requestId))
    throw new FishError('WINDOWS_WORKSPACE_NOT_ALLOWED');
   // This local route cannot choose a function, issue a write or retrieve another queue's receipt.
   const input=imageReadArgs(args),scope='gallery:'+owner;
   if(!workerOnline('dev.blob'))throw new FishError('WINDOWS_WORKSPACE_OFFLINE');
   const id=queue.submit(scope,requestId,'dev.blob',input);
   const read=()=>queue.devReceipt(scope,id,workerOnline);
   if(['queued','leased'].includes(read().status))await waitForReceipt(events,id,response,8000);
   if(!response.destroyed)json(response,200,read());
   return;
  }
  if(request.method!=='POST'||!['/v1/submit','/v1/status','/v1/video-submit','/v1/video-status','/v1/sing-submit','/v1/sing-status','/v1/studio-submit','/v1/studio-status'].includes(route)){
   throw new HttpProblem(404,'not_found','No local workspace route matches this request.');
  }
  const studio=route.startsWith('/v1/studio-'),video=route.startsWith('/v1/video-'),sing=route.startsWith('/v1/sing-'),submitting=route.endsWith('submit');
  const named=studio||video||sing;
  const keys=submitting?(named?['owner','requestId','function','args']:['owner','requestId','args','page']):['owner','jobId'];
  const input=expectFields(await readJson(request),keys),owner=input.owner;
  if(typeof owner!=='string'||!ownerPattern.test(owner))throw new FishError('WINDOWS_WORKSPACE_NOT_ALLOWED');
  const read=(id:string)=>studio?queue.studioReceipt(owner,id,videoStudioFunctions.every(name=>workerOnline(name))):
   sing?queue.singReceipt(owner,id,workerOnline()):video?queue.videoReceipt(owner,id,workerOnline()):queue.receipt(owner,id,workerOnline('workspace.fs'));
  if(!submitting){
   if(typeof input.jobId!=='string'||!jobIdPattern.test(input.jobId))throw new FishError('WINDOWS_WORKSPACE_INVALID_ARGS');
   return json(response,200,read(input.jobId));
  }
  if(typeof input.requestId!=='string'||!/^[a-f0-9]{64}$/.test(input.requestId))throw new FishError('WINDOWS_WORKSPACE_INVALID_ARGS');
  const name=studio?videoStudioFunctions.find(name=>name===input.function):sing?singFunctions.find(name=>name===input.function):video?videoFunctions.find(name=>name===input.function):'workspace.fs';
  if(!name)throw new FishError('WINDOWS_WORKSPACE_INVALID_ARGS');
  let id:string;
  if(named){
   id=queue.submit(owner,input.requestId,name,input.args);
  }else{
   const args=workspaceArgs(input.args);
   if(input.page!==undefined&&args.op!=='read_text')throw new FishError('WINDOWS_WORKSPACE_INVALID_ARGS');
   id=queue.submit(owner,input.requestId,'workspace.fs',args,args.op==='read_text'?workspacePage(input.page):undefined);
  }
  const receipt=read(id);
  const pending=named?['queued','leased'].includes(String(receipt.status)):'pending' in receipt&&receipt.pending===true;
  if(!pending||!workerOnline(name)||('deliveryStatus' in receipt&&receipt.deliveryStatus==='unknown'))return json(response,200,receipt);
  const wait=studio?(name==='video_edit.render'?studioRenderWaitMs:studioTransferWaitMs):
   waitsForInteractiveVideoReceipt(name)?interactiveVideoWaitMs:shortWaitMs;
  await waitForReceipt(events,id,response,wait);
  if(!response.destroyed)json(response,200,read(id));
 },Math.max(15_000,studioRenderWaitMs+1000,studioTransferWaitMs+1000));

 const dev=http(async(request,response)=>{
  const route=request.url;
  if(request.method==='GET'&&route==='/v1/status'){
   return json(response,200,{ok:true,protocolVersion:1,workerOnline:workerOnline(),capabilities:workerCapabilities,
    claimableCapabilities,workerInfo,progress:queue.progress({owner:devOwner}),activeJobs:queue.activeJobs(16,devOwner)});
  }
  if(request.method!=='POST')throw new HttpProblem(404,'not_found','No development workspace route matches this request.');
  const read=(id:string)=>queue.devReceipt(devOwner,id,workerOnline);
  if(route==='/v1/dev/status'){
   const {jobId,requestId,waitMs=0}=expectFields(await readJson(request),['jobId','requestId','waitMs']);
   const wait=boundedInteger(waitMs,0,10_000);
   const id=typeof jobId==='string'&&jobIdPattern.test(jobId)&&requestId===undefined?jobId.toLowerCase():
    jobId===undefined&&typeof requestId==='string'&&/^[a-f0-9]{64}$/.test(requestId)?queue.devJobId(devOwner,requestId):undefined;
   if(!id)throw new FishError('WINDOWS_WORKSPACE_INVALID_ARGS');
   const receipt=read(id);
   if(!wait||!['queued','leased'].includes(receipt.status))return json(response,200,receipt);
   // Progress wakes only status subscribers, never a synchronous submit waiting for completion.
   const execution=receipt.function==='dev.exec'||receipt.function==='dev.gpu_run';
   await waitForReceipt(events,execution?'progress:'+id:id,response,wait);
   if(!response.destroyed)json(response,200,read(id));
   return;
  }
  if(route==='/v1/dev/jobs'){
   const {limit=20}=expectFields(await readJson(request),['limit']);
   return json(response,200,{ok:true,jobs:queue.listJobs(devOwner,boundedInteger(limit,1,50))});
  }
  if(route==='/v1/dev/submit'){
   const {requestId,function:requested,args,waitMs=shortWaitMs}=expectFields(await readJson(request),['requestId','function','args','waitMs']);
   const wait=boundedInteger(waitMs,0,10_000);
   const name=requested==='workspace.fs'?requested:devFunctions.find(name=>name===requested);
   if(!name||typeof requestId!=='string'||!/^[a-f0-9]{64}$/.test(requestId))throw new FishError('WINDOWS_WORKSPACE_INVALID_ARGS');
   if(name==='workspace.fs'){
    const parsed=workspaceArgs(args);
    if(parsed.op==='write_text'||parsed.op==='mkdir'||parsed.op==='delete'||parsed.op==='move')devWritablePath(parsed.path);
    if(parsed.op==='move')devWritablePath(parsed.destination);
   }
   const id=queue.submit(devOwner,requestId,name,args);
   if(name==='dev.cancel'&&object(args)&&typeof args.targetJobId==='string'){
    events.emit(args.targetJobId);
    events.emit('progress:'+args.targetJobId);
   }
   const receipt=read(id);
   if(!wait||receipt.status==='succeeded'||receipt.status==='unknown')return json(response,200,receipt);
   await waitForReceipt(events,id,response,wait);
   if(!response.destroyed)json(response,200,read(id));
   return;
  }
  throw new HttpProblem(404,'not_found','No development workspace route matches this request.');
 },15_000);
 return {remote,local,dev};
}

function tailnetIPv4(ip:string){
 const [first,second]=ip.split('.').map(Number);
 return net.isIPv4(ip)&&first===100&&second>=64&&second<=127;
}

export function workspaceSocketFds(count:number,names?:string){
 if(count===1&&names!=='dev')return {qq:3};
 const descriptors=names?.split(':')??[];
 if(count===2&&descriptors.length===2&&descriptors.includes('qq')&&descriptors.includes('dev')){
  return {qq:3+descriptors.indexOf('qq'),dev:3+descriptors.indexOf('dev')};
 }
 throw new Error('Windows workspace requires the qq socket and, when installed, the named dev socket');
}

async function main(){
 const host=process.env.FISH_WINDOWS_WORKSPACE_BIND??'',peer=process.env.FISH_WINDOWS_WORKSPACE_PEER??'';
 const port=Number(process.env.FISH_WINDOWS_WORKSPACE_PORT??17865);
 const credentials=process.env.CREDENTIALS_DIRECTORY,state=process.env.STATE_DIRECTORY;
 if(!tailnetIPv4(host)||!tailnetIPv4(peer)||host===peer||!Number.isInteger(port)||port<1024||port>65535||
    !credentials||!state||Number(process.env.LISTEN_PID)!==process.pid){
  throw new Error('Windows workspace requires a private state directory, credential, local socket activation and explicit Tailnet endpoints');
 }
 const fds=workspaceSocketFds(Number(process.env.LISTEN_FDS),process.env.LISTEN_FDNAMES);
 const token=fs.readFileSync(path.join(credentials,'worker-token'),'utf8').trim();
 if(!/^[a-f0-9]{64}$/.test(token))throw new Error('Invalid Windows workspace worker token');
 const queue=new WorkspaceQueue(path.join(state,'jobs.sqlite'));
 const {local,remote,dev}=workspaceBridge(queue,{peer,token,outputAccess:fds.dev!==undefined});
 const servers=fds.dev===undefined?[local,remote]:[local,remote,dev];
 const stop=async()=>{
  await Promise.all(servers.map(server=>new Promise<void>(resolve=>{
   server.close(()=>resolve());
   server.closeAllConnections();
  })));
  queue.close();
 };
 try{
  const ready=servers.map(server=>once(server,'listening'));
  local.listen({fd:fds.qq});
  if(fds.dev!==undefined)dev.listen({fd:fds.dev});
  remote.listen(port,host);
  await Promise.all(ready);
 }catch(error){
  await stop();
  throw error;
 }
 console.log('Windows workspace bridge listening on '+host+':'+port);
 const terminate=()=>{void stop().catch(()=>{process.exitCode=1;});};
 process.once('SIGTERM',terminate);
 process.once('SIGINT',terminate);
}

if(process.argv[1]&&fileURLToPath(import.meta.url)===path.resolve(process.argv[1])){
 void main().catch(error=>{
  console.error('Windows workspace bridge failed:',error instanceof Error?error.message:'unknown');
  process.exitCode=1;
 });
}
