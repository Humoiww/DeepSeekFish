import type {PromptNumberGuard} from '../agent/prompt-numbers.js';
import {diagnosticSafe} from '../diagnostics.js';
import {redactNurserySecrets} from '../nursery/client.js';
import {redact,type Store} from '../storage/db.js';
import {FishError} from '../types.js';
import {sourcePath} from './mirror.js';

export type AskPrivacy=Pick<PromptNumberGuard,'hideText'>;
export const revisionPattern=/^[a-f0-9]{12}$/;
const hostPath=/(?<![a-z0-9_./\\-])(?:[a-z]:[\\/]|\\\\|\/)[^\s"'\x60<>(){}\[\]，。；]+/giu;
const externalLink=/[a-z][a-z0-9+.-]*:\/\/[^\s"'\x60<>]+/giu;
export function safeAskText(text:string,privacy?:AskPrivacy){
 let value=text.normalize('NFKC').replace(/\p{Cf}/gu,'');
 for(let i=0;i<3;i++){
  const next=value.replace(/\\u([a-f0-9]{4})/gi,(_,hex:string)=>String.fromCharCode(parseInt(hex,16)))
   .replace(/(?:%[a-f0-9]{2})+/gi,match=>{try{return decodeURIComponent(match);}catch{return match;}});
  if(next===value)break;
  value=next.normalize('NFKC').replace(/\p{Cf}/gu,'');
 }
 value=redactNurserySecrets(value.replace(externalLink,'[外部网址已隐去]'));
 value=diagnosticSafe(redact(value));
 value=value.replace(hostPath,'[本机路径已隐去]')
  .replace(/\b(?:token|secret|authorization|BDUSS|STOKEN|sessionid)["']?\s*[=:]\s*[^\r\n]+/giu,'[凭据省略]');
 value=privacy?.hideText(value)??value;
 return diagnosticSafe(value.replace(/(?<!\d)(?:\d[ .()-]*){7,}\d(?!\d)|[0-9]{5,}/g,'[号码已隐去]')
  .replace(/[\p{Cf}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu,'')).trim() as string;
}

export function objectArgs(input:unknown,keys:readonly string[]){
 if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(key=>!keys.includes(key)))throw new FishError('INVALID_TOOL_ARGS');
 return input as Record<string,unknown>;
}
export function askText(input:unknown,max:number,privacy?:AskPrivacy){
 if(typeof input!=='string'||input.length>max||!input.trim())throw new FishError('INVALID_TOOL_ARGS');
 const value=safeAskText(input,privacy).slice(0,max);
 if(!value)throw new FishError('INVALID_TOOL_ARGS');
 return value;
}
export function noteFiles(input:unknown,privacy?:AskPrivacy){
 if(input===undefined)return [];
 if(!Array.isArray(input)||input.length>12||input.some(file=>!sourcePath(file)))throw new FishError('INVALID_TOOL_ARGS');
 return [...new Set<string>(input)].filter(file=>safeAskText(file,privacy)===file);
}

export type NoteContent={topic:string;summary:string;details:string;files:string[]};
export type NoteEvidence={revision:string|null;source:'manual'|'ask-gpt';model?:string;question?:string;answerKey?:string};
type Row={id:number;topic:string;summary:string;details:string;files_json:string;revision:string|null;source:NoteEvidence['source'];model:string|null;question:string|null;created_at:number;updated_at:number};

export class TechNotes{
 constructor(private readonly store:Store){
  store.db.exec(`CREATE TABLE IF NOT EXISTS tech_notes(
   id INTEGER PRIMARY KEY AUTOINCREMENT,topic TEXT NOT NULL,summary TEXT NOT NULL,details TEXT NOT NULL,files_json TEXT NOT NULL,
   revision TEXT,source TEXT NOT NULL,model TEXT,question TEXT,answer_key TEXT UNIQUE,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
   CREATE VIRTUAL TABLE IF NOT EXISTS tech_notes_fts USING fts5(topic,summary,details,files_json,content='tech_notes',content_rowid='id',tokenize='trigram');
   CREATE TRIGGER IF NOT EXISTS tech_notes_ai AFTER INSERT ON tech_notes BEGIN
    INSERT INTO tech_notes_fts(rowid,topic,summary,details,files_json) VALUES(new.id,new.topic,new.summary,new.details,new.files_json); END;
   CREATE TRIGGER IF NOT EXISTS tech_notes_ad AFTER DELETE ON tech_notes BEGIN
    INSERT INTO tech_notes_fts(tech_notes_fts,rowid,topic,summary,details,files_json) VALUES('delete',old.id,old.topic,old.summary,old.details,old.files_json); END;
   CREATE TRIGGER IF NOT EXISTS tech_notes_au AFTER UPDATE ON tech_notes BEGIN
    INSERT INTO tech_notes_fts(tech_notes_fts,rowid,topic,summary,details,files_json) VALUES('delete',old.id,old.topic,old.summary,old.details,old.files_json);
    INSERT INTO tech_notes_fts(rowid,topic,summary,details,files_json) VALUES(new.id,new.topic,new.summary,new.details,new.files_json); END;`);
 }
 private id(input:unknown){
  if(typeof input!=='string'||!/^T[1-9]\d{0,14}$/.test(input))throw new FishError('INVALID_TOOL_ARGS');
  return Number(input.slice(1));
 }
 private view(row:Row,revision:string|null,privacy?:AskPrivacy){
  return {id:'T'+row.id,topic:safeAskText(row.topic,privacy),summary:safeAskText(row.summary,privacy),details:safeAskText(row.details,privacy),
   files:noteFiles(JSON.parse(row.files_json),privacy),revision:row.revision,stale:revision===null?null:revision!==row.revision,source:row.source,
   model:row.model,question:row.question?safeAskText(row.question,privacy):null,createdAt:row.created_at,updatedAt:row.updated_at};
 }
 search(input:unknown,revision:string|null,privacy?:AskPrivacy){
  const {id,query,offset=0}=objectArgs(input,['id','query','offset']);
  if(id!==undefined){
   if(query!==undefined||offset!==0)throw new FishError('INVALID_TOOL_ARGS');
   const row=this.store.db.prepare('SELECT * FROM tech_notes WHERE id=?').get(this.id(id)) as Row|undefined;
   if(!row)throw new FishError('TECH_NOTE_NOT_FOUND');
   return {note:this.view(row,revision,privacy),revision};
  }
  if(typeof offset!=='number'||!Number.isSafeInteger(offset)||offset<0||offset>10000)throw new FishError('INVALID_TOOL_ARGS');
  const q=query===undefined||query===''?'':askText(query,160,privacy);
  const db=this.store.db;
  const rows=(q&&[...q].length>=3?
   db.prepare('SELECT n.* FROM tech_notes_fts JOIN tech_notes n ON n.id=tech_notes_fts.rowid WHERE tech_notes_fts MATCH ? ORDER BY rank,n.id DESC LIMIT 11 OFFSET ?').all('"'+q.replaceAll('"','""')+'"',offset):
   q?db.prepare('SELECT * FROM tech_notes WHERE instr(topic,?) OR instr(summary,?) OR instr(details,?) ORDER BY updated_at DESC,id DESC LIMIT 11 OFFSET ?').all(q,q,q,offset):
   db.prepare('SELECT * FROM tech_notes ORDER BY updated_at DESC,id DESC LIMIT 11 OFFSET ?').all(offset)) as unknown as Row[];
  return {notes:rows.slice(0,10).map(row=>{
   const {details,question,...note}=this.view(row,revision,privacy);
   return {...note,summary:note.summary.slice(0,400)};
  }),nextOffset:rows.length>10?offset+10:null,revision};
 }
 save(input:unknown,evidence:NoteEvidence,privacy?:AskPrivacy){
  const {id,topic,summary,details,files}=objectArgs(input,['id','topic','summary','details','files']);
  const content=[askText(topic,160,privacy),askText(summary,800,privacy),askText(details,4000,privacy),JSON.stringify(noteFiles(files,privacy))] as const;
  const db=this.store.db,now=Date.now();
  if(id!==undefined){
   const item=this.id(id);
   const result=db.prepare("UPDATE tech_notes SET topic=?,summary=?,details=?,files_json=?,revision=?,source='manual',model=NULL,question=NULL,answer_key=NULL,updated_at=? WHERE id=?")
    .run(...content,evidence.revision,now,item);
   if(!result.changes)throw new FishError('TECH_NOTE_NOT_FOUND');
   return 'T'+item;
  }
  const row=db.prepare(`INSERT INTO tech_notes(topic,summary,details,files_json,revision,source,model,question,answer_key,created_at,updated_at)
   VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(answer_key) DO UPDATE SET topic=excluded.topic,summary=excluded.summary,details=excluded.details,
   files_json=excluded.files_json,revision=excluded.revision,model=excluded.model,question=excluded.question,updated_at=excluded.updated_at RETURNING id`)
   .get(...content,evidence.revision,evidence.source,evidence.model??null,evidence.question??null,evidence.answerKey??null,now,now);
  return 'T'+row!.id;
 }
 delete(input:unknown){
  const {id}=objectArgs(input,['id']);
  if(!this.store.db.prepare('DELETE FROM tech_notes WHERE id=?').run(this.id(id)).changes)throw new FishError('TECH_NOTE_NOT_FOUND');
  return {ok:true};
 }
}
