import {randomUUID} from 'node:crypto';
import type {Store} from '../storage/db.js';
import {FishError} from '../types.js';
import {jobIdPattern} from '../windows-workspace/protocol.js';
import type {singGenerateArgs,singGenerateResult} from '../windows-workspace/sing-protocol.js';

export type SongArgs=ReturnType<typeof singGenerateArgs>;
type Generated=Extract<ReturnType<typeof singGenerateResult>,{ok:true}>;
type QueueState='submitting'|'queued'|'leased'|'unknown';
export type AutoSendState='pending'|'sent'|'failed'|'unconfirmed';
export type Song={
 id:string;ref:string;owner:string;request_key:string;job_id:string|null;args_json:string;
 mode:SongArgs['mode'];engine:string|null;title:string;lyrics:string|null;style:string|null;
 status:QueueState|'syncing'|'ready'|'failed';stage:string|null;progress_json:string|null;
 duration_sec:number|null;audio_bytes:number|null;audio_sha256:string|null;local_path:string|null;
 peak_vram_mb:number|null;elapsed_sec:number|null;error_code:string|null;error_message:string|null;created_at:number;updated_at:number;
 auto_send_conversation:string|null;auto_send_state:AutoSendState|null;
};
export type DeliveryMode='voice'|'file';
export type SongDelivery={
 owner:string;song_id:string;conversation:string;context_id:string;state:'sending'|'sent'|'failed'|'unconfirmed';
 mode:DeliveryMode;fallback_reason:string|null;qq_message_id:string|null;error:string|null;
 updated_at:number;
};
const selectSong="SELECT 'S'||rowid AS ref,* FROM singing_songs";
const terminal="status NOT IN ('ready','failed')";
const waiting="status IN ('submitting','queued','leased','unknown')";
export const songReferencePattern=/^(?:[Ss][1-9]\d{0,18}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;
export const autoSendContext=(song:Song)=>'auto:'+song.id;

export class SingingStore{
 constructor(readonly store:Store,private now=Date.now){
  store.db.exec(`CREATE TABLE IF NOT EXISTS singing_songs(
   id TEXT PRIMARY KEY,owner TEXT NOT NULL,request_key TEXT NOT NULL,job_id TEXT,mode TEXT NOT NULL,engine TEXT,
   title TEXT NOT NULL,lyrics TEXT,style TEXT,args_json TEXT NOT NULL,status TEXT NOT NULL,stage TEXT,progress_json TEXT,
   source_song_id TEXT,source_audio_path TEXT,ref_audio_path TEXT,duration_sec REAL,audio_bytes INTEGER,audio_sha256 TEXT,
   local_path TEXT,peak_vram_mb REAL,elapsed_sec REAL,error_code TEXT,error_message TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
   auto_send_conversation TEXT,auto_send_state TEXT,
   UNIQUE(owner,request_key));
   CREATE INDEX IF NOT EXISTS singing_queue ON singing_songs(status,updated_at);
   CREATE TABLE IF NOT EXISTS singing_deliveries(
    owner TEXT NOT NULL,song_id TEXT NOT NULL,conversation TEXT NOT NULL,context_id TEXT NOT NULL,
    state TEXT NOT NULL,mode TEXT NOT NULL,fallback_reason TEXT,qq_message_id TEXT,error TEXT,updated_at INTEGER NOT NULL,
    PRIMARY KEY(owner,song_id,conversation,context_id));
   CREATE INDEX IF NOT EXISTS singing_uncertain_deliveries ON singing_deliveries(owner,song_id,conversation) WHERE state IN ('sending','unconfirmed');`);
  store.transaction(()=>{
   const columns=store.db.prepare('PRAGMA table_info(singing_songs)').all();
   for(const name of ['auto_send_conversation','auto_send_state']){
    if(!columns.some(column=>column.name===name))store.db.exec('ALTER TABLE singing_songs ADD COLUMN '+name+' TEXT');
   }
   store.db.exec(`CREATE INDEX IF NOT EXISTS singing_ready_to_send ON singing_songs(updated_at)
    WHERE status='ready' AND auto_send_state='pending';`);
  });
 }
 song(owner:string,id:string){
  return this.store.db.prepare(selectSong+' WHERE owner=? AND id=?').get(owner,id) as Song|undefined;
 }
 resolve(owner:string,ref:string){
  if(jobIdPattern.test(ref))return this.song(owner,ref.toLowerCase());
  if(!songReferencePattern.test(ref))throw new FishError('SING_SONG_ID_INVALID');
  const number=BigInt(ref.slice(1));
  if(number<=9223372036854775807n)return this.store.db.prepare(selectSong+' WHERE owner=? AND rowid=?').get(owner,number) as Song|undefined;
 }
 create(owner:string,key:string,build:(songId:string)=>SongArgs,autoSendConversation:string|null=null){
  return this.store.transaction(()=>{
   const old=this.store.db.prepare(selectSong+' WHERE owner=? AND request_key=?').get(owner,key) as Song|undefined;
   const args=build(old?.id??randomUUID()),encoded=JSON.stringify(args);
   if(old){
    if(old.args_json!==encoded)throw new FishError('SING_REQUEST_CONFLICT');
    // A retried submission keeps its original delivery decision, including legacy rows.
    return old;
   }
   const at=this.now();
   this.store.db.prepare(`INSERT INTO singing_songs(id,owner,request_key,mode,engine,title,lyrics,style,args_json,status,stage,
    source_song_id,source_audio_path,ref_audio_path,duration_sec,created_at,updated_at,auto_send_conversation,auto_send_state)
    VALUES(?,?,?,?,?,?,?,?,?,'submitting','submitting',?,?,?,?,?,?,?,?)`)
    .run(args.songId,owner,key,args.mode,args.engine??null,args.title,args.lyrics??null,args.style??null,encoded,
     args.sourceSongId??null,args.sourceAudioPath??null,args.refAudioPath??null,args.durationSec??null,at,at,
     autoSendConversation,autoSendConversation?'pending':null);
   return this.song(owner,args.songId)!;
  });
 }
 recent(owner:string){return this.store.db.prepare(selectSong+' WHERE owner=? ORDER BY created_at DESC,rowid DESC LIMIT 6').all(owner) as unknown as Song[];}
 pending(){
  return this.store.db.prepare(selectSong+` WHERE ${terminal} OR (status='ready' AND auto_send_state='pending')
   ORDER BY updated_at,rowid LIMIT 8`).all() as unknown as Song[];
 }
 settleAutoSend(song:Song,state:Exclude<AutoSendState,'pending'>){
  this.store.db.prepare(`UPDATE singing_songs SET auto_send_state=?,updated_at=? WHERE owner=? AND id=? AND status='ready'
   AND (auto_send_state='pending' OR auto_send_state='unconfirmed' AND ?='sent')`).run(state,this.now(),song.owner,song.id,state);
 }
 progress(song:Song,jobId:string,state:Exclude<QueueState,'submitting'>,stage:string,progress:object|null){
  this.store.db.prepare(`UPDATE singing_songs SET job_id=?,status=?,stage=?,progress_json=?,updated_at=? WHERE owner=? AND id=? AND ${waiting}`)
   .run(jobId,state,stage,progress?JSON.stringify(progress):null,this.now(),song.owner,song.id);
 }
 generated(song:Song,jobId:string,value:Generated){
  this.store.db.prepare(`UPDATE singing_songs SET job_id=?,engine=?,title=?,status='syncing',stage='syncing',progress_json=NULL,
   duration_sec=?,audio_bytes=?,audio_sha256=?,peak_vram_mb=?,elapsed_sec=?,updated_at=? WHERE owner=? AND id=? AND ${waiting}`)
   .run(jobId,value.engine,value.title,value.durationSec,value.totalBytes,value.audioSha256,value.peakVramMb,value.elapsedSec,this.now(),song.owner,song.id);
 }
 ready(song:Song,path:string){
  this.store.db.prepare("UPDATE singing_songs SET status='ready',stage='ready',local_path=?,updated_at=? WHERE owner=? AND id=? AND status='syncing'")
   .run(path,this.now(),song.owner,song.id);
 }
 failed(song:Song,code:string,message:string,jobId?:string){
  this.store.db.prepare(`UPDATE singing_songs SET status='failed',stage='failed',job_id=coalesce(job_id,?),error_code=?,error_message=?,updated_at=?,
   auto_send_state=CASE WHEN auto_send_state='pending' THEN 'failed' ELSE auto_send_state END
   WHERE owner=? AND id=? AND ${terminal}`).run(jobId??null,code,message,this.now(),song.owner,song.id);
 }
 deferred(song:Song){
  this.store.db.prepare(`UPDATE singing_songs SET updated_at=? WHERE owner=? AND id=? AND ${terminal}`).run(this.now(),song.owner,song.id);
 }
 delivery(song:Song,conversation:string,contextId:string){
  const auto=autoSendContext(song);
  return this.store.db.prepare(`SELECT * FROM singing_deliveries WHERE owner=:owner AND song_id=:song AND conversation=:conversation
   AND (context_id=:context OR state IN ('sending','unconfirmed') OR state='sent' AND (context_id=:auto OR :once=1))
   ORDER BY (state='sent' AND (context_id=:auto OR :once=1)) DESC,(context_id=:context) DESC,updated_at DESC LIMIT 1`)
   .get({owner:song.owner,song:song.id,conversation,context:contextId,auto,
    once:Number(song.auto_send_conversation===conversation||contextId===auto)}) as SongDelivery|undefined;
 }
 claimDelivery(song:Song,conversation:string,contextId:string,mode:DeliveryMode,fallbackReason:string|null){
  return this.store.transaction(()=>{
   const old=this.delivery(song,conversation,contextId);
   if(old)return old;
   this.store.db.prepare("INSERT INTO singing_deliveries VALUES(?,?,?,?,'sending',?,?,NULL,NULL,?)")
    .run(song.owner,song.id,conversation,contextId,mode,fallbackReason,this.now());
  });
 }
 updateDelivery(song:Song,conversation:string,contextId:string,state:SongDelivery['state'],mode:DeliveryMode,fallbackReason:string|null,messageId:string|null,error:string|null){
  this.store.db.prepare(`UPDATE singing_deliveries SET state=?,mode=?,fallback_reason=?,qq_message_id=?,error=?,updated_at=?
   WHERE owner=? AND song_id=? AND conversation=? AND context_id=? AND state='sending'`)
   .run(state,mode,fallbackReason,messageId,error,this.now(),song.owner,song.id,conversation,contextId);
  return this.delivery(song,conversation,contextId)!;
 }
}
