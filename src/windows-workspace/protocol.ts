import {FishError} from '../types.js';
import {videoFunctions,videoPolicies} from './video-protocol.js';
import {expectFields,object,type FunctionPolicy,type JsonObject} from './validation.js';
export {expectFields,object,type FunctionPolicy,type JsonObject} from './validation.js';

export const workspaceReadLimit=256*1024;
export const workspaceCompletionLimit=2*1024*1024;
export const workspacePageSize=7000;
export const jobIdPattern=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export const ownerPattern=/^[1-9][0-9]{0,19}$/;
export const functionNames=['demo.echo','workspace.fs',...videoFunctions] as const;
export type FunctionName=(typeof functionNames)[number];

const readOps=['info','list','stat'] as const;
const manageOps=['mkdir','move','delete'] as const;
const writeModes=['create','overwrite','append'] as const;
type WriteMode=(typeof writeModes)[number];
export type WorkspaceArgs=
 | {op:(typeof readOps)[number]|'read_text';path:string}
 | {op:'write_text';path:string;content:string;mode:WriteMode}
 | {op:'mkdir'|'delete';path:string}
 | {op:'move';path:string;destination:string};
export type Page={offset:number;maxChars:number};
export type WorkspaceSubmission={args:WorkspaceArgs;page?:Page};
export function workspacePath(value:unknown,allowRoot:boolean):string{
 if(allowRoot&&value==='.')return value;
 if(typeof value!=='string'||!value||value.length>1024||value.split('/').some(part=>
  !part||part==='.'||part==='..'||part.length>255||/[\\:*?"<>|\u0000-\u001f]|[. ]$/u.test(part)||
  /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:\.|$)/iu.test(part))){
  throw new FishError('WINDOWS_WORKSPACE_INVALID_PATH');
 }
 return value;
}

export function workspaceArgs(input:unknown):WorkspaceArgs{
 if(!object(input))throw new FishError('WINDOWS_WORKSPACE_INVALID_ARGS');
 const {op}=input;
 if(op==='info'||op==='list'||op==='stat'||op==='read_text'){
  expectFields(input,['op','path']);
  const path=workspacePath(input.path===undefined&&op!=='read_text'?'.':input.path,op!=='read_text');
  return {op,path};
 }
 if(op==='write_text'){
  expectFields(input,['op','path','content','mode']);
  const {mode,content}=input;
  if(mode!=='create'&&mode!=='overwrite'&&mode!=='append'||typeof content!=='string')throw new FishError('WINDOWS_WORKSPACE_INVALID_ARGS');
  if(Buffer.byteLength(content)>workspaceReadLimit)throw new FishError('WINDOWS_WORKSPACE_TEXT_TOO_LARGE');
  return {op,path:workspacePath(input.path,false),content,mode};
 }
 if(op==='move'){
  expectFields(input,['op','path','destination']);
  return {op,path:workspacePath(input.path,false),destination:workspacePath(input.destination,false)};
 }
 if(op==='mkdir'||op==='delete'){
  expectFields(input,['op','path']);
  return {op,path:workspacePath(input.path,false)};
 }
 throw new FishError('WINDOWS_WORKSPACE_INVALID_ARGS');
}

export function workspacePage(value:unknown={}):Page{
 const {offset=0,maxChars=workspacePageSize}=expectFields(value,['offset','maxChars']);
 if(typeof offset!=='number'||!Number.isSafeInteger(offset)||offset<0||offset>workspaceReadLimit||
    typeof maxChars!=='number'||!Number.isSafeInteger(maxChars)||maxChars<1||maxChars>workspacePageSize){
  throw new FishError('WINDOWS_WORKSPACE_INVALID_ARGS');
 }
 return {offset,maxChars};
}

export const isReadOperation=(args:WorkspaceArgs)=>
 args.op==='info'||args.op==='list'||args.op==='stat'||args.op==='read_text';

export function readText(result:JsonObject):string|undefined{
 const data=object(result.data)?result.data:undefined;
 const text=result.content??result.text??data?.content??data?.text;
 return typeof text==='string'?text:undefined;
}

function workspaceResult(args:WorkspaceArgs,result:unknown):JsonObject{
 if(!object(result)||typeof result.ok!=='boolean')throw new FishError('WINDOWS_WORKSPACE_INVALID_RESULT');
 if(!result.ok){
  const error=result.error;
  if(!object(error)||typeof error.code!=='string'||!error.code||error.code.length>128||
     typeof error.message!=='string'||!error.message){
   throw new FishError('WINDOWS_WORKSPACE_INVALID_RESULT');
  }
 }else if(args.op==='read_text'){
  const text=readText(result);
  if(text===undefined||Buffer.byteLength(text)>workspaceReadLimit)throw new FishError('WINDOWS_WORKSPACE_INVALID_RESULT');
 }
 return result;
}

export const functionPolicies:Record<FunctionName,FunctionPolicy>={
 ...videoPolicies,
 'demo.echo':{
  args(input){
   const {message}=expectFields(input,['message']);
   if(typeof message!=='string'||!message.trim()||message.length>512)throw new FishError('WINDOWS_WORKSPACE_INVALID_ARGS');
   return {message};
  },
  retryable:()=>true,
  result(args,input){
   if(!object(input)||input.message!==args.message)throw new FishError('WINDOWS_WORKSPACE_INVALID_RESULT');
   return {message:input.message};
  },
 },
 'workspace.fs':{
  args:workspaceArgs,
  retryable:args=>isReadOperation(workspaceArgs(args)),
  result:(args,result)=>workspaceResult(workspaceArgs(args),result),
 },
};
