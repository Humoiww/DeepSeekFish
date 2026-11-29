import {FishError} from '../types.js';

export type JsonObject=Record<string,unknown>;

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

