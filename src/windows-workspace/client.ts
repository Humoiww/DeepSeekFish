import {createHash} from 'node:crypto';
import {request} from 'node:http';
import {FishError} from '../types.js';
import {waitsForInteractiveVideoReceipt,type VideoFunction} from './video-protocol.js';
import type {SingFunction} from './sing-protocol.js';
import {object,type JsonObject,type WorkspaceSubmission} from './protocol.js';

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
export class WindowsWorkspaceClient implements WorkspaceClient,WindowsVideoClient,WindowsSingClient{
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

}
