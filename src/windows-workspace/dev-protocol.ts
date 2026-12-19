import {FishError} from '../types.js';
import {expectFields,jobIdPattern,object,workspacePath,type FunctionPolicy,type JsonObject} from './validation.js';

export const devOwner='dev:fishops';
export const devFunctions=['dev.blob','dev.env','dev.exec','dev.gpu_run','dev.logs','dev.cancel','worker.manage'] as const;
type DevFunction=(typeof devFunctions)[number];
const programs=['python-video','python','node','git','pwsh'] as const;
const sha256Pattern=/^[a-f0-9]{64}$/i;
const versionPattern=/^[A-Za-z0-9._-]{1,48}$/;
const envKeyPattern=/^(?:PYTHON[A-Z0-9_]*|CUDA_VISIBLE_DEVICES|HF_[A-Z0-9_]+|TORCH_[A-Z0-9_]+|NODE_ENV|APP_[A-Z0-9_]+|DEEPSEEKFISH_DEV_[A-Z0-9_]+)$/;
const blobChunkLimit=256*1024;
const bad=()=>new FishError('WINDOWS_WORKSPACE_INVALID_ARGS');

export function boundedInteger(value:unknown,min:number,max=Number.MAX_SAFE_INTEGER):number{
 if(typeof value!=='number'||!Number.isSafeInteger(value)||value<min||value>max)throw bad();
 return value;
}

function text(value:unknown,max:number):value is string{
 return typeof value==='string'&&value.length<=max&&!value.includes('\0');
}

function id(value:unknown):string{
 if(typeof value!=='string'||!jobIdPattern.test(value))throw bad();
 return value.toLowerCase();
}

export function devWritablePath(value:unknown,allowRoot=false){
 const name=workspacePath(value,allowRoot);
 const root=name.split('/')[0].toLowerCase();
 if(root==='.video-cache'||root==='.dev-jobs')throw new FishError('WINDOWS_WORKSPACE_INVALID_PATH');
 return name;
}

export function studioPath(input:unknown,root=false){
 const name=devWritablePath(input,root);
 if(name!=='.'&&name.split('/').some(part=>part.startsWith('.')||/^(?:credentials?|secrets?|id_rsa|id_ed25519)(?:\.|$)|\.(?:pem|key|pfx|p12)$/i.test(part)))
  throw new FishError('WINDOWS_WORKSPACE_INVALID_PATH');
 return name;
}

export function workspaceImagePath(value:unknown){
 const path=studioPath(value);
 if(!/\.(?:png|jpe?g|webp)$/i.test(path))throw new FishError('WINDOWS_WORKSPACE_INVALID_PATH');
 return path;
}

export function imageReadArgs(input:unknown){
 if(!object(input)||input.op!=='stat'&&input.op!=='read_chunk')throw bad();
 workspaceImagePath(input.path);
 const args=blobArgs(input);
 if(args.op==='read_chunk'&&(!args.expectedSha256||Number(args.byteOffset)+Number(args.maxBytes)>16*1024*1024))throw bad();
 return args;
}

function checksum(value:unknown):string{
 if(typeof value!=='string'||!sha256Pattern.test(value))throw bad();
 return value.toLowerCase();
}

function blobArgs(input:unknown):JsonObject{
 if(!object(input))throw bad();
 switch(input.op){
  case 'stat': {
   const {op,path}=expectFields(input,['op','path']);
   return {op,path:workspacePath(path,false)};
  }
  case 'read_chunk': {
   const {op,path,byteOffset,maxBytes=128*1024,expectedSha256}=expectFields(input,['op','path','byteOffset','maxBytes','expectedSha256']);
   return {op,path:workspacePath(path,false),byteOffset:boundedInteger(byteOffset,0),maxBytes:boundedInteger(maxBytes,1,blobChunkLimit),
    expectedSha256:expectedSha256===undefined?undefined:checksum(expectedSha256)};
  }
  case 'write_start': {
   const {op,path,totalBytes,expectedSha256,mode}=expectFields(input,['op','path','totalBytes','expectedSha256','mode']);
   if(mode!=='create'&&mode!=='overwrite')throw bad();
   return {op,path:devWritablePath(path),totalBytes:boundedInteger(totalBytes,0,64*1024*1024),expectedSha256:checksum(expectedSha256),mode};
  }
  case 'write_chunk': {
   const {op,uploadId,byteOffset,dataBase64}=expectFields(input,['op','uploadId','byteOffset','dataBase64']);
   if(typeof dataBase64!=='string'||!dataBase64||dataBase64.length>4*Math.ceil(blobChunkLimit/3))throw bad();
   const bytes=Buffer.from(dataBase64,'base64');
   if(!bytes.length||bytes.length>blobChunkLimit||bytes.toString('base64')!==dataBase64)throw bad();
   return {op,uploadId:id(uploadId),byteOffset:boundedInteger(byteOffset,0),dataBase64};
  }
  case 'write_commit':
  case 'write_abort': {
   const {op,uploadId}=expectFields(input,['op','uploadId']);
   return {op,uploadId:id(uploadId)};
  }
  default: throw bad();
 }
}

function executionArgs(input:unknown,gpu:boolean):JsonObject{
 const {program,args,cwd='.',env,timeoutSec=gpu?600:180}=expectFields(input,['program','args','cwd','env','timeoutSec']);
 if(!programs.some(name=>name===program)||!Array.isArray(args)||args.length>64||args.some(value=>!text(value,4096)))throw bad();
 if(env!==undefined&&(!object(env)||Object.keys(env).length>16||
   Object.entries(env).some(([key,value])=>!envKeyPattern.test(key)||!text(value,1024))))throw bad();
 const orderedEnv=env&&Object.fromEntries(Object.entries(env).sort(([a],[b])=>a.localeCompare(b)));
 return {program,args,cwd:devWritablePath(cwd,true),env:orderedEnv,timeoutSec:boundedInteger(timeoutSec,5,gpu?3600:900)};
}

function logsArgs(input:unknown):JsonObject{
 const {targetJobId,byteOffset,maxBytes=32*1024}=expectFields(input,['targetJobId','byteOffset','maxBytes']);
 return {targetJobId:id(targetJobId),byteOffset:boundedInteger(byteOffset,0),maxBytes:boundedInteger(maxBytes,1,64*1024)};
}

function cancelArgs(input:unknown):JsonObject{
 const {targetJobId,reason}=expectFields(input,['targetJobId','reason']);
 if(reason!==undefined&&!text(reason,200))throw bad();
 return {targetJobId:id(targetJobId),reason};
}

function workerArgs(input:unknown):JsonObject{
 if(!object(input))throw bad();
 if(input.op==='status'||input.op==='rollback')return expectFields(input,['op']);
 if(input.op!=='stage_update'&&input.op!=='apply_update')throw bad();
 const staging=input.op==='stage_update';
 const {op,sourceDir,version}=expectFields(input,staging?['op','sourceDir','version']:['op','version']);
 if(typeof version!=='string'||!versionPattern.test(version))throw bad();
 return staging?{op,sourceDir:devWritablePath(sourceDir),version}:{op,version};
}

function result(_args:JsonObject,input:unknown):JsonObject{
 if(!object(input)||typeof input.ok!=='boolean'||!input.ok&&(!object(input.error)||
   !text(input.error.code,128)||!input.error.code.length||!text(input.error.message,4096)||!input.error.message.length)){
  throw new FishError('WINDOWS_WORKSPACE_INVALID_RESULT');
 }
 return input;
}

export const devPolicies:Record<DevFunction,FunctionPolicy>={
 'dev.blob':{args:blobArgs,retryable:({op})=>op==='stat'||op==='read_chunk',result},
 'dev.env':{args:input=>expectFields(input,[]),retryable:()=>true,result},
 'dev.exec':{args:input=>executionArgs(input,false),retryable:()=>false,result},
 'dev.gpu_run':{args:input=>executionArgs(input,true),retryable:()=>false,result},
 'dev.logs':{args:logsArgs,retryable:()=>true,result},
 'dev.cancel':{args:cancelArgs,retryable:()=>false,result},
 'worker.manage':{args:workerArgs,retryable:()=>false,result},
};
