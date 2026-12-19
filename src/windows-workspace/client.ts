import {randomBytes,createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {studioPath,workspaceImagePath} from './dev-protocol.js';
import {request} from 'node:http';
import {FishError} from '../types.js';
import {waitsForInteractiveVideoReceipt,type VideoFunction} from './video-protocol.js';
import type {SingFunction} from './sing-protocol.js';
import type {VideoStudioFunction} from './video-studio-protocol.js';
import {object,type JsonObject,type WorkspaceSubmission} from './protocol.js';

type Info={path:string;sha256:string;totalBytes:number};
const chunkSize=256*1024;
const invalid=()=>new FishError('WINDOWS_WORKSPACE_INVALID_RESULT');

// Both transports verify chunk boundaries and the digest of the assembled original.
export class WorkspaceBlobReader{
 constructor(private fetch:(args:JsonObject,signal:AbortSignal)=>Promise<JsonObject|undefined>){}
 async blob(args:JsonObject,signal:AbortSignal){
  const result=await this.fetch(args,signal);
  if(result?.ok!==true){
   const code=(result?.error as JsonObject)?.code;
   if(typeof code==='string'&&/(?:^|[_-])(?:not[_-]found|missing|no[_-]such[_-]file)$/i.test(code))
    throw new FishError('WINDOWS_FILE_MISSING');
   throw new FishError('WINDOWS_BLOB_FAILED');
  }
  return result;
 }

 async stat(path:string,signal:AbortSignal):Promise<Info>{
  const value=await this.blob({op:'stat',path:studioPath(path)},signal);
  if(value.exists===false)throw new FishError('WINDOWS_FILE_MISSING');
  const totalBytes=value.totalBytes??value.bytes??value.size,sha256=value.sha256;
  if(typeof totalBytes!=='number'||!Number.isSafeInteger(totalBytes)||totalBytes<=0||
     typeof sha256!=='string'||!/^[a-f0-9]{64}$/i.test(sha256))throw invalid();
  return {path,sha256:sha256.toLowerCase(),totalBytes};
 }

 async download(info:Info,signal:AbortSignal){
  const {totalBytes,sha256,path}=info;
  if(totalBytes>16*1024*1024)throw new FishError('WINDOWS_PREVIEW_TOO_LARGE');
  const bytes=Buffer.alloc(totalBytes);
  // Limit in-flight chunks. Worker hashes and the final digest must agree.
  for(let start=0;start<totalBytes;start+=3*chunkSize){
   await Promise.all([start,start+chunkSize,start+2*chunkSize].filter(i=>i<totalBytes).map(async byteOffset=>{
    const maxBytes=Math.min(chunkSize,totalBytes-byteOffset);
    const result=await this.blob({op:'read_chunk',path,expectedSha256:sha256,byteOffset,maxBytes},signal);
    if(typeof result.dataBase64!=='string'||result.dataBase64.length>4*Math.ceil(maxBytes/3))throw invalid();
    const part=Buffer.from(result.dataBase64,'base64');
    if(part.length!==maxBytes||part.toString('base64')!==result.dataBase64||
       result.byteOffset!==undefined&&result.byteOffset!==byteOffset||
       result.nextByteOffset!=null&&result.nextByteOffset!==byteOffset+maxBytes)throw invalid();
    part.copy(bytes,byteOffset);
   }));
  }
  if(createHash('sha256').update(bytes).digest('hex')!==sha256)throw invalid();
  return bytes;
 }
}

export interface WorkspaceClient{
 submit(owner:string,requestKey:string,value:WorkspaceSubmission,signal:AbortSignal):Promise<JsonObject>;
 status(owner:string,jobId:string,signal:AbortSignal):Promise<JsonObject>;
}

export const defaultWindowsSocket='/run/deepseekfish-windows-workspace.sock';
export interface WindowsVideoClient{
 bridgeStatus(signal:AbortSignal):Promise<JsonObject>;
 videoSubmit(owner:string,requestKey:string,name:VideoFunction,args:JsonObject,signal:AbortSignal):Promise<JsonObject>;
 videoStatus(owner:string,jobId:string,signal:AbortSignal):Promise<JsonObject>;
}
export interface WindowsSingClient{
 singSubmit(owner:string,requestKey:string,name:SingFunction,args:JsonObject,signal:AbortSignal):Promise<JsonObject>;
 singStatus(owner:string,jobId:string,signal:AbortSignal):Promise<JsonObject>;
}
export interface WindowsStudioClient{
 studioSubmit(owner:string,requestKey:string,name:VideoStudioFunction,args:JsonObject,signal:AbortSignal):Promise<JsonObject>;
 studioStatus(owner:string,jobId:string,signal:AbortSignal):Promise<JsonObject>;
}
export class WindowsWorkspaceClient implements WorkspaceClient,WindowsVideoClient,WindowsSingClient,WindowsStudioClient{
 constructor(private readonly socketPath:string){}
 private call(route:string,input:JsonObject|undefined,signal:AbortSignal,limit=128*1024,timeoutMs=3000):Promise<JsonObject>{
  signal.throwIfAborted();
  return new Promise((resolve,reject)=>{
   const data=input===undefined?'':JSON.stringify(input);
   const unavailable=()=>reject(new FishError('WINDOWS_WORKSPACE_BRIDGE_UNAVAILABLE'));
   const req=request({socketPath:this.socketPath,path:route,method:input===undefined?'GET':'POST',
    signal:AbortSignal.any([signal,AbortSignal.timeout(timeoutMs)]),
    headers:{'content-type':'application/json','content-length':Buffer.byteLength(data)}},response=>{
    const chunks:Buffer[]=[];
    let size=0;
    response.on('data',(part:Buffer)=>{
     size+=part.length;
     if(size>limit){
      response.destroy();
      unavailable();
     }else chunks.push(part);
    });
    response.on('error',unavailable);
    response.on('end',()=>{
     try{
      const value:unknown=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if(!object(value))return unavailable();
      if(response.statusCode!==200){
       const code=value.code;
       return reject(new FishError(typeof code==='string'&&/^WINDOWS_WORKSPACE_[A-Z_]+$/.test(code)?code:'WINDOWS_WORKSPACE_BRIDGE_FAILED'));
      }
      resolve(value);
     }catch{unavailable();}
    });
   });
   req.on('error',unavailable);
   req.end(data);
  });
 }
 async readImage(owner:string,path:string,signal:AbortSignal,expectedSha256?:string,cached?:(sha256:string)=>Buffer|undefined){
  const until=AbortSignal.any([signal,AbortSignal.timeout(90_000)]);
  const reader=new WorkspaceBlobReader(async(args,signal)=>{
   // A lost receipt repeats the read with its original queue key, never a new job.
   const requestId=randomBytes(32).toString('hex');
   for(let failures=0;;){
    signal.throwIfAborted();
    try{
     const job=await this.call('/v1/image-read',{owner,requestId,args},signal,400*1024,12_000);
     if(job.status==='succeeded'&&object(job.result))return job.result;
     if(!job.workerOnline)throw new FishError('WINDOWS_WORKSPACE_OFFLINE');
     if(job.status!=='queued'&&job.status!=='leased')throw invalid();
    }catch(error){
     signal.throwIfAborted();
     if(!(error instanceof FishError)||error.code!=='WINDOWS_WORKSPACE_BRIDGE_UNAVAILABLE'||++failures>2)throw error;
    }
    await delay(200,undefined,{signal});
   }
  });
  const info=await reader.stat(workspaceImagePath(path),until);
  if(expectedSha256!==undefined&&expectedSha256!==info.sha256)throw new FishError('WINDOWS_WORKSPACE_IMAGE_CHANGED');
  if(info.totalBytes>16*1024*1024)throw new FishError('WINDOWS_PREVIEW_TOO_LARGE');
  const bytes=cached?.(info.sha256);
  if(!bytes)return reader.download(info,until);
  if(bytes.length!==info.totalBytes||createHash('sha256').update(bytes).digest('hex')!==info.sha256)throw invalid();
  return bytes;
 }
 submit(owner:string,requestKey:string,value:WorkspaceSubmission,signal:AbortSignal){
  const requestId=createHash('sha256').update(requestKey).digest('hex');
  return this.call('/v1/submit',{owner,requestId,...value},signal);
 }
 status(owner:string,jobId:string,signal:AbortSignal){
  return this.call('/v1/status',{owner,jobId},signal);
 }
 bridgeStatus(signal:AbortSignal){
  return this.call('/v1/status',undefined,signal);
 }
 videoSubmit(owner:string,requestKey:string,name:VideoFunction,args:JsonObject,signal:AbortSignal){
  const requestId=createHash('sha256').update(requestKey).digest('hex');
  const limit=name==='video.pack_chunk'?256*1024:128*1024;
  const timeoutMs=waitsForInteractiveVideoReceipt(name)?12_000:3000;
  return this.call('/v1/video-submit',{owner,requestId,function:name,args},signal,limit,timeoutMs);
 }
 videoStatus(owner:string,jobId:string,signal:AbortSignal){
  return this.call('/v1/video-status',{owner,jobId},signal,256*1024);
 }
 singSubmit(owner:string,requestKey:string,name:SingFunction,args:JsonObject,signal:AbortSignal){
  const requestId=createHash('sha256').update(requestKey).digest('hex');
  return this.call('/v1/sing-submit',{owner,requestId,function:name,args},signal,name==='sing.audio_chunk'?256*1024:128*1024);
 }
 singStatus(owner:string,jobId:string,signal:AbortSignal){
  return this.call('/v1/sing-status',{owner,jobId},signal,256*1024);
 }
 studioSubmit(owner:string,requestKey:string,name:VideoStudioFunction,args:JsonObject,signal:AbortSignal){
  const requestId=createHash('sha256').update(requestKey).digest('hex');
  return this.call('/v1/studio-submit',{owner,requestId,function:name,args},signal,256*1024,20_000);
 }
 studioStatus(owner:string,jobId:string,signal:AbortSignal){
  return this.call('/v1/studio-status',{owner,jobId},signal,256*1024,20_000);
 }

}
