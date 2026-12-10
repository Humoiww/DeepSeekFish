import {request} from 'node:http';
import {FishError} from '../types.js';

export const askGptSocket='/run/deepseekfish-ask-gpt.sock';
export const efforts=['minimal','low','medium','high','xhigh'] as const;
export const modelName=/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/;
export const fallbackModels=['gpt-5.4','gpt-5.4-mini','gpt-5.3-codex','gpt-5.2-codex'].map(id=>({id,label:id}));
export type AskEffort=(typeof efforts)[number];
export type AskInput={question:string;topic?:string;model?:string;effort?:AskEffort;timeoutMs:number;maxAnswerChars:number;customGuidance?:string};
export type AskAnswer={topic:string;summary:string;details:string;files:string[];model:string|null;effort:AskEffort|null;revision:string;elapsedMs:number};
export type AskStatus={available:boolean;revision:string};
export type AskModels={models:{id:string;label:string}[];source:'codex'|'fallback'};
export interface AskClient{
 status(signal?:AbortSignal):Promise<AskStatus>;
 models(signal?:AbortSignal):Promise<AskModels>;
 ask(input:AskInput,signal?:AbortSignal):Promise<AskAnswer>;
}
export const askHints:Record<string,string>={
 ASK_GPT_BROKER_UNAVAILABLE:'只读源码查证服务当前不可用。可以继续查技术笔记，或请维护者确认 Ask GPT Socket 已启用。',
 ASK_GPT_TURN_LIMIT:'本回合已达到 Ask GPT 查询次数上限。请参考现有回执或技术笔记。',
 ASK_GPT_DAILY_LIMIT:'今日源码查证次数已用完，香港时间 00:00 恢复。仍可查询技术笔记。',
 ASK_GPT_DISABLED:'当前渠道未启用 Ask GPT 与技术笔记工具。',
 ASK_GPT_BUSY:'源码查证正在处理其他请求，请稍后再试。',
 ASK_GPT_TIMEOUT:'源码查证未在设定时间内返回，请缩小问题范围或稍后再试。',
 ASK_GPT_SANDBOX_MISMATCH:'Codex 未确认所需的只读环境，本次查证已中止。',
 ASK_GPT_CODEX_FAILED:'Codex 未能完成本次源码查证。',
 ASK_GPT_INVALID_RESULT:'源码查证未返回可确认的结构化答案。',
};
const brokerErrors=new Set([...Object.keys(askHints),'INVALID_TOOL_ARGS','CODEX_RATE_LIMITED']);

export class AskGptClient implements AskClient{
 constructor(private readonly socketPath=askGptSocket){}
 private send<T>(path:string,timeoutMs:number,signal?:AbortSignal,input?:AskInput){
  signal?.throwIfAborted();
  const deadline=AbortSignal.timeout(timeoutMs);
  const active=signal?AbortSignal.any([signal,deadline]):deadline;
  const body=input?JSON.stringify(input):undefined;
  return new Promise<T>((resolve,reject)=>{
   const call=request({socketPath:this.socketPath,path,signal:active,method:body?'POST':'GET',
    headers:body?{'content-type':'application/json','content-length':Buffer.byteLength(body)}:undefined},async response=>{
    try{
     const parts:Buffer[]=[];let bytes=0;
     for await(const chunk of response){
      bytes+=chunk.length;if(bytes>65536)throw new FishError('ASK_GPT_INVALID_RESULT');
      parts.push(chunk);
     }
     const parsed=JSON.parse(Buffer.concat(parts).toString('utf8'));
     if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw new FishError('ASK_GPT_INVALID_RESULT');
     if(response.statusCode!==200)throw new FishError(brokerErrors.has(parsed.error)?parsed.error:'ASK_GPT_BROKER_UNAVAILABLE');
     resolve(parsed as T);
    }catch(error){reject(active.aborted?signal?.aborted?signal.reason:new FishError('ASK_GPT_TIMEOUT'):
     error instanceof FishError?error:new FishError('ASK_GPT_INVALID_RESULT'));}
   });
   call.on('error',error=>reject(signal?.aborted?signal.reason:deadline.aborted?new FishError('ASK_GPT_TIMEOUT'):
    new FishError((error as NodeJS.ErrnoException).code==='ETIMEDOUT'?'ASK_GPT_TIMEOUT':'ASK_GPT_BROKER_UNAVAILABLE')));
   call.end(body);
  });
 }
 status(signal?:AbortSignal){return this.send<AskStatus>('/v1/status',5000,signal);}
 models(signal?:AbortSignal){return this.send<AskModels>('/v1/models',12000,signal);}
 ask(input:AskInput,signal?:AbortSignal){return this.send<AskAnswer>('/v1/ask',input.timeoutMs+5000,signal,input);}
}
