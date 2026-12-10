import type {DatabaseSync} from 'node:sqlite';
import {isPromptNumberBlocked,type PromptNumberGuard} from '../agent/prompt-numbers.js';
import {hasToolMarkup} from '../agent/tool-protocol.js';
import type {OneBotTransport} from '../qq/onebot.js';
import {redact,type Store} from '../storage/db.js';
import {codeOf,FishError,type Message} from '../types.js';
import {neonNoticePrefix} from './jobs.js';

type Notice={id:string;text:string;spoken:string;state:'ready'|'sending';attempt:number|null;speech_attempts:number};
type Narration=Pick<Notice,'id'|'text'|'speech_attempts'>;

export function noticeToNarrate(db:DatabaseSync,now:number){
 // A restart may interrupt the last attempt before its failure is recorded.
 db.prepare("UPDATE notices SET state='failed' WHERE state='ready' AND narrate=1 AND spoken IS NULL AND speech_attempts>=3").run();
 return db.prepare(`SELECT id,text,speech_attempts FROM notices
  WHERE state='ready' AND narrate=1 AND spoken IS NULL AND next_speech<=? AND speech_attempts<3
  ORDER BY created,rowid LIMIT 1`).get(now) as Narration|undefined;
}

export function failNoticeNarration(db:DatabaseSync,row:Narration){
 if(row.speech_attempts+1>=3)db.prepare("UPDATE notices SET state='failed' WHERE id=? AND state='ready' AND spoken IS NULL").run(row.id);
}

function nextNotice(db:DatabaseSync,now:number,id:string|null=null){
 return db.prepare(`SELECT n.id,n.text,n.spoken,n.state,n.attempt,n.speech_attempts FROM notices n WHERE
  (? IS NULL OR n.id=?) AND
  ((n.state='sending' AND n.attempt<=?) OR (n.state='ready' AND n.spoken IS NOT NULL)) AND
  (n.id NOT LIKE 'neon:%' OR n.state='sending' OR NOT EXISTS (
   SELECT 1 FROM notices t WHERE t.id='terminal:'||substr(n.id,6) AND t.state='ready' AND t.spoken IS NULL
  )) AND (n.id NOT LIKE 'terminal:%' OR NOT EXISTS (
   SELECT 1 FROM notices a WHERE a.id='neon:'||substr(n.id,10) AND a.state IN ('ready','sending')
  ))
  ORDER BY n.created,n.rowid LIMIT 1`).get(id,id,now-10000) as Notice|undefined;
}

type Delivery={db:DatabaseSync;shared:Store;transport:Pick<OneBotTransport,'send'|'privateTextReceipt'>;owner:string;
 privacy:(id:string,quote?:string)=>Pick<PromptNumberGuard,'text'|'hideText'>;now?:()=>number};

export async function reportDevelopmentNotices({db,shared,transport,owner,privacy,now=Date.now}:Delivery){
 const row=nextNotice(db,now());
 if(!row)return;
 const group='private:'+owner;
 const send=async(row:Notice)=>{
  const neon=row.id.startsWith('neon:');
  const target:Message={id:'development:'+row.id,group,user:owner,text:'',at:now(),event:'ordinary',mentioned:false};
  const update=(state:string,attempt:number)=>db.prepare("UPDATE notices SET state=? WHERE id=? AND state='sending' AND attempt=?")
   .run(state,row.id,attempt);
  const confirm=(at:number,text:string)=>{
   // Persist the chat receipt first, so a crash between databases can finish without another send.
   shared.db.prepare(`INSERT OR IGNORE INTO messages(id,grp,usr,text,at,mentioned,event,reply_to)
    VALUES (?,?,'DeepSeekFish',?,?,0,'ordinary',?)`).run(target.id,group,text,at,owner);
   update('confirmed',at);
  };
  if(row.state==='sending'){
   const text=neon?row.spoken:redact(row.spoken??row.text),at=row.attempt!;
   const archived=shared.db.prepare("SELECT 1 FROM messages WHERE id=? AND grp=? AND usr='DeepSeekFish' AND text=?")
    .get(target.id,group,text);
   if(archived||await transport.privateTextReceipt(target,text,at))confirm(at,text);
   else update('unconfirmed',at);
   return true;
  }
  let text:string;
  try{
   const guard=privacy(row.id,neon?row.text:undefined);
   if(neon){
    if(!row.spoken.startsWith(neonNoticePrefix)||!row.spoken.endsWith('_'))throw new FishError('DEV_ERROR_NARRATION_INVALID');
    const quote=guard.hideText(redact(row.spoken.slice(neonNoticePrefix.length,-1)));
    guard.text(quote);
    text=neonNoticePrefix+quote+'_';
   }else{
    text=redact(row.spoken);
    if(!text.trim()||hasToolMarkup(text))throw new FishError('DEV_ERROR_NARRATION_INVALID');
    guard.text(text);
   }
  }catch(error){
   if(!isPromptNumberBlocked(error)&&codeOf(error)!=='DEV_ERROR_NARRATION_INVALID')throw error;
   if(neon){
    db.prepare("UPDATE notices SET state='failed' WHERE id=? AND state='ready'").run(row.id);
    console.warn('Development Neon notification blocked '+row.id);
    return true;
   }
   db.prepare("UPDATE notices SET narrate=1,spoken=NULL,state=? WHERE id=? AND state='ready'")
    .run(row.speech_attempts<3?'ready':'failed',row.id);
   if(row.speech_attempts>=3)console.warn('Development notification blocked '+row.id);
   return false;
  }
  const at=now();
  const claimed=db.prepare("UPDATE notices SET state='sending',attempt=?,spoken=? WHERE id=? AND state='ready'")
   .run(at,text,row.id);
  if(claimed.changes!==1)return false;
  try{await transport.send(target,text);}
  catch(error){
   const diagnostic=(error as {diagnostic?:{requestSent?:boolean}})?.diagnostic;
   if(diagnostic?.requestSent===false||['ONEBOT_NOT_CONNECTED','ONEBOT_BUSY'].includes(codeOf(error)))update('ready',at);
   // Uncertain writes stay in sending and are reconciled with QQ history.
   return false;
  }
  confirm(at,text);
  return true;
 };
 if(await send(row)&&row.id.startsWith('neon:')){
  const terminal=nextNotice(db,now(),'terminal:'+row.id.slice('neon:'.length));
  if(terminal)await send(terminal);
 }
}
