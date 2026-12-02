import {FishError} from '../types.js';

export type JsonObject=Record<string,unknown>;
export const jobIdPattern=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export function workspacePath(value:unknown,allowRoot:boolean):string{
 if(allowRoot&&value==='.')return value;
 if(typeof value!=='string'||!value||value.length>1024||value.split('/').some(part=>
  !part||part==='.'||part==='..'||part.length>255||/[\\:*?"<>|\u0000-\u001f]|[. ]$/u.test(part)||
  /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:\.|$)/iu.test(part))){
  throw new FishError('WINDOWS_WORKSPACE_INVALID_PATH');
 }
 return value;
}

export function object(value:unknown):value is JsonObject{
 return !!value&&typeof value==='object'&&!Array.isArray(value);
}

export function expectFields(input:unknown,keys:readonly string[]):JsonObject{
 if(!object(input)||Object.keys(input).some(key=>!keys.includes(key)))throw new FishError('WINDOWS_WORKSPACE_INVALID_ARGS');
 return input;
}

export interface FunctionPolicy{
 args(input:unknown):JsonObject;
 retryable(args:JsonObject):boolean;
 result(args:JsonObject,input:unknown):JsonObject;
}

