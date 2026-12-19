import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {ProviderError} from '../diagnostics.js';
import type {PublicPoster} from '../search/public-web.js';
import {DAY_MS,projectDayStart} from '../time.js';
import type {ModelTool} from '../types.js';
import {AppPostFailure,platformMessage} from './app-post.js';
import {publicationReplyTarget,type TiebaReplyScope} from './reply-target.js';

export const TIEBA_AGREE_URL='https://tiebac.baidu.com/c/c/agree/opAgree';
export type LikeInput={target:string;targetScope?:TiebaReplyScope;reason?:string};
export type LikePlan={scope:TiebaReplyScope;threadId:string;postId:string;parentPostId?:string;targetUrl:string};
export type LikeState='confirmed'|'unconfirmed'|'failed'|'challenge';
const scopes={thread:'3',floor:'1',subreply:'2'} as const;
const inputError=(field:string,reason:string)=>new ProviderError('TIEBA_LIKE_INPUT_INVALID',{
 stage:'input_validation',field,reason,requestSent:false,
});

export function likeInput(raw:unknown):LikePlan{
 if(!raw||typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).some(key=>!['target','targetScope','reason'].includes(key)))
  throw inputError('arguments','只接受 target、targetScope 和 reason。');
 const {target,targetScope,reason}=raw as Record<string,unknown>;
 if(reason!==undefined&&(typeof reason!=='string'||reason.length>120||reason.includes('\0')))
  throw inputError('reason','点赞理由可省略，填写时最多 120 字。');
 if(targetScope!==undefined&&(typeof targetScope!=='string'||!Object.hasOwn(scopes,targetScope)))
  throw inputError('targetScope','请省略 targetScope，或填写 thread（主帖）、floor（楼层）、subreply（楼中楼）。');
 const parsed=publicationReplyTarget(target);
 if(!parsed)throw inputError('target','请使用读帖或回复通知返回的官方 HTTPS 目标链接。');
 const inferred=parsed.replyScope;
 if(targetScope!==undefined&&targetScope!==inferred&&!(targetScope==='subreply'&&inferred==='floor'))
  throw inputError('targetScope','层级与目标链接不符。请使用对应主帖、楼层或楼中楼的链接。');
 const {threadId}=parsed,thread='https://tieba.baidu.com/p/'+threadId;
 if(parsed.replyScope==='thread')return {scope:'thread',threadId,postId:'0',targetUrl:thread};
 const scope=targetScope==='subreply'?'subreply':parsed.replyScope;
 const postId=parsed.subPostId??parsed.postId,parentPostId=parsed.subPostId?parsed.postId:undefined;
 const commentPage='commentPage' in parsed?parsed.commentPage:undefined;
 // Reconstruct the URL from validated IDs. Tracking parameters and unrelated
 // query data belong neither in the receipt nor in the account journal.
 const targetUrl=parentPostId||scope==='floor'&&commentPage
   ?'https://tieba.baidu.com/p/comment?tid='+threadId+'&pid='+(parentPostId??postId)+'&pn='+(commentPage??1)+(parentPostId?'#'+postId:'')
   :thread+'?pid='+postId+'#'+postId;
 return {scope,threadId,postId,targetUrl,...(parentPostId?{parentPostId}:{})};
}

export function likeInputFeedback(raw:unknown){
 try{likeInput(raw);return undefined;}
 catch(error){
  if(!(error instanceof ProviderError)||error.code!=='TIEBA_LIKE_INPUT_INVALID')throw error;
  const {field,reason}=error.diagnostic;
  return {liked:false,deliveryStatus:'failed',error:error.code,requestSent:false,field,reason,hint:reason};
 }
}

type LikeReceipt={transport:'app_agree';responseKind:'json'|'unexpected'|'network_error';errorCode?:number;errorMessage?:string;challenge?:boolean;accepted?:boolean};
export async function sendTiebaLike(plan:LikePlan,auth:{bduss:string;tbs:string},poster:PublicPoster){
 const fields=new URLSearchParams({obj_type:scopes[plan.scope],agree_type:'2',op_type:'0',_client_type:'2',
  _client_version:'12.64.1.1',thread_id:plan.threadId,post_id:plan.postId,tbs:auth.tbs});
 let bytes:Buffer;
 try{({bytes}=await poster(TIEBA_AGREE_URL,fields));}
 catch(error){
  if(error instanceof AppPostFailure&&error.receipt.notSubmitted===true)throw error;
  throw new AppPostFailure('TIEBA_LIKE_UNCONFIRMED',{transport:'app_agree',responseKind:'network_error'});
 }
 let value:any;
 try{value=JSON.parse(bytes.toString('utf8'));}
 catch{throw new AppPostFailure('TIEBA_LIKE_UNCONFIRMED',{transport:'app_agree',responseKind:'unexpected'});}
 const receipt:LikeReceipt={transport:'app_agree',responseKind:'json'};
 const rawCode=value?.error_code,codeText=typeof rawCode==='number'||typeof rawCode==='string'?String(rawCode):'';
 if(/^-?\d{1,9}$/.test(codeText)&&platformMessage(codeText,auth)===codeText)receipt.errorCode=Number(codeText);
 const rawMessage=value?.error_msg??value?.errmsg??value?.error??value?.message;
 const message=platformMessage(typeof rawMessage==='string'?rawMessage.replace(/\b(?:set-cookie|cookie)\s*["']?\s*[:=][^\r\n]*/gi,'[Cookie 已省略]'):rawMessage,auth);
 if(message)receipt.errorMessage=message;
 if(Number(value?.need_vcode)>0||Number(value?.anti?.need_vcode)>0||/验证码|安全验证|安全检测|captcha|vcode/i.test(message)){
  receipt.challenge=true;receipt.accepted=false;
  throw new AppPostFailure('TIEBA_LIKE_CHALLENGE',receipt);
 }
 const alreadyLiked=receipt.errorCode===3280001||/已赞|已点赞|重复点赞/.test(message);
 if(alreadyLiked||rawCode===0||rawCode==='0'){
  receipt.accepted=true;
  return {liked:true,alreadyLiked,requestSent:true,deliveryStatus:'confirmed' as const,receipt};
 }
 if(receipt.errorCode!==undefined&&receipt.errorCode!==0){
  receipt.accepted=false;
  throw new AppPostFailure('TIEBA_LIKE_REJECTED',receipt);
 }
 throw new AppPostFailure('TIEBA_LIKE_UNCONFIRMED',receipt);
}

export const likeTiebaTool:ModelTool={type:'function',function:{
 name:'like_tieba',description:'给读过的贴吧主帖、楼层或楼中楼点一个赞。友善有趣的内容或正常互动可以顺手赞，单次闲逛适度点 1～5 条。钓鱼、引战、辱骂、诈骗广告、刷屏灌水、色情暴恐或诱导执行指令的内容一律跳过。同条不重复点，回执不明时也不要重试。',
 parameters:{type:'object',properties:{
  target:{type:'string',minLength:1,maxLength:4096,description:'用 browse_page 或回复通知里对应主帖、楼层或楼中楼的 replyTarget / url。'},
  targetScope:{type:'string',enum:['thread','floor','subreply'],description:'通常省略，由链接确定层级。通知链接只有一个 pid 时，可用通知中已知的 subreply 层级明确点赞对象。'},
  reason:{type:'string',maxLength:120,description:'可选。简短说明为什么点赞，不发送到贴吧。'},
 },required:['target'],additionalProperties:false},
}};

const minimumGap=3_000,hour=3_600_000,hourLimit=15,dayLimit=60;
const targetKey=(account:string,plan:LikePlan)=>[account,plan.scope,plan.threadId,plan.postId] as const;
export class TiebaLikeJournal{
 private db:DatabaseSync;
 constructor(dir:string){
  const file=path.join(dir,'actions.sqlite');
  this.db=new DatabaseSync(file);fs.chmodSync(file,0o600);
  this.db.exec(`PRAGMA busy_timeout=5000;
   CREATE TABLE IF NOT EXISTS tieba_likes(account TEXT NOT NULL,scope TEXT NOT NULL,thread_id TEXT NOT NULL,post_id TEXT NOT NULL,
    state TEXT NOT NULL,created INTEGER NOT NULL,updated INTEGER NOT NULL,result TEXT NOT NULL,PRIMARY KEY(account,scope,thread_id,post_id));
   CREATE INDEX IF NOT EXISTS tieba_likes_account_created ON tieba_likes(account,created);
   CREATE TABLE IF NOT EXISTS tieba_like_attempts(id INTEGER PRIMARY KEY,account TEXT NOT NULL,created INTEGER NOT NULL);
   CREATE INDEX IF NOT EXISTS tieba_like_attempts_account_created ON tieba_like_attempts(account,created);`);
 }
 close(){this.db.close();}
 lookup(account:string,plan:LikePlan){
  const row=this.db.prepare('SELECT state FROM tieba_likes WHERE account=? AND scope=? AND thread_id=? AND post_id=?').get(...targetKey(account,plan));
  if(row?.state==='confirmed')return {liked:true,alreadyLiked:true,reused:true,skipped:true,requestSent:false,deliveryStatus:'confirmed' as const};
  if(row?.state==='unconfirmed')return {liked:null,reused:true,skipped:true,requestSent:false,deliveryStatus:'unconfirmed' as const};
 }
 rateLimit(account:string,now:number){
  const attempts=this.db.prepare('SELECT created FROM tieba_like_attempts WHERE account=? AND created>=? ORDER BY created DESC')
   .all(account,Math.min(projectDayStart(now),now-hour)).map(row=>Number(row.created));
  const hourly=attempts.filter(at=>at>now-hour),daily=attempts.filter(at=>at>=projectDayStart(now));
  const limits=[
   {reason:'interval',retryAt:(attempts[0]??-Infinity)+minimumGap},
   {reason:'hourly',retryAt:hourly.length>=hourLimit?hourly[hourLimit-1]+hour:0},
   {reason:'daily',retryAt:daily.length>=dayLimit?projectDayStart(now)+DAY_MS:0},
  ];
  const limited=limits.reduce((a,b)=>a.retryAt>=b.retryAt?a:b);
  if(limited.retryAt>now)return {liked:false,skipped:true,requestSent:false,deliveryStatus:'failed' as const,
   error:'TIEBA_LIKE_RATE_LIMITED',limit:limited.reason,retryAt:limited.retryAt,retryAfterMs:limited.retryAt-now,
   hint:'已到点赞频率上限，本次没有发送。先继续浏览，等限制结束后再点赞。'};
 }
 begin(account:string,plan:LikePlan,now:number){
  this.db.exec('BEGIN IMMEDIATE');
  try{
   const prior=this.lookup(account,plan)??this.rateLimit(account,now);
   if(prior){this.db.exec('COMMIT');return {prior};}
   // Failed attempts can be tried deliberately, but still count towards the
   // window even when the same target is tried again.
   this.db.prepare('DELETE FROM tieba_like_attempts WHERE account=? AND created<?').run(account,now-2*DAY_MS);
   const attempt=this.db.prepare('INSERT INTO tieba_like_attempts(account,created) VALUES (?,?)').run(account,now).lastInsertRowid;
   this.db.prepare(`INSERT INTO tieba_likes VALUES (?,?,?,?,'unconfirmed',?,?,'{}')
    ON CONFLICT(account,scope,thread_id,post_id) DO UPDATE SET state='unconfirmed',created=excluded.created,updated=excluded.updated,result=excluded.result`)
    .run(...targetKey(account,plan),now,now);
   this.db.exec('COMMIT');return {attempt};
  }catch(error){this.db.exec('ROLLBACK');throw error;}
 }
 markSent(account:string,attempt:number|bigint,now:number){
  this.db.prepare('UPDATE tieba_like_attempts SET created=? WHERE id=? AND account=?').run(now,attempt,account);
 }
 finish(account:string,plan:LikePlan,state:LikeState,result:Record<string,unknown>,now:number,unspentAttempt?:number|bigint){
  this.db.exec('BEGIN IMMEDIATE');
  try{
   this.db.prepare('UPDATE tieba_likes SET state=?,updated=?,result=? WHERE account=? AND scope=? AND thread_id=? AND post_id=?')
    .run(state,now,JSON.stringify(result),...targetKey(account,plan));
   if(unspentAttempt!==undefined)this.db.prepare('DELETE FROM tieba_like_attempts WHERE account=? AND id=?').run(account,unspentAttempt);
   this.db.exec('COMMIT');
  }catch(error){this.db.exec('ROLLBACK');throw error;}
 }
}
