import {randomUUID} from 'node:crypto';
import {modelPayload,type BudgetedModel} from '../agent/model.js';
import {traceModel} from '../agent/model-trace.js';
import {validateToolArguments} from '../agent/shared-tools.js';
import {toolArgs,toolFailure} from '../agent/tool-feedback.js';
import {hasToolMarkup} from '../agent/tool-protocol.js';
import {personalityPrompt} from '../character.js';
import {conversationAllowed,type Config} from '../config.js';
import {diagnosticSafe,errorDiagnostic} from '../diagnostics.js';
import {makeDir,writeActivityLogAtomic} from '../paths.js';
import {knowledgeOrganizePrompt} from '../prompts.js';
import type {Store} from '../storage/db.js';
import {projectDay} from '../time.js';
import {codeOf,FishError,type ChatMessage,type ModelTool} from '../types.js';
import {holdKnowledgeIds,knowledgeSettings,knowledgeSnapshot,knowledgeTools,knowledgeVersion,scheduleKnowledgeRenumber,updateKnowledge} from './knowledge.js';

const dailyLimit=3,cooldownMs=30*60_000;
const finish:ModelTool={type:'function',function:{name:'finish_knowledge_organize',
 description:'完成整理。已有修改会保留，觉得没有适合调整的内容也可传空对象结束。',
 parameters:{type:'object',properties:{},additionalProperties:false}}};
const tools=[...knowledgeTools,finish];
type Claim={lock:string;conversation:string;initial:ReturnType<typeof knowledgeSnapshot>};
type State={last_version:number|null;last_run_at:number|null;lock:string|null;lease:number};
const stateRow=(store:Store)=>store.db.prepare('SELECT last_version,last_run_at,lock,lease FROM knowledge_organize_state WHERE id=1').get() as State|undefined;

export function knowledgeOrganizeStatus(store:Store,now=Date.now()){
 const day=projectDay(now),exists=store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='knowledge_organize_state'").get();
 const row=exists?stateRow(store):undefined;
 const runs=exists?Number(store.db.prepare('SELECT count FROM knowledge_organize_daily WHERE day=?').get(day)?.count??0):0;
 return {day,runs,dailyLimit,cooldownMs,lastVersion:row?.last_version??null,lastRunAt:row?.last_run_at??null,running:!!row?.lock&&row.lease>now};
}

export class KnowledgeOrganizeWorker{
 private timer?:NodeJS.Timeout;
 private active?:Promise<void>;
 private controller=new AbortController();
 private readonly now:()=>number;
 constructor(private root:string,private store:Store,private cfg:()=>Config,private model:Pick<BudgetedModel,'complete'>,
  private options:{now?:()=>number;owner?:()=>string|undefined}={}){
  this.now=options.now??Date.now;
  store.db.exec(`CREATE TABLE IF NOT EXISTS knowledge_organize_state(id INTEGER PRIMARY KEY CHECK(id=1),
   last_version INTEGER,lock TEXT,lease INTEGER NOT NULL DEFAULT 0,last_run_at INTEGER);
   CREATE TABLE IF NOT EXISTS knowledge_organize_daily(day TEXT PRIMARY KEY,count INTEGER NOT NULL);
   INSERT OR IGNORE INTO knowledge_organize_state(id) VALUES(1);`);
 }
 start(){
  if(this.timer)return;
  this.controller=new AbortController();
  this.timer=setInterval(()=>void this.tick().catch(error=>this.store.audit('knowledge-organize','',JSON.stringify(errorDiagnostic(error)))),60_000);
  this.timer.unref();
 }
 async stop(){clearInterval(this.timer);this.timer=undefined;this.controller.abort();await this.active?.catch(()=>{});}
 tick():Promise<void>{
  if(this.controller.signal.aborted)return Promise.resolve();
  return this.active??=this.run().finally(()=>{this.active=undefined;});
 }
 private conversation(){
  const config=this.cfg();
  if(!config.enabled)return;
  const privateUsers=[...new Set(config.privateUsers)];
  const admins=privateUsers.filter(user=>config.admins.includes(user));
  const owner=this.options.owner?.()||(privateUsers.length===1?privateUsers[0]:admins.length===1?admins[0]:undefined);
  if(owner&&config.privateUsers.includes(owner)&&conversationAllowed(config,'private:'+owner))return 'private:'+owner;
 }
 private claim():Claim|undefined{
  const conversation=this.conversation();
  if(!conversation||knowledgeSettings(this.root).remindThreshold===0)return;
  const now=this.now(),day=projectDay(now),initial=knowledgeSnapshot(this.root);
  if(!initial.needsOrganize)return;
  return this.store.transaction(()=>{
   const row=stateRow(this.store)!;
   if(row.lease>now||row.last_version!==null&&row.last_version>=initial.version||
    row.last_run_at!==null&&now-row.last_run_at<cooldownMs)return;
   const count=Number(this.store.db.prepare('SELECT count FROM knowledge_organize_daily WHERE day=?').get(day)?.count??0);
   if(count>=dailyLimit||knowledgeVersion(this.root)!==initial.version)return;
   const lock=randomUUID();
   this.store.db.prepare('UPDATE knowledge_organize_state SET last_version=?,lock=?,lease=?,last_run_at=? WHERE id=1')
    .run(initial.version,lock,now+120_000,now);
   this.store.db.prepare('INSERT INTO knowledge_organize_daily(day,count) VALUES(?,1) ON CONFLICT(day) DO UPDATE SET count=count+1').run(day);
   return {lock,conversation,initial};
  });
 }
 private async run(){
  const claim=this.claim();
  if(!claim)return;
  const {conversation,initial,lock}=claim,signal=AbortSignal.any([this.controller.signal,AbortSignal.timeout(90_000)]);
  const startedAt=this.now(),trace:unknown[]=[];
  const file='runtime/logs/daily-news/knowledge-organize-'+lock+'.json';
  let version=initial.version,state='running',finishedAt:number|undefined;
  const log=()=>writeActivityLogAtomic(this.root,file,JSON.stringify(diagnosticSafe({
   kind:'knowledge-organize',conversation,state,startedAt,finishedAt,initialVersion:initial.version,finishedVersion:version,trace,
  }),null,2));
  const guard=()=>{
   signal.throwIfAborted();
   if(this.conversation()!==conversation||!knowledgeSettings(this.root).remindThreshold)throw new FishError('KNOWLEDGE_ORGANIZE_DISABLED');
   const row=stateRow(this.store);
   if(row?.lock!==lock||row.lease<=this.now())throw new FishError('KNOWLEDGE_ORGANIZE_LEASE_LOST');
   if(knowledgeVersion(this.root)!==version)throw new FishError('KNOWLEDGE_CHANGED');
  };
  const release=holdKnowledgeIds(this.root);
  try{
   makeDir(this.root,'runtime/logs/daily-news');
   const messages:ChatMessage[]=[{role:'system',content:knowledgeOrganizePrompt(this.root)},
    {role:'user',content:JSON.stringify(diagnosticSafe({knowledge:{version,lines:initial.lines,tokens:initial.tokens,limit:initial.limit,remindThreshold:initial.remindThreshold}}))}];
   const persona:ChatMessage={role:'system',content:personalityPrompt(this.root)},seen=new Set<string>();
   for(let round=0;round<4;round++){
    guard();
    const config=this.cfg(),input=[...messages,persona],maxOutputTokens=Math.min(2048,config.maxOutputTokens);
    const options={tools,requireTool:true,signal,maxOutputTokens};
    const response=await traceModel(trace,log,modelPayload(config,input,maxOutputTokens,options),round,
     onReservation=>this.model.complete(conversation,'memory-review',input,{...options,onReservation}));
    guard();
    const calls=response.tool_calls;
    if(!calls?.length||response.finishReason==='length'){
     messages.push({role:'system',content:'请调用整理工具；可以用 finish_knowledge_organize 保留现状并结束。'});
     continue;
    }
    if(seen.size+calls.length>12)throw new FishError('KNOWLEDGE_ORGANIZE_TOOL_LIMIT');
    messages.push({role:'assistant',content:hasToolMarkup(response.text)?'':response.text,tool_calls:calls});
    for(const call of calls){
     const name=call.function.name;
     let result:unknown;
     try{
      if(seen.has(call.id))throw new FishError('DUPLICATE_TOOL_CALL');
      seen.add(call.id);
      const tool=tools.find(item=>item.function.name===name);
      if(!tool)throw new FishError('TOOL_NOT_ALLOWED');
      const args=toolArgs(call.function.arguments);validateToolArguments(tool,args);guard();
      if(name===finish.function.name){
       if(calls.length!==1)throw new FishError('INVALID_TOOL_ARGS');
       result={ok:true,version};trace.push({round,tool:name,callId:call.id,result});state='completed';return;
      }
      if(name==='get_knowledge')result=knowledgeSnapshot(this.root);
      else{
       if(args.version!==version)throw new FishError('KNOWLEDGE_CHANGED');
       const update=updateKnowledge(this.root,args);
       if(update.ok)version=update.version;
       result=update;
      }
     }catch(error){result=toolFailure(error,name);}
     trace.push({round,tool:name,callId:call.id,result});
     messages.push({role:'tool',tool_call_id:call.id,content:JSON.stringify(diagnosticSafe(result))});log();
    }
   }
   throw new FishError('KNOWLEDGE_ORGANIZE_INCOMPLETE');
  }catch(error){
   state=signal.aborted?'cancelled':'failed';
   trace.push({phase:'run',error:codeOf(error),diagnostic:errorDiagnostic(error)});
  }finally{
   try{
    this.store.db.prepare('UPDATE knowledge_organize_state SET last_version=?,lock=NULL,lease=0 WHERE id=1 AND lock=?').run(version,lock);
    finishedAt=this.now();log();
   }finally{
    release();
    void scheduleKnowledgeRenumber(this.root,version).then(result=>{
     if(result.ok&&result.renumbered)this.store.db.prepare('UPDATE knowledge_organize_state SET last_version=? WHERE id=1 AND last_version=? AND lock IS NULL')
      .run(result.version,version);
    }).catch(()=>{});
   }
  }
 }
}
