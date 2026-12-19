import fs from 'node:fs';
import {request} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {randomBytes} from 'node:crypto';
import sharp from 'sharp';
import {BUNDLED_CHARACTER_REFERENCE} from '../character.js';
import {verifyPng} from '../image/provider.js';
import {resolveCharacterReference} from '../image/character-reference.js';
import {FishError} from '../types.js';
import {WorkspaceBlobReader} from '../windows-workspace/client.js';
export {studioPath} from '../windows-workspace/dev-protocol.js';
import {jobIdPattern,type JsonObject} from '../windows-workspace/validation.js';
import {hash} from './workspace.js';

export const fingerprint=(...values:unknown[])=>hash(Buffer.from(JSON.stringify(values)));
export const pending=(status:string)=>status==='queued'||status==='leased';
export const invalid=()=>new FishError('WINDOWS_WORKSPACE_INVALID_RESULT');

export type Receipt={jobId:string;status:string;function:string;createdAt:string;finishedAt?:string;
 progress?:JsonObject;result?:JsonObject;workerOnline:boolean};
const key=()=>randomBytes(32).toString('hex');

// Only the bridge holds this socket. The model can neither pick a URL nor read a local file.
export class AstraWorkspace{
 constructor(private socketPath:string,private root:string){}

 private async rpc(route:string,signal:AbortSignal,body?:JsonObject){
  const response=await new Promise<import('node:http').IncomingMessage>((resolve,reject)=>{
   const req=request({socketPath:this.socketPath,path:route,method:body?'POST':'GET',
    signal:AbortSignal.any([signal,AbortSignal.timeout(14_000)]),headers:{'content-type':'application/json'}},resolve);
   req.once('error',reject);
   req.end(body?JSON.stringify(body):undefined);
  });
  const chunks:Buffer[]=[];
  let total=0;
  for await(const chunk of response){
   total+=chunk.length;
   if(total>2*1024*1024+8192)throw invalid();
   chunks.push(chunk);
  }
  const out=JSON.parse(Buffer.concat(chunks).toString());
  if(response.statusCode===404&&out?.code==='WINDOWS_WORKSPACE_JOB_NOT_FOUND')throw new FishError(out.code);
  if(response.statusCode!==200||out?.ok!==true)throw new FishError('WINDOWS_WORKSPACE_UNAVAILABLE');
  return out;
 }

 // Only repeat reads on transient transport failures. Auth, validation and
 // mismatched receipts are terminal. Cancellation interrupts both I/O and backoff.
 private async query(route:string,signal:AbortSignal,body?:JsonObject){
  for(const pause of [0,180,650]){
   if(pause)await delay(pause,undefined,{signal});
   try{return await this.rpc(route,signal,body);}
   catch(error){
    signal.throwIfAborted();
    if(error instanceof FishError&&error.code!=='WINDOWS_WORKSPACE_UNAVAILABLE')throw error;
   }
  }
  throw new FishError('WINDOWS_WORKSPACE_UNAVAILABLE');
 }

 async online(signal:AbortSignal){
  const status=await this.query('/v1/status',signal);
  if(status.workerOnline!==true)throw new FishError('WINDOWS_WORKSPACE_OFFLINE');
 }

 private receipt(job:Receipt,id?:string,name?:string){
  if(!jobIdPattern.test(job.jobId)||id&&job.jobId!==id||name&&job.function!==name||
     !['queued','leased','unknown','succeeded'].includes(job.status)||!Number.isFinite(Date.parse(job.createdAt)))throw invalid();
  return job;
 }

 async status(job:{id?:string;requestId:string;name:string},signal:AbortSignal,waitMs=0){
  const selector=job.id?{jobId:job.id}:{requestId:job.requestId};
  return this.receipt(await this.query('/v1/dev/status',signal,{...selector,waitMs}),job.id,job.name);
 }

 async submit(name:string,args:JsonObject,signal:AbortSignal,requestId=key(),waitMs=9000){
  const body={requestId,function:name,args,waitMs};
  // A lost HTTP response does not mean that the queue rejected a job. Resolve
  // the original key first. Only a definite miss permits a same-key retry.
  for(let attempt=0;;attempt++){
   try{return this.receipt(await this.rpc('/v1/dev/submit',signal,body),undefined,name);}
   catch(error){
    signal.throwIfAborted();
    if(error instanceof FishError&&error.code!=='WINDOWS_WORKSPACE_UNAVAILABLE')throw error;
    try{return await this.status({requestId,name},signal);}
    catch(lookup){
     if(attempt||!(lookup instanceof FishError)||lookup.code!=='WINDOWS_WORKSPACE_JOB_NOT_FOUND')throw lookup;
    }
   }
  }
 }

 async perform(name:string,args:JsonObject,signal:AbortSignal,requestId=key()){
  const until=AbortSignal.any([signal,AbortSignal.timeout(60_000)]);
  let job=await this.submit(name,args,until,requestId);
  while(pending(job.status))job=await this.status({id:job.jobId,requestId,name},until,9000);
  if(job.status!=='succeeded'||!job.result)throw new FishError('WINDOWS_WORKSPACE_RECEIPT_UNKNOWN');
  return job;
 }

 private readonly reader=new WorkspaceBlobReader(async(args,signal)=>(await this.perform('dev.blob',args,signal)).result);
 stat=this.reader.stat.bind(this.reader);
 download=this.reader.download.bind(this.reader);

 reference(){
  let file;
  try{file=resolveCharacterReference(this.root);}
  catch(error){
   // fishops cannot traverse deepseekfish's private runtime/character on the VPS.
   if((error as NodeJS.ErrnoException).code!=='EACCES')throw error;
   file=verifyPng(this.root,BUNDLED_CHARACTER_REFERENCE,10*1024*1024);
  }
  const bytes=fs.readFileSync(file),sha256=hash(bytes);
  return {bytes,info:{path:'whalechan-reference-'+sha256.slice(0,16)+'.png',totalBytes:bytes.length,sha256}};
 }

 async syncReference(signal:AbortSignal){
  const {info,bytes}=this.reference();
  const {path,totalBytes,sha256}=info;
  try{
   if((await this.stat(path,signal)).sha256!==sha256)throw new FishError('WINDOWS_REFERENCE_CONFLICT');
   return {bytes,info,reused:true};
  }catch(error){
   if(!(error instanceof FishError&&error.code==='WINDOWS_FILE_MISSING'))throw error;
  }
  const {uploadId,chunkSize:advertised}=await this.reader.blob({op:'write_start',path,totalBytes,expectedSha256:sha256,mode:'create'},signal);
  if(typeof uploadId!=='string'||!jobIdPattern.test(uploadId))throw invalid();
  try{
   // v15 accepts larger reads but advertises a smaller per-upload write limit.
   const uploadSize=typeof advertised==='number'&&Number.isSafeInteger(advertised)&&advertised>=4096?
    Math.min(advertised,128*1024):128*1024;
   for(let byteOffset=0;byteOffset<totalBytes;byteOffset+=uploadSize){
    const dataBase64=bytes.subarray(byteOffset,byteOffset+uploadSize).toString('base64');
    await this.reader.blob({op:'write_chunk',uploadId,byteOffset,dataBase64},signal);
   }
   await this.reader.blob({op:'write_commit',uploadId},signal);
  }catch(error){
   await this.reader.blob({op:'write_abort',uploadId},AbortSignal.timeout(5000)).catch(()=>{});
   throw error;
  }
  if((await this.stat(path,signal)).sha256!==sha256)throw invalid();
  return {bytes,info,reused:false};
 }
}

// Send only decoded, single-frame raster pixels. No URLs, metadata or raw worker payloads.
export async function preview(bytes:Buffer){
 const decoder=sharp(bytes,{limitInputPixels:32_000_000,failOn:'error'});
 const meta=await decoder.metadata();
 if(!['png','jpeg','webp'].includes(meta.format)||(meta.pages??1)!==1)throw invalid();
 const image=await decoder.rotate().resize({width:1920,height:1920,fit:'inside',withoutEnlargement:true})
  .flatten({background:'#eceef1'}).jpeg({quality:90}).toBuffer();
 return {width:meta.width,height:meta.height,imageUrl:'data:image/jpeg;base64,'+image.toString('base64')};
}
