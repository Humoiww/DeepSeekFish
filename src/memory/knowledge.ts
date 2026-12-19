import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Tokenizer } from '@huggingface/tokenizers';
import { projectRoot } from '../config.js';
import { safePath,makeDir } from '../paths.js';
import { codeOf,FishError,type ModelTool } from '../types.js';
export const KNOWLEDGE_LIMIT=5000;
export const DEFAULT_KNOWLEDGE_REMIND_THRESHOLD=4000;
type KnowledgeSettings={limit:number;remindThreshold:number};
const defaults:KnowledgeSettings={limit:KNOWLEDGE_LIMIT,remindThreshold:DEFAULT_KNOWLEDGE_REMIND_THRESHOLD};
let tokenizer:Tokenizer|undefined;
export function knowledgeTokens(text:string):number{
  if(!text)return 0;
  if(!tokenizer){
    const root=projectRoot();
    tokenizer=new Tokenizer(JSON.parse(fs.readFileSync(safePath(root,'runtime/tools/tokenizer/tokenizer.json'),'utf8')),JSON.parse(fs.readFileSync(safePath(root,'runtime/tools/tokenizer/tokenizer_config.json'),'utf8')));
  }
  return tokenizer.encode(text,{add_special_tokens:false}).ids.length;
}
interface Line {id:number;text:string}
function snapshot(lines:Line[],version:number,{limit,remindThreshold}:KnowledgeSettings=defaults){
  const content=lines.map(line=>line.id+'. '+line.text).join('\n'),tokens=knowledgeTokens(content);
  return {version,lines,content,tokens,limit,remaining:limit-tokens,remindThreshold,needsOrganize:remindThreshold>0&&tokens>remindThreshold};
}
const exists=(db:DatabaseSync,table:string)=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
const linesOf=(db:DatabaseSync)=>db.prepare('SELECT id,text FROM knowledge ORDER BY id').all() as unknown as Line[];
const versionOf=(db:DatabaseSync)=>Number(db.prepare('SELECT version FROM knowledge_version').get()?.version??0);
const settingsOf=(db:DatabaseSync):KnowledgeSettings=>{
  const row=exists(db,'knowledge_settings')?db.prepare('SELECT token_limit,remind_threshold FROM knowledge_settings WHERE id=1').get():undefined;
  return row?{limit:Number(row.token_limit),remindThreshold:Number(row.remind_threshold)}:{...defaults};
};
const read=(db:DatabaseSync)=>snapshot(linesOf(db),versionOf(db),settingsOf(db));
function readOnly<T>(root:string,read:(db:DatabaseSync)=>T,fallback:()=>T):T{
  const file=safePath(root,'runtime/data/knowledge.sqlite');
  if(!fs.existsSync(file))return fallback();
  const db=new DatabaseSync(file,{readOnly:true});
  try{db.exec('PRAGMA busy_timeout=5000;BEGIN');return read(db);}finally{db.close();}
}
function openWrite(root:string){
  makeDir(root,'runtime/data');
  const file=safePath(root,'runtime/data/knowledge.sqlite'),db=new DatabaseSync(file);
  try{fs.chmodSync(file,0o600);db.exec('PRAGMA busy_timeout=5000;PRAGMA journal_mode=WAL');return db;}
  catch(error){db.close();throw error;}
}
function schema(db:DatabaseSync){
  db.exec(`CREATE TABLE IF NOT EXISTS knowledge(id INTEGER PRIMARY KEY AUTOINCREMENT,text TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS knowledge_version(version INTEGER NOT NULL);
    INSERT INTO knowledge_version SELECT 0 WHERE NOT EXISTS(SELECT 1 FROM knowledge_version);
    CREATE TABLE IF NOT EXISTS knowledge_settings(id INTEGER PRIMARY KEY CHECK(id=1),token_limit INTEGER NOT NULL,remind_threshold INTEGER NOT NULL);`);
  db.prepare('INSERT OR IGNORE INTO knowledge_settings VALUES(1,?,?)').run(defaults.limit,defaults.remindThreshold);
}
export function knowledgeSettings(root:string){return readOnly(root,settingsOf,()=>({...defaults}));}
export function knowledgeVersion(root:string){
  return readOnly(root,db=>exists(db,'knowledge_version')?versionOf(db):0,()=>0);
}
export function knowledgeSnapshot(root:string){
  return readOnly(root,db=>exists(db,'knowledge_version')?read(db):snapshot([],0,settingsOf(db)),()=>snapshot([],0));
}
export function saveKnowledgeSettings(root:string,input:unknown){
  if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(key=>key!=='limit'&&key!=='remindThreshold'))
    throw new FishError('KNOWLEDGE_SETTINGS_INVALID');
  const {limit,remindThreshold}=input as Partial<KnowledgeSettings>;
  if(typeof limit!=='number'||!Number.isSafeInteger(limit)||limit<1000||limit>20000||
    typeof remindThreshold!=='number'||!Number.isSafeInteger(remindThreshold)||remindThreshold<0||remindThreshold>limit)
    throw new FishError('KNOWLEDGE_SETTINGS_INVALID');
  const db=openWrite(root);
  try{
    db.exec('BEGIN IMMEDIATE');schema(db);
    db.prepare('UPDATE knowledge_settings SET token_limit=?,remind_threshold=? WHERE id=1').run(limit,remindThreshold);
    const result=read(db);db.exec('COMMIT');return result;
  }finally{db.close();}
}
export function knowledgePrompt(root:string){
  const s=knowledgeSnapshot(root),threshold=s.remindThreshold||'0（关闭）';
  return `知识库（${s.tokens}/${s.limit} token，版本 ${s.version}，整理提醒阈值 ${threshold}）\n`+
    '图片编号和作品归属查当前会话图库，不凭推测写入长期记忆。知识、偏好、约定和经验可用update_knowledge按条增删改，QQ回复也可附带memory一起保存。内容与取舍由你决定，维护过程不播报。\n'+
    (s.needsOrganize?'整理提醒：知识库用量已超过阈值。择机合并重复条目，删去过时细节，保留长期有用的记忆。\n':'')+(s.content||'（空）');
}
export function updateKnowledge(root:string,args:any){
  if(!args||!Number.isSafeInteger(args.version)||!Array.isArray(args.changes)||Object.keys(args).some(k=>!['version','changes'].includes(k)))throw new FishError('KNOWLEDGE_UPDATE_INVALID');
  const db=openWrite(root);
  try{
    db.exec('BEGIN IMMEDIATE');schema(db);
    const before=read(db);
    if(args.version!==before.version){db.exec('ROLLBACK');return {ok:false,error:'KNOWLEDGE_CHANGED',message:'知识库已更新，请按当前版本修改。',...before};}
    for(const c of args.changes){
      if(!c||!['add','replace','delete'].includes(c.action)||Object.keys(c).some(k=>!['action','id','text'].includes(k))||
        (c.action!=='delete'&&typeof c.text!=='string')||(c.action!=='add'&&(!Number.isSafeInteger(c.id)||c.id<1)))throw new FishError('KNOWLEDGE_UPDATE_INVALID');
      // Media references belong to one conversation. A guessed association must never
      // become a global instruction in other sessions. Existing unrelated edits are safe.
      if(c.action!=='delete'){
        const refs=(text:string):string[]=>text.normalize('NFKC').toLowerCase().match(/(?:\bmedia-[a-f0-9]{8,}|\bm[1-9]\d*\b)/g)??[];
        const prior=c.action==='replace'?before.lines.find(line=>line.id===c.id)?.text??'':'';
        if(/图|作品|素材|渲染|分镜|表情|图库|挥手|龙姐|动画|截图|media-/i.test(c.text)&&refs(c.text).some(id=>!refs(prior).includes(id))||
           refs(c.text).length&&/(?:\bm\d+\s*[=＝]|[=＝]\s*m\d+\b)/i.test(c.text)&&c.text!==prior){
          db.exec('ROLLBACK');
          return {ok:false,error:'KNOWLEDGE_PRIVATE_IMAGE_REF',message:'会话图片编号只保存在图库，不写入全局记忆。请去除编号，仅记录主人确认的偏好。',...before};
        }
      }
      if(c.action==='add')db.prepare('INSERT INTO knowledge(text) VALUES (?)').run(c.text);
      else if(c.action==='replace'){if(!db.prepare('UPDATE knowledge SET text=? WHERE id=?').run(c.text,c.id).changes)throw new FishError('KNOWLEDGE_LINE_MISSING');}
      else if(!db.prepare('DELETE FROM knowledge WHERE id=?').run(c.id).changes)throw new FishError('KNOWLEDGE_LINE_MISSING');
    }
    db.exec('UPDATE knowledge_version SET version=version+1');const after=read(db);
    if(after.tokens>after.limit){db.exec('ROLLBACK');return {ok:false,error:'KNOWLEDGE_TOO_LONG',message:'太长了，删几条或精简后再更新。',attemptedTokens:after.tokens,...before};}
    db.exec('COMMIT');return {ok:true,visibility:'background',next:'继续原来的聊天话题，不播报知识库维护。',...after};
  }catch(e){try{db.exec('ROLLBACK');}catch{}throw e;}finally{db.close();}
}

export function compactKnowledgeIds(root:string,expectedVersion?:number){
  const file=safePath(root,'runtime/data/knowledge.sqlite');
  if(!fs.existsSync(file))return {ok:true,renumbered:false,...snapshot([],0)};
  const db=new DatabaseSync(file);
  try{
    db.exec('PRAGMA busy_timeout=5000;BEGIN IMMEDIATE');
    if(!exists(db,'knowledge_version'))return {ok:true,renumbered:false,...snapshot([],0,settingsOf(db))};
    const version=versionOf(db),lines=linesOf(db),settings=settingsOf(db);
    if(expectedVersion!==undefined&&version!==expectedVersion||lines.every((line,index)=>line.id===index+1))
      return {ok:true,renumbered:false,...snapshot(lines,version,settings)};
    db.exec('DELETE FROM knowledge');
    const insert=db.prepare('INSERT INTO knowledge(id,text) VALUES(?,?)');
    for(const [index,line] of lines.entries()){
      line.id=index+1;
      insert.run(line.id,line.text);
    }
    db.exec("DELETE FROM sqlite_sequence WHERE name='knowledge';UPDATE knowledge_version SET version=version+1;");
    db.prepare("INSERT INTO sqlite_sequence(name,seq) VALUES('knowledge',?)").run(lines.length);
    const result=snapshot(lines,version+1,settings);
    db.exec('COMMIT');return {ok:true,renumbered:true,...result};
  }finally{db.close();}
}

type RenumberResult=ReturnType<typeof compactKnowledgeIds>|{ok:false;renumbered:false;error:string};
type RenumberJob={promise:Promise<RenumberResult>;resolve:(result:RenumberResult)=>void};
type RenumberQueue={holds:number;timer?:NodeJS.Immediate;jobs:Map<number,RenumberJob>};
const queues=new Map<string,RenumberQueue>();
function queueFor(root:string){
  const existing=queues.get(root);
  if(existing)return existing;
  const queue:RenumberQueue={holds:0,jobs:new Map()};queues.set(root,queue);return queue;
}
const renumberFailure=(error:unknown)=>({ok:false as const,renumbered:false as const,error:codeOf(error)});
function dispatchRenumber(root:string,queue:RenumberQueue){
  if(queue.holds||queue.timer)return;
  if(!queue.jobs.size){queues.delete(root);return;}
  queue.timer=setImmediate(()=>{
    queue.timer=undefined;
    if(queue.holds)return;
    for(const [version,job] of queue.jobs){
      try{job.resolve(compactKnowledgeIds(root,version));}catch(error){job.resolve(renumberFailure(error));}
    }
    queue.jobs.clear();queues.delete(root);
  }).unref();
}
/** Keep IDs stable while this process has active knowledge-capable turns. */
export function holdKnowledgeIds(root:string){
  const queue=queueFor(root);
  queue.holds++;
  let held=true;
  return ()=>{
    if(!held)return;
    held=false;queue.holds--;dispatchRenumber(root,queue);
  };
}
export function scheduleKnowledgeRenumber(root:string,expectedVersion?:number):Promise<RenumberResult>{
  let version:number;
  try{version=expectedVersion??knowledgeVersion(root);}catch(error){return Promise.resolve(renumberFailure(error));}
  const queue=queueFor(root),prior=queue.jobs.get(version);
  if(prior)return prior.promise;
  let resolve!:RenumberJob['resolve'];
  const promise=new Promise<RenumberResult>(done=>{resolve=done;});
  queue.jobs.set(version,{promise,resolve});dispatchRenumber(root,queue);return promise;
}
export const knowledgeUpdateParameters={type:'object',properties:{version:{type:'integer'},changes:{type:'array',items:{type:'object',properties:{action:{type:'string',enum:['add','replace','delete']},id:{type:'integer',description:'替换或删除的条目ID'},text:{type:'string',description:'添加或替换的内容'}},required:['action'],additionalProperties:false}}},required:['version','changes'],additionalProperties:false};
export const knowledgeTools:ModelTool[]=[
  {type:'function',function:{name:'get_knowledge',description:'读取自己的知识库和当前 token 数。',parameters:{type:'object',properties:{},additionalProperties:false}}},
  {type:'function',function:{name:'update_knowledge',description:'按条维护常驻长期知识库。使用当前版本和条目编号。图片编号及归属留在会话图库，只记录主人确认的偏好。token 上限见 get_knowledge 返回的 limit。',parameters:knowledgeUpdateParameters}},
];
