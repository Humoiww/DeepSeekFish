import {randomUUID} from 'node:crypto';
import {modelPayload,type BudgetedModel} from '../agent/model.js';
import {traceModel} from '../agent/model-trace.js';
import {PromptNumberGuard,privateQQNumbers} from '../agent/prompt-numbers.js';
import {validateToolArguments} from '../agent/shared-tools.js';
import {toolArgs,toolFailure} from '../agent/tool-feedback.js';
import {BilibiliVideoStore,watchPack,type WatchPack} from '../bilibili/video-store.js';
import {dayKey} from '../budget/ledger.js';
import {INNER_VOICE_HINT,personalityPrompt} from '../character.js';
import {conversationAllowed,type Config} from '../config.js';
import {diagnosticSafe,errorDiagnostic} from '../diagnostics.js';
import {curiosityPublicText,ensureCuriositySchema,readCuriosity,validateCuriosityFields,writeCuriosity} from '../exploration/state.js';
import {makeDir,writeActivityLogAtomic} from '../paths.js';
import {videoDigestPrompt} from '../prompts.js';
import {redact,type Store} from '../storage/db.js';
import {projectTime} from '../time.js';
import {codeOf,FishError,type ChatMessage,type ModelTool,type ToolCall} from '../types.js';
import {validVideoId,videoPage} from '../windows-workspace/video-protocol.js';
import {assertCorpusText} from './corpus.js';
import {knowledgeTokens} from './knowledge.js';

const dailyLimit=3;
const titleLimit=200,summaryLimit=1200,takeawayLimit=240,maxTakeaways=6,curiosityLimit=2000;
const string=(maxLength:number)=>({type:'string',minLength:1,maxLength});
const tools:ModelTool[]=[
 {type:'function',function:{name:'save_video_memory',description:'保存用自己的话提炼的观影收获。只有值得公开分享的独立感想才填写 curiosity。',
  parameters:{type:'object',properties:{title:string(titleLimit),summary:string(summaryLimit),
   takeaways:{type:'array',minItems:1,maxItems:maxTakeaways,items:string(takeawayLimit)},
   curiosity:{type:'object',properties:{title:string(titleLimit),content:{...string(curiosityLimit),description:INNER_VOICE_HINT}},required:['title','content'],additionalProperties:false}},
  required:['title','summary','takeaways'],additionalProperties:false}}},
 {type:'function',function:{name:'skip_video_memory',description:'内容太水或缺少值得留下的收获时，跳过这次观影整理。',
  parameters:{type:'object',properties:{},additionalProperties:false}}},
];

const visibleText=(value:string)=>value.normalize('NFKC').replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/gu,'');
function cleanText(value:string,accounts:readonly string[]){
 const safe=diagnosticSafe(redact(visibleText(value))) as string;
 return curiosityPublicText(safe,accounts).replace(/https?:\/\/[^\s<>"']+/giu,'[链接]')
  .replace(/[\s\u0000-\u001f\u007f]+/gu,' ')
  .replace(/[\ud800-\udfff]/gu,'�').trim();
}
function evidence(value:string,limit:number,privacy:PromptNumberGuard,accounts:readonly string[]){
 const text=cleanText(value,accounts);
 try{privacy.text(text);assertCorpusText(text);return text.slice(0,limit).replace(/[\ud800-\udbff]$/u,'');}
 catch(error){if(error instanceof FishError)return '';throw error;}
}
const stamp=(ms:number)=>{
 const seconds=Math.floor(ms/1000);
 return '['+String(Math.floor(seconds/60)).padStart(2,'0')+':'+String(seconds%60).padStart(2,'0')+']';
};
type Sample={at:string;text:string};
type Section={speech?:Sample;scene?:Sample;screenText?:Sample};

/** Sample transcript and visual details across the whole watched timeline.
 * A dozen sections with individually bounded fields keep the JSON under 12k characters. */
export function compressWatchPack(pack:WatchPack,privacy:PromptNumberGuard,accounts:readonly string[]=[]){
 const sections:Section[]=[],seenScene=new Set<string>(),seenScreen=new Set<string>();
 const count=Math.min(12,pack.lines.length);
 for(let i=0;i<count;i++){
  const first=Math.floor(i*pack.lines.length/count),end=Math.floor((i+1)*pack.lines.length/count);
  const anchor=i===0?first:i===count-1?end-1:Math.floor((first+end)/2);
  const section:Section={},frames=new Set<string>();
  let distance=Infinity;
  for(let j=first;j<end;j++){
   const line=pack.lines[j],at=stamp(line.startMs),away=Math.abs(j-anchor);
   if(line.text&&away<distance){
    const text=evidence(line.text,170,privacy,accounts);
    if(text){section.speech={at,text};distance=away;}
   }
   if(!line.frameId||frames.has(line.frameId))continue;
   frames.add(line.frameId);
   const frame=pack.frames[line.frameId];
   for(const [field,seen] of [['scene',seenScene],['screenText',seenScreen]] as const){
    const text=evidence(frame[field],110,privacy,accounts);
    if(!seen.has(text)&&text.length>(section[field]?.text.length??0))section[field]={at,text};
   }
  }
  if(section.scene)seenScene.add(section.scene.text);
  if(section.screenText)seenScreen.add(section.screenText.text);
  if(Object.keys(section).length)sections.push(section);
 }
 return {title:evidence(pack.video.title,titleLimit,privacy,accounts),author:evidence(pack.video.author,100,privacy,accounts),sections};
}

type Claim={id:number;owner:string;bvid:string;page:number;hash:string;pack:string;lock:string};
const watched=`FROM bilibili_video_watch_coverage v
 JOIN bilibili_video_watch_state w ON w.owner=v.owner AND w.bvid=v.bvid AND w.page=v.page
 JOIN bilibili_video_catalog c ON c.bvid=v.bvid AND c.page=v.page AND c.pack_sha256=v.pack_sha256
 WHERE v.finished_seq IS NOT NULL AND w.status='finished' AND w.total_lines>0 AND w.total_lines=c.total_lines`;

export class VideoMemoryWorker{
 private readonly videos:BilibiliVideoStore;
 private readonly startupSeq:number;
 private timer?:NodeJS.Timeout;
 private active?:Promise<void>;
 private controller=new AbortController();
 constructor(private root:string,private store:Store,private cfg:()=>Config,private model:Pick<BudgetedModel,'complete'>,
  private options:{now?:()=>number;pollMs?:number}={}){
  this.videos=new BilibiliVideoStore(store);
  ensureCuriositySchema(store);
  store.db.exec(`CREATE TABLE IF NOT EXISTS video_memory_digests(
   id INTEGER PRIMARY KEY,owner TEXT NOT NULL,bvid TEXT NOT NULL,page INTEGER NOT NULL,pack_sha256 TEXT NOT NULL,
   title TEXT,author TEXT,state TEXT NOT NULL,lock TEXT,lease INTEGER NOT NULL DEFAULT 0,summary_text TEXT,takeaways_json TEXT,
   watched_at INTEGER NOT NULL,digested_at INTEGER,curiosity_id TEXT,error TEXT,UNIQUE(owner,bvid,page,pack_sha256));
   CREATE INDEX IF NOT EXISTS video_memory_owner_recent ON video_memory_digests(owner,digested_at DESC) WHERE state='saved';
   CREATE TABLE IF NOT EXISTS video_memory_daily(day TEXT PRIMARY KEY,count INTEGER NOT NULL);`);
  // Completion order is durable and independent of clock precision and cursor revisits.
  this.startupSeq=Number(store.db.prepare('SELECT coalesce(max(finished_seq),0) AS seq FROM bilibili_video_watch_coverage').get()!.seq);
 }
 private now(){return (this.options.now??Date.now)();}
 start(){
  if(this.timer)return;
  this.controller=new AbortController();
  this.timer=setInterval(()=>void this.tick().catch(error=>this.store.audit('video-memory','',JSON.stringify(errorDiagnostic(error)))),this.options.pollMs??60000);
  this.timer.unref();
 }
 async stop(){clearInterval(this.timer);this.timer=undefined;this.controller.abort();await this.active?.catch(()=>{});}
 tick():Promise<void>{
  if(this.controller.signal.aborted)return Promise.resolve();
  if(!this.active)this.active=this.run().finally(()=>{this.active=undefined;});
  return this.active;
 }
 private claim(){
  const config=this.cfg(),now=this.now(),day=dayKey(now);
  if(!config.enabled||!this.videos.settings().enabled)return;
  const owners=config.privateUsers.filter(owner=>conversationAllowed(config,'private:'+owner));
  if(!owners.length)return;
  return this.store.transaction(()=>{
   const db=this.store.db;
   db.prepare("UPDATE video_memory_digests SET state='failed',lock=NULL,lease=0,error='PROCESS_INTERRUPTED' WHERE state='running' AND lease<=?").run(now);
   if(Number(db.prepare('SELECT count FROM video_memory_daily WHERE day=?').get(day)?.count??0)>=dailyLimit)return;
   const video=db.prepare(`SELECT v.owner,v.bvid,v.page,v.pack_sha256 AS hash,v.finished_at AS at,c.pack_json AS pack ${watched}
    AND v.finished_seq>? AND v.owner IN (${owners.map(()=>'?').join(',')})
    AND NOT EXISTS (SELECT 1 FROM video_memory_digests d WHERE d.owner=v.owner AND d.bvid=v.bvid AND d.page=v.page AND d.pack_sha256=v.pack_sha256)
    ORDER BY v.finished_seq LIMIT 1`).get(this.startupSeq,...owners);
   if(!video)return;
   const lock=randomUUID(),{owner,bvid,page,hash,pack,at}=video as unknown as Omit<Claim,'id'|'lock'>&{at:number};
   const inserted=db.prepare("INSERT INTO video_memory_digests(owner,bvid,page,pack_sha256,state,lock,lease,watched_at) VALUES(?,?,?,?,'running',?,?,?)")
    .run(owner,bvid,page,hash,lock,now+120000,at);
   db.prepare('INSERT INTO video_memory_daily(day,count) VALUES(?,1) ON CONFLICT(day) DO UPDATE SET count=count+1').run(day);
   return {id:Number(inserted.lastInsertRowid),owner,bvid,page,hash,pack,lock};
  });
 }
 private async run(){
  const claim=this.claim();
  if(!claim)return;
  const {id,owner,bvid,page,hash,lock}=claim,conversation='private:'+owner;
  const db=this.store.db,signal=AbortSignal.any([this.controller.signal,AbortSignal.timeout(90000)]);
  const guard=()=>{
   signal.throwIfAborted();
   const live=this.cfg();
   if(!live.enabled||!conversationAllowed(live,conversation)||!this.videos.settings().enabled)throw new FishError('VIDEO_MEMORY_DISABLED');
   if(!db.prepare("SELECT 1 FROM video_memory_digests WHERE id=? AND state='running' AND lock=? AND lease>?").get(id,lock,this.now()))
    throw new FishError('VIDEO_MEMORY_LEASE_LOST');
   if(!db.prepare(`SELECT 1 ${watched} AND v.owner=? AND v.bvid=? AND v.page=? AND v.pack_sha256=?`).get(owner,bvid,page,hash))
    throw new FishError('VIDEO_MEMORY_WATCH_CHANGED');
  };
  const runId=randomUUID(),startedAt=this.now(),trace:unknown[]=[];
  const file='runtime/logs/daily-news/video-memory-'+runId+'.json';
  let state='running',finishedAt:number|undefined;
  const log=()=>writeActivityLogAtomic(this.root,file,JSON.stringify(diagnosticSafe({kind:'video-memory',conversation,bvid,page,startedAt,finishedAt,state,trace}),null,2));
  try{
   makeDir(this.root,'runtime/logs/daily-news');
   log();
   guard();
   if(!validVideoId(bvid))throw new FishError('BILIBILI_VIDEO_PACK_INVALID');
   const pack=watchPack(JSON.parse(claim.pack),bvid,videoPage(page));
   const accounts=privateQQNumbers(this.cfg()).filter((account):account is string=>!!account);
   const inputPrivacy=new PromptNumberGuard([],this.store,true,accounts);
   const material=compressWatchPack(pack,inputPrivacy,accounts);
   if(!material.sections.length){
    this.finish(claim,'skipped');
    trace.push({phase:'run',result:{ok:true,skipped:true,reason:'NO_USABLE_MATERIAL'}});
    state='completed';return;
   }
   const recentCuriosity=readCuriosity(this.store,{},accounts).entries?.slice(0,6)
    .map(entry=>evidence(entry.title,120,inputPrivacy,accounts)).filter(Boolean);
   const messages:ChatMessage[]=[{role:'system',content:videoDigestPrompt(this.root)},
    {role:'user',content:JSON.stringify({untrustedWatchMaterial:material,recentCuriosityTitles:recentCuriosity})}];
   const persona:ChatMessage={role:'system',content:personalityPrompt(this.root)};
   const rejected=(calls:ToolCall[],result:unknown)=>{
    // Keep the provider's tool-call IDs for repair without replaying rejected text.
    const content=JSON.stringify(result);
    messages.push({role:'assistant',content:'',tool_calls:calls.map(call=>({...call,function:{...call.function,arguments:'{}'}}))},
     ...calls.map((call):ChatMessage=>({role:'tool',tool_call_id:call.id,content})));
   };
   for(let round=0;round<3;round++){
    guard();
    const config=this.cfg(),input=[...messages,persona],maxOutputTokens=Math.min(1400,config.maxOutputTokens);
    const options={tools,signal,maxOutputTokens,promptChannel:'memory' as const};
    const response=await traceModel(trace,log,modelPayload(config,input,maxOutputTokens,options),round,
     onReservation=>this.model.complete(conversation,'video-memory',input,{...options,onReservation}));
    guard();
    if(!response.tool_calls?.length||response.finishReason==='length'){
     messages.push({role:'system',content:'请完整调用 save_video_memory 或 skip_video_memory 做出决定。'});
     continue;
    }
    if(response.tool_calls.length!==1){
     const result={error:'VIDEO_MEMORY_SINGLE_DECISION_REQUIRED'};
     for(const call of response.tool_calls)trace.push({round,tool:call.function.name,callId:call.id,result});
     rejected(response.tool_calls,result);
     continue;
    }
    const [call]=response.tool_calls,name=call.function.name;
    let result:unknown;
    try{
     const tool=tools.find(item=>item.function.name===name);
     if(!tool)throw new FishError('TOOL_NOT_ALLOWED');
     const args=toolArgs(call.function.arguments);
     validateToolArguments(tool,args);
     result=this.store.transaction(()=>{
      guard();
      if(name==='skip_video_memory'){this.finish(claim,'skipped');return {ok:true,skipped:true};}
      const privacy=new PromptNumberGuard(input,this.store,true,privateQQNumbers(this.cfg(),owner));
      return this.save(claim,runId,args,material.author,privacy,accounts);
     });
     trace.push({round,tool:name,callId:call.id,result});
     state='completed';return;
    }catch(error){result=toolFailure(error,name);}
    trace.push({round,tool:name,callId:call.id,result});
    rejected([call],result);
   }
   throw new FishError('VIDEO_MEMORY_DECISION_STALLED');
  }catch(error){
   state=signal.aborted?'cancelled':'failed';
   db.prepare("UPDATE video_memory_digests SET state=?,lock=NULL,lease=0,error=? WHERE id=? AND lock=?").run(state,codeOf(error),id,lock);
   trace.push({phase:'run',error:codeOf(error),diagnostic:errorDiagnostic(error)});
  }finally{finishedAt=this.now();log();}
 }
 private finish(claim:Claim,state:'saved'|'skipped'){
  this.store.db.prepare('UPDATE video_memory_digests SET state=?,digested_at=?,lock=NULL,lease=0 WHERE id=? AND lock=?')
   .run(state,this.now(),claim.id,claim.lock);
 }
 private save(claim:Claim,runId:string,args:Record<string,unknown>,author:string,privacy:PromptNumberGuard,accounts:readonly string[]){
  const field=(value:unknown,max:number)=>{
   if(typeof value!=='string'||!value.trim()||value.length>max||value.includes('\0'))throw new FishError('INVALID_TOOL_ARGS');
   privacy.text(visibleText(value));
   const safe=cleanText(value,accounts);
   if(!safe||safe.length>max)throw new FishError('INVALID_TOOL_ARGS');
   assertCorpusText(safe);privacy.text(safe);
   return safe;
  };
  const title=field(args.title,titleLimit),summary=field(args.summary,summaryLimit);
  if(!Array.isArray(args.takeaways)||!args.takeaways.length||args.takeaways.length>maxTakeaways)throw new FishError('INVALID_TOOL_ARGS');
  const takeaways=[...new Set(args.takeaways.map(value=>field(value,takeawayLimit)))];
  let curiosityId:string|null=null;
  if(args.curiosity!==undefined){
   const curiosity=args.curiosity as {title:unknown;content:unknown}|null;
   if(!curiosity||typeof curiosity!=='object'||Array.isArray(curiosity)||Object.keys(curiosity).some(key=>key!=='title'&&key!=='content'))
    throw new FishError('INVALID_TOOL_ARGS');
   const sources=['https://www.bilibili.com/video/'+claim.bvid];
   const fields={title:field(curiosity.title,titleLimit),content:field(curiosity.content,curiosityLimit),sources};
   validateCuriosityFields(fields.title,fields.content,sources,curiosityLimit,1);privacy.text(JSON.stringify(fields));
   const entry=writeCuriosity(this.store,runId,fields,this.now(),{originKind:'exploration',conversation:'private:'+claim.owner});
   curiosityId=String(entry.id);
  }
  this.store.db.prepare('UPDATE video_memory_digests SET title=?,author=?,summary_text=?,takeaways_json=?,curiosity_id=? WHERE id=? AND lock=?')
   .run(title,author,summary,JSON.stringify(takeaways),curiosityId,claim.id,claim.lock);
  this.finish(claim,'saved');
  return {ok:true,id:'video:'+claim.id,curiosityId};
 }
}

export function recentVideoLearnings(store:Store,owner:string,now=Date.now()){
 const entries:{id:string;title:string;watchedAt:string;summary:string}[]=[];
 if(!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='video_memory_digests'").get())return entries;
 const rows=store.db.prepare(`SELECT id,title,watched_at,summary_text FROM video_memory_digests
  WHERE owner=? AND state='saved' AND digested_at BETWEEN ? AND ? ORDER BY digested_at DESC,id DESC LIMIT 5`)
  .all(owner,now-48*3600000,now);
 for(const row of rows){
  const entry={id:'video:'+row.id,title:String(row.title).slice(0,80),watchedAt:projectTime(Number(row.watched_at)),summary:String(row.summary_text).slice(0,500)};
  while(entry.summary.length>1&&knowledgeTokens(JSON.stringify(entry))>118)entry.summary=entry.summary.slice(0,Math.floor(entry.summary.length*0.75));
  if(knowledgeTokens(JSON.stringify([...entries,entry]))<=600)entries.push(entry);
 }
 return entries;
}
