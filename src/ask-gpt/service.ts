import {createHash,randomUUID} from 'node:crypto';
import {PromptNumberGuard,privateQQNumbers} from '../agent/prompt-numbers.js';
import {dayKey} from '../budget/ledger.js';
import {conversationAllowed,type Config} from '../config.js';
import {ProviderError,diagnosticSafe} from '../diagnostics.js';
import {makeDir,writeActivityLogAtomic} from '../paths.js';
import type {Store} from '../storage/db.js';
import {FishError,codeOf} from '../types.js';
import {AskGptClient,askHints,efforts,fallbackModels,modelName,type AskAnswer,type AskClient,type AskEffort,type AskModels,type AskStatus} from './client.js';
import {TechNotes,askText,noteFiles,objectArgs,revisionPattern,safeAskText,type AskPrivacy} from './notes.js';

export type AskChannel='private'|'group'|'exploration'|'web';
export type AskTurn={calls:number};
const settingsKey='ask_gpt:settings';
const switches=['enabled','allowPrivate','allowGroup','allowExploration','allowWeb','autoSaveNote','cacheEnabled'] as const;
const limits={maxCallsPerTurn:[1,5],dailyLimit:[1,500],timeoutSec:[15,180],maxAnswerChars:[400,4000]} as const;
const channels={private:'allowPrivate',group:'allowGroup',exploration:'allowExploration',web:'allowWeb'} as const;
export type AskSettings=Record<(typeof switches)[number],boolean>&Record<keyof typeof limits,number>&{model:string;effort:AskEffort|'';customGuidance:string};
const defaults:AskSettings={enabled:true,allowPrivate:true,allowGroup:true,allowExploration:true,allowWeb:true,autoSaveNote:true,cacheEnabled:true,
 model:'',effort:'',maxCallsPerTurn:2,dailyLimit:100,timeoutSec:60,maxAnswerChars:1800,customGuidance:''};
const fingerprint=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const modelId=(value:unknown):value is string=>typeof value==='string'&&modelName.test(value)&&safeAskText(value)===value;

export function qqAskChannel(config:Config|undefined,conversation:string):AskChannel|undefined{
 if(!config?.enabled||!conversationAllowed(config,conversation))return;
 return conversation.startsWith('private:')?'private':'group';
}

type Access={channel:AskChannel;turn?:AskTurn;privacy?:AskPrivacy;signal?:AbortSignal;guard?:()=>void};
export class AskGptService{
 readonly notes:TechNotes;
 private pendingStatus?:Promise<AskStatus>;
 private client:AskClient;
 private now:()=>number;
 constructor(private readonly root:string,private readonly store:Store,private readonly cfg:()=>Config,
  options:{client?:AskClient;now?:()=>number}={}){
  this.client=options.client??new AskGptClient();
  this.now=options.now??Date.now;
  this.notes=new TechNotes(store);
  store.db.exec(`CREATE TABLE IF NOT EXISTS ask_gpt_cache(key TEXT PRIMARY KEY,value TEXT NOT NULL,created_at INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS ask_gpt_daily(day TEXT PRIMARY KEY,calls INTEGER NOT NULL);`);
 }
 settings():AskSettings{return {...defaults,...JSON.parse(this.store.getMeta(settingsKey)??'{}')};}
 allowed(channel:AskChannel|undefined){const s=this.settings();return channel!==undefined&&s.enabled&&s[channels[channel]];}
 private privacy(privacy?:AskPrivacy):AskPrivacy{
  const known=new PromptNumberGuard([],this.store,true,privateQQNumbers(this.cfg()));
  return {hideText:text=>known.hideText(privacy?.hideText(text)??text)};
 }
 saveSettings(input:unknown){
  const patch=objectArgs(input,Object.keys(defaults));
  return this.store.transaction(()=>{
   const s=this.settings();
   for(const key of switches){
    const value=patch[key];if(value===undefined)continue;
    if(typeof value!=='boolean')throw new FishError('INVALID_TOOL_ARGS');
    s[key]=value;
   }
   for(const key of Object.keys(limits) as (keyof typeof limits)[]){
    const value=patch[key];if(value===undefined)continue;
    const [min,max]=limits[key];
    if(typeof value!=='number'||!Number.isInteger(value)||value<min||value>max)throw new FishError('INVALID_TOOL_ARGS');
    s[key]=value;
   }
   if(patch.model!==undefined){
    if(patch.model!==''&&!modelId(patch.model))throw new FishError('INVALID_TOOL_ARGS');
    s.model=patch.model;
   }
   if(patch.effort!==undefined){
    if(patch.effort!==''&&!efforts.includes(patch.effort as AskEffort))throw new FishError('INVALID_TOOL_ARGS');
    s.effort=patch.effort as AskSettings['effort'];
   }
   if(patch.customGuidance!==undefined){
    if(typeof patch.customGuidance!=='string'||patch.customGuidance.length>600)throw new FishError('INVALID_TOOL_ARGS');
    s.customGuidance=safeAskText(patch.customGuidance,this.privacy()).slice(0,600);
   }
   this.store.setMeta(settingsKey,JSON.stringify(s));
   return s;
  });
 }
 private async brokerStatus(){
  if(!this.pendingStatus)this.pendingStatus=(async()=>{
   const value=await this.client.status();
   if(!value||typeof value.revision!=='string'||!revisionPattern.test(value.revision)||typeof value.available!=='boolean')
    throw new FishError('ASK_GPT_INVALID_RESULT');
   return value;
  })().finally(()=>{this.pendingStatus=undefined;});
  return this.pendingStatus;
 }
 private async current(){
  try{return await this.brokerStatus();}
  catch{return {available:false,revision:null};}
 }
 private used(day:string){return Number(this.store.db.prepare('SELECT calls FROM ask_gpt_daily WHERE day=?').get(day)?.calls??0);}
 async status(){
  const broker=await this.current(),day=dayKey(this.now());
  const cached=Number(this.store.db.prepare('SELECT count(*) AS n FROM ask_gpt_cache').get()?.n??0);
  return {settings:this.settings(),...broker,day,used:this.used(day),cached,...(!broker.available?{hint:askHints.ASK_GPT_BROKER_UNAVAILABLE}:{})};
 }
 async models():Promise<AskModels>{
  try{
   const result=await this.client.models();
   if(Array.isArray(result?.models)){
    const models=result.models.slice(0,100).filter(entry=>modelId(entry?.id)).map(entry=>({id:entry.id,label:
     typeof entry.label==='string'?safeAskText(entry.label,this.privacy()).slice(0,80)||entry.id:entry.id}));
    if(models.length)return {models,source:result.source==='codex'?'codex':'fallback'};
   }
  }catch{ /* Settings remain usable when the Broker is offline. */ }
  return {models:fallbackModels,source:'fallback'};
 }
 private check(access:Access){
  access.signal?.throwIfAborted();
  access.guard?.();
  if(!this.allowed(access.channel))throw new FishError('ASK_GPT_DISABLED');
 }
 async searchNotes(input:unknown,access?:Access){
  const current=await this.current();
  if(access)this.check(access);
  return this.notes.search(input,current.revision,this.privacy(access?.privacy));
 }
 async saveNote(input:unknown,access?:Access,update?:boolean){
  const fields=objectArgs(input,['id','topic','summary','details','files']);
  if(update===true&&fields.id===undefined||update===false&&fields.id!==undefined)throw new FishError('INVALID_TOOL_ARGS');
  const current=await this.current();
  if(access)this.check(access);
  const id=this.notes.save(fields,{revision:current.revision,source:'manual'},this.privacy(access?.privacy));
  return {ok:true,id};
 }
 deleteNote(input:unknown){return this.notes.delete(input);}
 clearCache(input:unknown){
  objectArgs(input,[]);
  return {ok:true,cleared:Number(this.store.db.prepare('DELETE FROM ask_gpt_cache').run().changes)};
 }
 private reserve(settings:AskSettings){
  this.store.transaction(()=>{
   const day=dayKey(this.now());
   if(this.used(day)>=settings.dailyLimit)throw new FishError('ASK_GPT_DAILY_LIMIT');
   this.store.db.prepare('INSERT INTO ask_gpt_daily(day,calls) VALUES(?,1) ON CONFLICT(day) DO UPDATE SET calls=calls+1').run(day);
  });
 }
 private answer(value:AskAnswer,max:number,privacy:AskPrivacy){
  if(!value||typeof value.revision!=='string'||!revisionPattern.test(value.revision)||
   !Number.isSafeInteger(value.elapsedMs)||value.elapsedMs<0)throw new FishError('ASK_GPT_INVALID_RESULT');
  try{
   const topic=askText(value.topic,160,privacy);
   const summary=askText(value.summary,800,privacy).slice(0,Math.floor(max/2));
   const details=askText(value.details,4000,privacy).slice(0,max-summary.length);
   return {topic,summary,details,files:noteFiles(value.files,privacy),model:modelId(value.model)?value.model:null,
    effort:efforts.includes(value.effort as AskEffort)?value.effort:null,revision:value.revision,elapsedMs:value.elapsedMs};
  }catch{throw new FishError('ASK_GPT_INVALID_RESULT');}
 }
 async ask(input:unknown,access:Access){
  const id=randomUUID(),startedAt=this.now(),privacy=this.privacy(access.privacy);
  let state='failed',question:string|undefined,topic:string|undefined,result:unknown;
  try{
   this.check(access);
   const s=this.settings();
   if(access.turn&&++access.turn.calls>s.maxCallsPerTurn)throw new FishError('ASK_GPT_TURN_LIMIT');
   const args=objectArgs(input,['question','topic','saveNote']);
   question=askText(args.question,2400,privacy);
   topic=args.topic===undefined?undefined:askText(args.topic,160,privacy);
   if(args.saveNote!==undefined&&typeof args.saveNote!=='boolean')throw new FishError('INVALID_TOOL_ARGS');
   const current=await this.current();
   this.check(access);
   if(!current.available||!current.revision)throw new FishError('ASK_GPT_BROKER_UNAVAILABLE');
   const normalized=question.toLowerCase().replace(/\s+/gu,' ');
   const answerKey=fingerprint(normalized);
   const key=(revision:string)=>fingerprint([revision,s.model,s.effort,normalized,topic,s.maxAnswerChars,s.customGuidance]);
   const cached=s.cacheEnabled?this.store.db.prepare('SELECT value FROM ask_gpt_cache WHERE key=?').get(key(current.revision)):undefined;
   let answer:AskAnswer;
   if(cached)answer=this.answer(JSON.parse(String(cached.value)),s.maxAnswerChars,privacy);
   else{
    this.reserve(this.settings());
    answer=this.answer(await this.client.ask({question,topic,model:s.model||undefined,effort:s.effort||undefined,
     timeoutMs:s.timeoutSec*1000,maxAnswerChars:s.maxAnswerChars,customGuidance:s.customGuidance||undefined},access.signal),s.maxAnswerChars,privacy);
    this.check(access);
   }
   const savedNoteId=this.store.transaction(()=>{
    if(!cached&&s.cacheEnabled&&this.settings().cacheEnabled){
     this.store.db.prepare('INSERT OR REPLACE INTO ask_gpt_cache(key,value,created_at) VALUES(?,?,?)')
      .run(key(answer.revision),JSON.stringify(answer),this.now());
     this.store.db.exec('DELETE FROM ask_gpt_cache WHERE key IN (SELECT key FROM ask_gpt_cache ORDER BY created_at DESC,rowid DESC LIMIT -1 OFFSET 500)');
    }
    if((args.saveNote??s.autoSaveNote)===true){
     const {topic,summary,details,files}=answer;
     return this.notes.save({topic,summary,details,files},{revision:answer.revision,source:'ask-gpt',model:answer.model??undefined,question,answerKey},privacy);
    }
   });
   state='completed';
   result={...answer,cached:!!cached,...(savedNoteId?{savedNoteId}:{})};
   return result as AskAnswer&{cached:boolean;savedNoteId?:string};
  }catch(error){
   const code=access.signal?.aborted?'ASK_GPT_TIMEOUT':codeOf(error),hint=askHints[code];
   result={error:code,...(hint?{hint}:{})};throw hint?new ProviderError(code,{hint}):error;
  }finally{
   try{
    makeDir(this.root,'runtime/logs/daily-news');
    writeActivityLogAtomic(this.root,'runtime/logs/daily-news/ask-gpt-'+id+'.json',JSON.stringify(diagnosticSafe({
     kind:'ask-gpt',channel:access.channel,startedAt,finishedAt:this.now(),state,trace:[{tool:'ask_gpt',arguments:{question,topic},result}],
    })));
   }catch{ /* Diagnostics must not discard a completed answer. */ }
  }
 }
}
