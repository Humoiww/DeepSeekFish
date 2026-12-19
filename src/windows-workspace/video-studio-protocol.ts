import {FishError} from '../types.js';
import {expectFields,object,type FunctionPolicy} from './validation.js';

// Worker v15-video-studio bundles these capabilities into dev-runtime.cjs.
export const videoStudioFunctions=['video_edit.stage_asset','video_edit.render','video_edit.file_chunk'] as const;
export type VideoStudioFunction=(typeof videoStudioFunctions)[number];
export const studioChunkLimit=65536;
export const studioImageLimit=10*1024*1024;
export const studioFiles=['storyboard.png','preview.mp4','compare.mp4','receipt.json'] as const;
export const studioModes=['single','compare_sequential','compare_split'] as const;
export const studioNamePattern=/^[\p{Unified_Ideograph}\u3007a-zA-Z0-9_-]+$/u;
export const studioAssetPattern=/^\d{4}-\d{2}-\d{2}-[\p{Unified_Ideograph}\u3007a-zA-Z0-9_-]{1,36}\.(?:png|jpg|webp|gif)$/u;
const device=/^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])$/i;
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sha=/^[a-f0-9]{64}$/;
const badArgs=()=>new FishError('WINDOWS_WORKSPACE_INVALID_ARGS');
const badResult=()=>new FishError('WINDOWS_WORKSPACE_INVALID_RESULT');
const integer=(value:unknown,min:number,max:number):value is number=>
 typeof value==='number'&&Number.isSafeInteger(value)&&value>=min&&value<=max;
const text=(value:unknown,max:number):value is string=>typeof value==='string'&&[...value].length<=max&&!/\p{C}/u.test(value);
const hash=(value:unknown):value is string=>typeof value==='string'&&sha.test(value);
const dateOnly=(value:unknown):value is string=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&
 Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;
export const studioProject=(value:unknown):value is string=>text(value,64)&&studioNamePattern.test(value)&&!device.test(value);
const upload=(value:unknown):value is string=>typeof value==='string'&&uuid.test(value);
const fileName=(value:unknown):value is string=>typeof value==='string'&&studioAssetPattern.test(value);
const labels=(source:unknown,note:unknown,tags:unknown):tags is string[]=>text(source,180)&&text(note,180)&&Array.isArray(tags)&&tags.length<=12&&tags.every(tag=>text(tag,24));

function chunk(value:unknown,empty=false){
 if(typeof value!=='string'||value.length>4*Math.ceil(studioChunkLimit/3)||!empty&&!value) return;
 const data=Buffer.from(value,'base64');
 if(data.length<=studioChunkLimit&&data.toString('base64')===value)return data;
}

export function studioStageArgs(raw:unknown){
 if(!object(raw))throw badArgs();
 switch(raw.op){
  case 'list':{
   const {offset=0,limit=100}=expectFields(raw,['op','offset','limit']);
   if(!integer(offset,0,2000)||!integer(limit,1,100))throw badArgs();
   return {op:raw.op,offset,limit} as const;
  }
  case 'start':{
   const {topic,date,totalBytes,sha256,source='',tags=[],note=''}=expectFields(raw,['op','topic','date','totalBytes','sha256','source','tags','note']);
   if(!text(topic,64)||!topic.trim()||date!==undefined&&!dateOnly(date)||!integer(totalBytes,1,studioImageLimit)||!hash(sha256)||!labels(source,note,tags))throw badArgs();
   return {op:raw.op,topic,date,totalBytes,sha256,source,tags,note} as const;
  }
  case 'chunk':{
   const {uploadId,offset,dataBase64}=expectFields(raw,['op','uploadId','offset','dataBase64']);
   if(!upload(uploadId)||!integer(offset,0,studioImageLimit)||typeof dataBase64!=='string'||!chunk(dataBase64))throw badArgs();
   return {op:raw.op,uploadId,offset,dataBase64} as const;
  }
  case 'finish':{
   const {uploadId}=expectFields(raw,['op','uploadId']);
   if(!upload(uploadId))throw badArgs();
   return {op:raw.op,uploadId} as const;
  }
  case 'delete':{
   const {fileName:target}=expectFields(raw,['op','fileName']);
   if(!fileName(target))throw badArgs();
   return {op:raw.op,fileName:target} as const;
  }
  default:throw badArgs();
 }
}

export function studioRenderArgs(input:unknown){
 const {project}=expectFields(input,['project']);
 if(!studioProject(project))throw badArgs();
 return {project};
}

type StudioFile=(typeof studioFiles)[number];
const outputFile=(name:unknown):name is StudioFile=>studioFiles.some(file=>file===name);
export const studioOutputPath=(project:string,file:StudioFile)=>'video-studio/projects/'+project+'/out/'+file;
export function studioFileArgs(input:unknown){
 const {project,file,offset=0,maxBytes=studioChunkLimit,sha256}=expectFields(input,['project','file','offset','maxBytes','sha256']);
 if(!studioProject(project)||!outputFile(file)||!integer(offset,0,Number.MAX_SAFE_INTEGER)||!integer(maxBytes,1,studioChunkLimit)||
  sha256!==undefined&&!hash(sha256))throw badArgs();
 return {project,file,offset,maxBytes,sha256};
}

function checked(input:unknown){
 if(!object(input)||typeof input.ok!=='boolean')throw badResult();
 if(input.ok)return {ok:true as const,value:input};
 if(!object(input.error)||typeof input.error.code!=='string'||!/^[a-z][a-z0-9_]{0,127}$/i.test(input.error.code)||
  typeof input.error.message!=='string'||input.error.message.length>2048)throw badResult();
 return {ok:false as const,error:{code:input.error.code,message:input.error.message}};
}

function asset(input:unknown){
 if(!object(input))throw badResult();
 const {fileName:name,width,height,source,tags,note,createdAt}=input;
 if(!fileName(name)||!integer(width,1,32_000_000)||!integer(height,1,32_000_000)||!labels(source,note,tags)||
  typeof createdAt!=='string'||!/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(createdAt))throw badResult();
 return {fileName:name,width,height,source:String(source),tags,note:String(note),createdAt};
}

export function studioStageResult(args:ReturnType<typeof studioStageArgs>,input:unknown){
 const result=checked(input);if(!result.ok)return result;
 const r=result.value;
 if(r.op!==args.op)throw badResult();
 const ok=true as const;
 switch(args.op){
  case 'list':{
   if(!Array.isArray(r.assets)||!integer(r.total,0,2000)||r.assets.length!==Math.max(0,Math.min(args.limit,r.total-args.offset)))throw badResult();
   const end=args.offset+r.assets.length;
   if(r.nextOffset!==(end<r.total?end:null))throw badResult();
   return {ok,op:args.op,assets:r.assets.map(asset),total:r.total,nextOffset:r.nextOffset as number|null};
  }
  case 'start':
   if(!upload(r.uploadId)||r.nextOffset!==0||r.maxChunkBytes!==studioChunkLimit)throw badResult();
   return {ok,op:args.op,uploadId:r.uploadId,nextOffset:0,maxChunkBytes:studioChunkLimit};
  case 'chunk':
   if(r.uploadId!==args.uploadId||r.nextOffset!==args.offset+Buffer.from(args.dataBase64,'base64').length||!integer(r.nextOffset,1,studioImageLimit))throw badResult();
   return {ok,op:args.op,uploadId:args.uploadId,nextOffset:r.nextOffset};
  case 'finish':{
   if(!object(r.asset)||!integer(r.asset.bytes,1,studioImageLimit)||!hash(r.asset.sha256))throw badResult();
   return {ok,op:args.op,asset:{...asset(r.asset),bytes:r.asset.bytes,sha256:r.asset.sha256}};
  }
  case 'delete':
   if(r.fileName!==args.fileName||typeof r.deleted!=='boolean')throw badResult();
   return {ok,op:args.op,fileName:args.fileName,deleted:r.deleted};
 }
}

export function studioRenderResult(args:ReturnType<typeof studioRenderArgs>,input:unknown){
 const result=checked(input);if(!result.ok)return result;
 const {project,mode,durationMs,frameCount,videoPath,videoBytes,videoSha256,storyboardPath,storyboardBytes,storyboardSha256,receiptPath}=result.value;
 if(project!==args.project||!studioModes.some(item=>item===mode)||!integer(durationMs,1,20000)||!integer(frameCount,1,600)||
  videoPath!==studioOutputPath(args.project,mode==='single'?'preview.mp4':'compare.mp4')||
  storyboardPath!==studioOutputPath(args.project,'storyboard.png')||receiptPath!==studioOutputPath(args.project,'receipt.json')||
  !integer(videoBytes,1,Number.MAX_SAFE_INTEGER)||!hash(videoSha256)||!integer(storyboardBytes,1,Number.MAX_SAFE_INTEGER)||!hash(storyboardSha256))throw badResult();
 return {ok:true as const,project:args.project,mode:mode as (typeof studioModes)[number],durationMs,frameCount,
  videoPath,videoBytes,videoSha256,storyboardPath,storyboardBytes,storyboardSha256,receiptPath};
}

export function studioFileResult(args:ReturnType<typeof studioFileArgs>,input:unknown){
 const result=checked(input);if(!result.ok)return result;
 const {path,offset,dataBase64,totalBytes,sha256,nextOffset,eof}=result.value;
 const data=chunk(dataBase64,true);
 if(path!==studioOutputPath(args.project,args.file)||offset!==args.offset||!integer(totalBytes,args.offset,Number.MAX_SAFE_INTEGER)||
  !hash(sha256)||args.sha256!==undefined&&sha256!==args.sha256||!data||
  data.length>Math.min(args.maxBytes,totalBytes-args.offset)||!data.length&&args.offset!==totalBytes||
  nextOffset!==args.offset+data.length||eof!==(nextOffset===totalBytes))throw badResult();
 return {ok:true as const,path,offset:args.offset,dataBase64:dataBase64 as string,totalBytes,sha256,nextOffset:nextOffset as number,eof:eof as boolean};
}

export const videoStudioPolicies:Record<VideoStudioFunction,FunctionPolicy>={
 'video_edit.stage_asset':{args:studioStageArgs,retryable:args=>args.op==='list'||args.op==='chunk',result:(args,result)=>studioStageResult(studioStageArgs(args),result)},
 'video_edit.render':{args:studioRenderArgs,retryable:()=>false,result:(args,result)=>studioRenderResult(studioRenderArgs(args),result)},
 'video_edit.file_chunk':{args:studioFileArgs,retryable:()=>true,result:(args,result)=>studioFileResult(studioFileArgs(args),result)},
};
