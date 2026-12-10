import {FishError} from '../types.js';
import {expectFields,jobIdPattern,object,workspacePath,type FunctionPolicy,type JsonObject} from './validation.js';

export const singFunctions=['sing.generate','sing.audio_chunk'] as const;
export type SingFunction=(typeof singFunctions)[number];
export const maxSongAudioBytes=20*1024*1024;
export const singChunkLimit=65536;
const hashPattern=/^[0-9a-f]{64}$/i;
const invalidArgs=()=>new FishError('WINDOWS_WORKSPACE_INVALID_ARGS');
const invalidResult=()=>new FishError('WINDOWS_WORKSPACE_INVALID_RESULT');
const integer=(value:unknown,min:number,max:number):value is number=>
 typeof value==='number'&&Number.isSafeInteger(value)&&value>=min&&value<=max;
const finite=(value:unknown,min:number):value is number=>typeof value==='number'&&Number.isFinite(value)&&value>=min;
const text=(value:unknown,max:number):value is string=>typeof value==='string'&&!!value.trim()&&value.length<=max&&!value.includes('\0');
const uuid=(value:unknown):value is string=>typeof value==='string'&&jobIdPattern.test(value);

export function singGenerateArgs(input:unknown){
 const {songId,mode,engine,title,lyrics,style,durationSec,seed,sourceSongId,sourceAudioPath,refAudioPath,pitchShift,separateVocals}=
  expectFields(input,['songId','mode','engine','title','lyrics','style','durationSec','seed','sourceSongId','sourceAudioPath','refAudioPath','pitchShift','separateVocals']);
 if(!uuid(songId)||mode!=='original'&&mode!=='cover'||!text(title,200)||
  engine!==undefined&&!text(engine,80)||lyrics!==undefined&&!text(lyrics,16000)||style!==undefined&&!text(style,2000)||
  durationSec!==undefined&&(!finite(durationSec,0)||durationSec===0)||seed!==undefined&&!Number.isSafeInteger(seed)||
  pitchShift!==undefined&&(typeof pitchShift!=='number'||!Number.isFinite(pitchShift))||
  separateVocals!==undefined&&typeof separateVocals!=='boolean')throw invalidArgs();
 if(mode==='original'&&(lyrics===undefined||[sourceSongId,sourceAudioPath,pitchShift,separateVocals].some(value=>value!==undefined))||
  mode==='cover'&&((sourceSongId===undefined)===(sourceAudioPath===undefined)))throw invalidArgs();
 if(sourceSongId!==undefined&&(!uuid(sourceSongId)||sourceSongId.toLowerCase()===songId.toLowerCase()))throw invalidArgs();
 return {songId:songId.toLowerCase(),mode,engine,title,lyrics,style,durationSec,seed,sourceSongId:sourceSongId?.toLowerCase(),
  sourceAudioPath:sourceAudioPath===undefined?undefined:workspacePath(sourceAudioPath,false),
  refAudioPath:refAudioPath===undefined?undefined:workspacePath(refAudioPath,false),pitchShift,separateVocals};
}

export function singChunkArgs(input:unknown){
 const {songId,byteOffset,maxBytes}=expectFields(input,['songId','byteOffset','maxBytes']);
 if(!uuid(songId)||!integer(byteOffset,0,maxSongAudioBytes-1)||!integer(maxBytes,1,singChunkLimit))throw invalidArgs();
 return {songId:songId.toLowerCase(),byteOffset,maxBytes};
}

function checkedResult(input:unknown){
 if(!object(input)||typeof input.ok!=='boolean')throw invalidResult();
 if(input.ok===false){
  const error=input.error;
  if(!object(error)||!text(error.code,128)||!text(error.message,2048))throw invalidResult();
  return {ok:false as const,error:{code:error.code,message:error.message}};
 }
 return {ok:true as const,value:input};
}

export function singGenerateResult(args:ReturnType<typeof singGenerateArgs>,input:unknown){
 const checked=checkedResult(input);
 if(!checked.ok)return checked;
 const {songId,mode,engine,title,format,totalBytes,audioSha256,durationSec,peakVramMb,elapsedSec}=checked.value;
 if(!uuid(songId)||songId.toLowerCase()!==args.songId||mode!==args.mode||!text(engine,80)||!text(title,200)||format!=='mp3'||
  !integer(totalBytes,1,maxSongAudioBytes)||typeof audioSha256!=='string'||!hashPattern.test(audioSha256)||
  !finite(durationSec,0)||durationSec===0||!finite(peakVramMb,0)||!finite(elapsedSec,0))throw invalidResult();
 return {ok:true as const,songId:args.songId,mode,engine,title,format,totalBytes,audioSha256:audioSha256.toLowerCase(),durationSec,peakVramMb,elapsedSec};
}

export function singChunkResult(args:ReturnType<typeof singChunkArgs>,input:unknown){
 const checked=checkedResult(input);
 if(!checked.ok)return checked;
 const {songId,byteOffset,totalBytes,nextByteOffset,dataBase64,audioSha256}=checked.value;
 if(!uuid(songId)||songId.toLowerCase()!==args.songId||byteOffset!==args.byteOffset||!integer(totalBytes,1,maxSongAudioBytes)||
  typeof audioSha256!=='string'||!hashPattern.test(audioSha256)||typeof dataBase64!=='string'||dataBase64.length>4*Math.ceil(args.maxBytes/3))
  throw invalidResult();
 const size=Math.min(args.maxBytes,totalBytes-args.byteOffset),end=args.byteOffset+size;
 const bytes=Buffer.from(dataBase64,'base64');
 if(size<1||bytes.length!==size||bytes.toString('base64')!==dataBase64||
  (end<totalBytes?nextByteOffset!==end:nextByteOffset!==null&&nextByteOffset!==end))throw invalidResult();
 return {ok:true as const,songId:args.songId,byteOffset:args.byteOffset,totalBytes,nextByteOffset:end<totalBytes?end:null,
  dataBase64,audioSha256:audioSha256.toLowerCase()};
}

export const singPolicies:Record<SingFunction,FunctionPolicy>={
 'sing.generate':{args:singGenerateArgs,retryable:()=>false,result:(args,result)=>singGenerateResult(singGenerateArgs(args),result)},
 'sing.audio_chunk':{args:singChunkArgs,retryable:()=>true,result:(args,result)=>singChunkResult(singChunkArgs(args),result)},
};
