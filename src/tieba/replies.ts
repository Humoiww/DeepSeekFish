import {FishError} from '../types.js';
import {pbNumber as number,pbBytes as bytes,pbString as string,parseFields,protoMultipart,type PBField as Field} from './protobuf.js';
import type {TiebaReplyScope} from './reply-target.js';

export interface TiebaReply {
 id:string;threadId:string;parentPostId:string|null;replyToPostId?:string|null;targetStatus?:'verified'|'unresolved';targetError?:string;isFloor:boolean;time:number;
 floor?:number|null;replyTo?:{id:string|null;name:string|null}|null;
 forum:string;author:{id:string;name:string};text:string;url:string;replyTarget?:string;replyScope?:TiebaReplyScope|null;threadReplyTarget?:string;
}
export interface TiebaReplyPage {page:number;hasMore:boolean;replies:TiebaReply[]}
export const threadReplyTarget=(threadId:string)=>'https://tieba.baidu.com/p/'+threadId;
export const cleanTiebaEmoticons=(text:string)=>text.replace(/image_emoticon\d*/gi,'[贴吧表情]');
export function tiebaEmoticon(name:unknown){
 const label=typeof name==='string'&&name.length<=40?name.trim():'';
 return /^[\p{Script=Han}\d ·！!？?]{1,24}$/u.test(label)&&/\p{Script=Han}/u.test(label)?`[贴吧表情:${label}]`:'[贴吧表情]';
}
// Only the small read-only ReplyMe schema is decoded here. IDs stay bigint /
// strings; unknown protobuf fields are skipped, never executed or logged.
export function replyRequest(bduss:string,page:number){
 const common=Buffer.concat([number(1,2),string(2,'12.64.1.1'),string(10,bduss)]);
 const data=bytes(1,Buffer.concat([number(1,page),bytes(3,common)]));
 return protoMultipart(data,'fish-tieba-reply-read');
}
const fields=(b:Buffer):Field[]=>parseFields(b,'TIEBA_REPLIES_FORMAT_CHANGED');
const sub=(f:Field[],n:number)=>fields(f.find(x=>x.n===n)?.b??Buffer.alloc(0));
const value=(f:Field[],n:number)=>f.find(x=>x.n===n)?.v??0n;
const text=(f:Field[],n:number)=>f.find(x=>x.n===n)?.b?.toString('utf8')??'';
const validId=(v:bigint)=>v>0n&&v<100000000000000000000n?v.toString():'';
function content(fragment:Buffer){
 const f=fields(fragment),type=value(f,1);
 if(type===2n)return tiebaEmoticon(text(f,3));
 if(type===3n)return '[配图]';
 return cleanTiebaEmoticons(text(f,2));
}
export function replyPage(body:Buffer,page:number):TiebaReplyPage{
 if(body.length>2097152)throw new FishError('TIEBA_REPLIES_LIMIT');
 const top=fields(body),error=sub(top,1);if(value(error,1)!==0n)throw new FishError('TIEBA_REPLIES_REJECTED');
 if(!top.some(f=>f.n===2&&f.b))throw new FishError('TIEBA_REPLIES_FORMAT_CHANGED');
 const data=sub(top,2),paging=sub(data,1),current=Number(value(paging,3));
 if(current&&current!==page)throw new FishError('TIEBA_REPLIES_PAGE_MISMATCH');
 const replies:TiebaReply[]=[];
 for(const row of data.filter(f=>f.n===2&&f.b)){
  const f=fields(row.b!),user=sub(f,9),id=validId(value(f,2)),threadId=validId(value(f,1)),uid=validId(value(user,2)),time=Number(value(f,3))*1000;
  if(!id||!threadId||!uid||!Number.isSafeInteger(time)||time<=0)throw new FishError('TIEBA_REPLIES_FORMAT_CHANGED');
  const latest=f.filter(x=>x.n===28&&x.b).at(-1);
  const fragments=latest?fields(latest.b!).filter(x=>x.n===1&&x.b).map(x=>content(x.b!)).join(''):cleanTiebaEmoticons(text(f,6));
  // Field14 is the referenced message, which may itself be a sub-reply.
  // The account reader resolves the outer floor before exposing replyTarget.
  const replyToPostId=validId(value(f,14))||null,isFloor=value(f,7)>0n,url='https://tieba.baidu.com/p/'+threadId+'?pid='+id+'#'+id;
  replies.push({id,threadId,parentPostId:null,replyToPostId,isFloor,time,forum:text(f,5).slice(0,100),author:{id:uid,name:(text(user,4)||text(user,3)).slice(0,100)},text:fragments.slice(0,1000),url,threadReplyTarget:threadReplyTarget(threadId),...(!isFloor?{replyTarget:url}:{targetStatus:'unresolved' as const})});
 }
 return {page,hasMore:value(paging,6)>0n,replies};
}
