import {FishError} from '../types.js';
import type {Store} from '../storage/db.js';
import {jobIdPattern,object,type JsonObject} from '../windows-workspace/protocol.js';
import {prepareDefaults,prepareOptions,validVideoId,uidPattern,frameIdPattern,type VideoFunction} from '../windows-workspace/video-protocol.js';

export const videoDefaults={
 enabled:true,explorationEnabled:true,allowAutoFollow:true,explorationDiscoveryMode:'mixed' as 'mixed'|'followed_first'|'popular_only',
 explorationKeywords:[] as string[],maxFollowedUps:30,maxActiveWatchingInPrompt:2,defaultWatchMode:'scene' as 'scene'|'line',
 maxSceneLines:4,maxSceneSec:25,...prepareDefaults,
};
export type VideoSettings=typeof videoDefaults;
const settingsKey='bilibili-video-settings';
const invalid=()=>new FishError('BILIBILI_VIDEO_SETTINGS_INVALID');
export function videoSettings(input:unknown):VideoSettings{
 if(!object(input)||Object.keys(input).some(key=>!Object.hasOwn(videoDefaults,key)))throw invalid();
 const value={...videoDefaults,...input};
 for(const key of ['enabled','explorationEnabled','allowAutoFollow'] as const)if(typeof value[key]!=='boolean')throw invalid();
 if(!['mixed','followed_first','popular_only'].includes(value.explorationDiscoveryMode)||!['scene','line'].includes(value.defaultWatchMode))throw invalid();
 if(!Array.isArray(value.explorationKeywords)||value.explorationKeywords.length>20||
    value.explorationKeywords.some(key=>typeof key!=='string'||!key.trim()||key.length>100||key.includes('\0')))throw invalid();
 for(const [key,min,max] of [['maxFollowedUps',1,200],['maxActiveWatchingInPrompt',0,5],['maxSceneLines',1,12],['maxSceneSec',5,90]] as const){
  if(!Number.isSafeInteger(value[key])||value[key]<min||value[key]>max)throw invalid();
 }
 try{prepareOptions(Object.fromEntries(Object.keys(prepareDefaults).map(key=>[key,value[key as keyof VideoSettings]])));}
 catch{throw invalid();}
 return {...value,explorationKeywords:value.explorationKeywords.map(keyword=>keyword.trim())};
}

const short=(value:unknown,max:number)=>typeof value==='string'?value.trim().slice(0,max):'';
const duration=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)&&value>=0?Math.floor(value):null;
const safeUrl=(value:unknown)=>{
 try{
  const url=new URL(typeof value==='string'?(value.startsWith('//')?'https:'+value:value):'');
  return ['https:','http:'].includes(url.protocol)&&!url.username&&!url.password&&url.href.length<=2048?url.href:null;
 }catch{return null;}
};

export function videoItem(input:unknown){
 if(!object(input)||!validVideoId(input.bvid))return;
 const {bvid}=input,author=object(input.author)?input.author:object(input.owner)?input.owner:undefined;
 const uid=String(input.uid??author?.uid??author?.mid??'');
 return {bvid,title:short(input.title,300),author:short(author?.name??input.author??input.up,150),
  uid:uidPattern.test(uid)?uid:null,durationSeconds:duration(input.durationSeconds??input.duration_seconds??input.duration),
  cover:safeUrl(input.cover??input.pic),description:short(input.description??input.desc,1500),url:'https://www.bilibili.com/video/'+bvid+'/'};
}
export type VideoItem=NonNullable<ReturnType<typeof videoItem>>;
export type VideoActor='fish'|'owner';
type WatchLine={startMs:number;endMs:number;frameId:string|null;text:string;type:'speech'|'silent';sameFrameAsPrev:boolean};
type Frame={scene:string;screenText:string};
type WatchedRange=[start:number,end:number];
export type WatchPack={video:VideoItem;page:number;lines:WatchLine[];frames:Record<string,Frame>;stats:JsonObject;models:JsonObject};
const packError=()=>new FishError('BILIBILI_VIDEO_PACK_INVALID');
function millis(value:unknown):value is number{return typeof value==='number'&&Number.isSafeInteger(value)&&value>=0&&value<=86_400_000;}
function readFrame(input:JsonObject):Frame{
 const scene=input.scene??input.description??input.sceneDescription??input.caption??'',ocr=input.screenText??input.screen_text??input.ocr??'';
 const screenText=Array.isArray(ocr)&&ocr.every(line=>typeof line==='string')?ocr.join('\n'):ocr;
 if(typeof scene!=='string'||scene.length>6000||typeof screenText!=='string'||screenText.length>4000)throw packError();
 return {scene,screenText};
}
export function watchPack(input:unknown,bvid:string,page:number):WatchPack{
 if(!object(input))throw packError();
 const metadata=object(input.video)?input.video:object(input.metadata)?input.metadata:input;
 const suppliedBvid=metadata.bvid??input.bvid,suppliedPage=metadata.page??input.page;
 if(suppliedBvid!==undefined&&suppliedBvid!==bvid||suppliedPage!==undefined&&suppliedPage!==page)throw packError();
 const video=videoItem({...metadata,bvid})!;
 const raw=input.lines??input.timeline??input.segments;
 if(!Array.isArray(raw)||raw.length<1||raw.length>30000)throw packError();
 const frames:Record<string,Frame>=Object.create(null);
 if(input.frames!==undefined){
  const entries=Array.isArray(input.frames)?input.frames.map(value=>[value?.frameId??value?.id,value]):object(input.frames)?Object.entries(input.frames):null;
  if(!entries||entries.length>30000)throw packError();
  for(const [id,frame] of entries){
   if(typeof id!=='string'||!frameIdPattern.test(id)||!object(frame)||Object.hasOwn(frames,id))throw packError();
   frames[id]=readFrame(frame);
  }
 }
 let previous:WatchLine|undefined;
 const lines=raw.map((source):WatchLine=>{
  if(!object(source))throw packError();
  const startMs=source.startMs??source.start_ms,endMs=source.endMs??source.end_ms;
  const frameId=source.frameId??source.frame_id??null;
  const text=source.text??source.asrText??source.asr_text??source.asr??'';
  if(!millis(startMs)||!millis(endMs)||endMs<startMs||previous&&startMs<previous.startMs||
     frameId!==null&&(typeof frameId!=='string'||!frameIdPattern.test(frameId))||typeof text!=='string'||text.length>4000)throw packError();
  if(frameId!==null&&!Object.hasOwn(frames,frameId)){
   if(!['scene','description','sceneDescription','caption','screenText','screen_text','ocr'].some(key=>Object.hasOwn(source,key)))throw packError();
   frames[frameId]=readFrame(source);
  }
  const line:WatchLine={startMs,endMs,frameId,text,type:text.trim()?'speech':'silent',
   sameFrameAsPrev:!!previous&&frameId!==null&&frameId===previous.frameId&&source.sameFrameAsPrev!==false&&source.same_frame_as_prev!==false};
  previous=line;
  return line;
 });
 const rawStats=object(input.stats)?input.stats:{},rawModels=object(input.models)?input.models:{};
 const stats:JsonObject={};
 for(const [key,aliases] of Object.entries({
  originalFrames:['originalFrames','rawFrames','original_frames','raw_frames','rawFrameCount','raw_frame_count'],
  uniqueFrames:['uniqueFrames','unique_frames','uniqueFrameCount','unique_frame_count'],
  cacheHits:['cacheHits','visionCacheHits','cache_hits','vision_cache_hits'],elapsedSec:['elapsedSec','elapsedSeconds','elapsed_sec','total_seconds'],
 })){
  const v=aliases.map(alias=>rawStats[alias]).find(value=>typeof value==='number'&&Number.isFinite(value)&&value>=0);
  if(v!==undefined)stats[key]=v;
 }
 if(stats.elapsedSec===undefined){
  const ms=[rawStats.elapsedMs,rawStats.elapsed_ms].find(value=>typeof value==='number'&&Number.isFinite(value)&&value>=0);
  if(typeof ms==='number')stats.elapsedSec=Math.round((ms/1000)*100)/100;
 }
 const models={asr:short(rawModels.asr??rawModels.asrModel??rawStats.asrModel??input.asrModel??input.asr_model,150)||null,
  vision:short(rawModels.vision??rawModels.visionModel??rawStats.visionModel??input.visionModel??input.vision_model,150)||null};
 return {video,page,lines,frames,stats,models};
}

export type VideoJob={jobId:string;ref:string;owner:string;bvid:string;page:number;status:string;stage:string|null;progress:JsonObject|null;
 errorCode:string|null;errorMessage:string|null;createdAt:number;updatedAt:number;functionName:VideoFunction;args:JsonObject;source:VideoActor;result:JsonObject|null};
type PrepareView={bvid:string;page:number;title:string|null;author:string|null;uid:string|null;durationSeconds:number|null;
 packSha256:string;preparedAt:number;totalLines:number;watchedLines:number};
type DiscoveredRow={bvid:string;title:string;author:string|null;durationSeconds:number|null;url:string;
 sourceMode:string;sourceQuery:string|null;discoveredAt:number;lastSeenAt:number;discoveredBy:VideoActor;page:number;
 totalLines:number|null;watchedLines:number;preparedAt:number|null;jobId:string|null;jobStatus:string|null;stage:string|null;
 progress:string|null;error:string|null;message:string|null};
type Follow={uid:string;name:string;reason:string;source:VideoActor;followedAt:number;unfollowedAt:number|null;active:number};

export class BilibiliVideoStore{
 constructor(readonly store:Store,private now=Date.now){
  store.db.exec(`
   CREATE TABLE IF NOT EXISTS bilibili_discovered_videos(bvid TEXT PRIMARY KEY,title TEXT,author TEXT,uid TEXT,duration_seconds INTEGER,
    cover TEXT,description TEXT,url TEXT,source_mode TEXT,source_query TEXT,discovered_by TEXT,discovered_at INTEGER,last_seen_at INTEGER);
   CREATE INDEX IF NOT EXISTS bilibili_discovery_time ON bilibili_discovered_videos(last_seen_at DESC);
   CREATE TABLE IF NOT EXISTS bilibili_followed_ups(uid TEXT PRIMARY KEY,name TEXT,reason TEXT,source TEXT NOT NULL,followed_at INTEGER NOT NULL,unfollowed_at INTEGER,active INTEGER NOT NULL DEFAULT 1);
   CREATE TABLE IF NOT EXISTS bilibili_video_catalog(bvid TEXT NOT NULL,page INTEGER NOT NULL DEFAULT 1,title TEXT,author TEXT,uid TEXT,duration_seconds INTEGER,
    pack_sha256 TEXT,pack_json TEXT NOT NULL,stats_json TEXT,prepared_at INTEGER NOT NULL,total_lines INTEGER NOT NULL,PRIMARY KEY(bvid,page));
   CREATE TABLE IF NOT EXISTS bilibili_video_watch_state(owner TEXT NOT NULL,bvid TEXT NOT NULL,page INTEGER NOT NULL DEFAULT 1,
    cursor_line INTEGER NOT NULL DEFAULT 0,total_lines INTEGER NOT NULL DEFAULT 0,status TEXT NOT NULL,last_watched_at INTEGER NOT NULL,PRIMARY KEY(owner,bvid,page));
   CREATE TABLE IF NOT EXISTS bilibili_video_watch_coverage(owner TEXT NOT NULL,bvid TEXT NOT NULL,page INTEGER NOT NULL,
    pack_sha256 TEXT NOT NULL,ranges_json TEXT NOT NULL,finished_seq INTEGER UNIQUE,finished_at INTEGER,
    PRIMARY KEY(owner,bvid,page,pack_sha256));
   CREATE TABLE IF NOT EXISTS bilibili_video_jobs(job_id TEXT PRIMARY KEY,owner TEXT NOT NULL,bvid TEXT NOT NULL,page INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL,stage TEXT,progress_json TEXT,error_code TEXT,error_message TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
    function_name TEXT NOT NULL,args_json TEXT NOT NULL,source TEXT NOT NULL,result_json TEXT);
   CREATE INDEX IF NOT EXISTS bilibili_video_jobs_target ON bilibili_video_jobs(owner,bvid,page,created_at DESC);
  `);
 }
 settings(){return videoSettings(JSON.parse(this.store.getMeta(settingsKey)??'{}'));}
 save(input:unknown){
  const settings=videoSettings(input);
  this.store.setMeta(settingsKey,JSON.stringify(settings));
  return settings;
 }
 discovered(input:unknown[],mode:string,query:string|null,source:VideoActor){
  const at=this.now(),items=new Map<string,VideoItem>();
  for(const raw of input){const item=videoItem(raw);if(item&&!items.has(item.bvid))items.set(item.bvid,item);}
  const upsert=this.store.db.prepare(`INSERT INTO bilibili_discovered_videos VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(bvid) DO UPDATE SET
   title=coalesce(nullif(excluded.title,''),title), author=coalesce(nullif(excluded.author,''),author),uid=coalesce(excluded.uid,uid),
   duration_seconds=coalesce(excluded.duration_seconds,duration_seconds),cover=coalesce(excluded.cover,cover),
   description=coalesce(nullif(excluded.description,''),description),last_seen_at=excluded.last_seen_at`);
  this.store.transaction(()=>{
   for(const item of items.values())upsert.run(item.bvid,item.title,item.author,item.uid,item.durationSeconds,item.cover,item.description,item.url,mode,query,source,at,at);
  });
  return [...items.values()];
 }
 follows():Follow[]{
  return this.store.db.prepare(`SELECT uid,name,reason,source,followed_at AS followedAt,unfollowed_at AS unfollowedAt,active
   FROM bilibili_followed_ups ORDER BY active DESC,followed_at DESC,uid`).all() as unknown as Follow[];
 }
 follow(action:'follow'|'unfollow',uid:string,name:string|undefined,reason:string|undefined,source:VideoActor){
  return this.store.transaction(()=>{
   const settings=this.settings();
   if(source==='fish'&&!settings.allowAutoFollow)throw new FishError('BILIBILI_VIDEO_AUTO_FOLLOW_DISABLED');
   const old=this.store.db.prepare('SELECT uid,name,reason,active FROM bilibili_followed_ups WHERE uid=?').get(uid) as Follow|undefined;
   if(action==='unfollow'){
    if(!old)throw new FishError('BILIBILI_VIDEO_FOLLOW_NOT_FOUND');
    if(old.active)this.store.db.prepare('UPDATE bilibili_followed_ups SET active=0,unfollowed_at=? WHERE uid=?').run(this.now(),uid);
   }else if(!old?.active||name!==undefined||reason!==undefined){
    if(!old?.active&&Number(this.store.db.prepare('SELECT count(*) AS n FROM bilibili_followed_ups WHERE active=1').get()?.n)>=settings.maxFollowedUps)
     throw new FishError('BILIBILI_VIDEO_FOLLOW_LIMIT');
    if(old?.active)this.store.db.prepare('UPDATE bilibili_followed_ups SET name=?,reason=? WHERE uid=?')
     .run(name??old.name,reason??old.reason,uid);
    else this.store.db.prepare(`INSERT INTO bilibili_followed_ups VALUES(?,?,?,?,?,NULL,1) ON CONFLICT(uid) DO UPDATE SET
      name=excluded.name,reason=excluded.reason,source=excluded.source,followed_at=excluded.followed_at,unfollowed_at=NULL,active=1`)
     .run(uid,name??old?.name??'',reason??old?.reason??'',source,this.now());
   }
   return this.follows().find(row=>row.uid===uid)!;
  });
 }
 private jobColumns=`job_id AS jobId,'J'||rowid AS ref,owner,bvid,page,status,stage,progress_json AS progress,error_code AS errorCode,error_message AS errorMessage,
  created_at AS createdAt,updated_at AS updatedAt,function_name AS functionName,args_json AS args,source,result_json AS result`;
 private decodeJob(row:unknown):VideoJob|undefined{
  if(!row)return;
  const value=row as VideoJob;
  return {...value,progress:value.progress===null?null:JSON.parse(String(value.progress)),args:JSON.parse(String(value.args)),result:value.result===null?null:JSON.parse(String(value.result))};
 }
 job(owner:string,id:string){
  return this.decodeJob(this.store.db.prepare('SELECT '+this.jobColumns+' FROM bilibili_video_jobs WHERE owner=? AND job_id=?').get(owner,id));
 }
 resolveJobId(owner:string,ref:string){
  if(jobIdPattern.test(ref))return this.job(owner,ref.toLowerCase());
  const short=/^[Jj]([1-9]\d{0,18})$/.exec(ref);
  const sql='SELECT '+this.jobColumns+' FROM bilibili_video_jobs WHERE owner=? AND ';
  if(short){
   const rowid=BigInt(short[1]);
   if(rowid<=9223372036854775807n)return this.decodeJob(this.store.db.prepare(sql+'rowid=?').get(owner,rowid));
  }else if(/^[a-f0-9]{8}[a-f0-9-]{0,27}$/i.test(ref)){
   const matches=this.store.db.prepare(sql+'lower(job_id) GLOB ? LIMIT 2').all(owner,ref.toLowerCase()+'*');
   if(matches.length>1)throw new FishError('BILIBILI_VIDEO_JOB_AMBIGUOUS');
   return this.decodeJob(matches[0]);
  }
 }
 latestVideoJob(owner:string,bvid:string,page?:number){
  return this.decodeJob(this.store.db.prepare('SELECT '+this.jobColumns+` FROM bilibili_video_jobs
   WHERE owner=? AND bvid=? AND (? IS NULL OR page=?)
   ORDER BY (function_name='video.prepare') DESC,created_at DESC,rowid DESC LIMIT 1`).get(owner,bvid,page??null,page??null));
 }
 activePrepare(owner:string,bvid:string,page:number){
  return this.decodeJob(this.store.db.prepare('SELECT '+this.jobColumns+` FROM bilibili_video_jobs WHERE owner=? AND bvid=? AND page=?
   AND function_name='video.prepare' AND status IN ('queued','leased','unknown','syncing') ORDER BY created_at DESC LIMIT 1`).get(owner,bvid,page));
 }
 pending(owner?:string){
  const clause=owner?' AND owner=?':'';
  return this.store.db.prepare('SELECT '+this.jobColumns+` FROM bilibili_video_jobs WHERE status IN ('queued','leased','unknown','syncing')
   ${clause} ORDER BY updated_at,created_at LIMIT 6`).all(...(owner?[owner]:[])).map(row=>this.decodeJob(row)!);
 }
 addJob(id:string,owner:string,name:VideoFunction,args:JsonObject,source:VideoActor){
  const at=this.now();
  this.store.db.prepare(`INSERT OR IGNORE INTO bilibili_video_jobs VALUES(?,?,?,?,'queued',NULL,NULL,NULL,NULL,?,?,?,?,?,NULL)`)
   .run(id,owner,String(args.bvid??''),Number(args.page??1),at,at,name,JSON.stringify(args),source);
 }
 resolveJob(id:string,result:JsonObject){
  this.store.db.prepare(`UPDATE bilibili_video_jobs SET status='ready',stage='ready',result_json=?,updated_at=? WHERE job_id=?
   AND status NOT IN ('ready','failed')`).run(JSON.stringify(result),this.now(),id);
 }
 updateJob(id:string,status:string,stage:string|null,progress:JsonObject|null,errorCode:string|null=null,errorMessage:string|null=null){
  this.store.db.prepare(`UPDATE bilibili_video_jobs SET status=?,stage=?,progress_json=?,error_code=?,error_message=?,updated_at=? WHERE job_id=?
   AND status NOT IN ('ready','failed')`).run(status,stage,progress?JSON.stringify(progress):null,errorCode,errorMessage,this.now(),id);
 }
 savePack(pack:WatchPack,hash:string,job:VideoJob){
  const {video,page,lines}=pack,at=this.now();
  this.store.transaction(()=>{
   const old=this.store.db.prepare('SELECT pack_sha256 FROM bilibili_video_catalog WHERE bvid=? AND page=?').get(video.bvid,page);
   if(old?.pack_sha256!==hash){
    this.store.db.prepare(`INSERT OR REPLACE INTO bilibili_video_catalog VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
     .run(video.bvid,page,video.title,video.author,video.uid,video.durationSeconds,hash,JSON.stringify(pack),JSON.stringify(pack.stats),at,lines.length);
    this.store.db.prepare(`UPDATE bilibili_video_watch_state SET cursor_line=min(cursor_line,?),total_lines=?,
     status=CASE WHEN cursor_line>=? THEN 'finished' ELSE 'watching' END WHERE bvid=? AND page=?`)
     .run(lines.length,lines.length,lines.length,video.bvid,page);
   }
   this.updateJob(job.jobId,'ready','ready',null);
  });
  this.discovered([video],job.source==='owner'?'owner':'prepare',null,job.source);
 }
 catalog(owner:string,bvid:string,page:number){
  return this.store.db.prepare(`SELECT c.bvid,c.page,c.title,c.author,c.uid,c.duration_seconds AS durationSeconds,c.pack_sha256 AS packSha256,
   c.prepared_at AS preparedAt,c.total_lines AS totalLines,coalesce(w.cursor_line,0) AS watchedLines
   FROM bilibili_video_catalog c LEFT JOIN bilibili_video_watch_state w ON w.owner=? AND w.bvid=c.bvid AND w.page=c.page
   WHERE c.bvid=? AND c.page=?`).get(owner,bvid,page) as PrepareView|undefined;
 }
 catalogForVideo(owner:string,bvid:string){
  const row=this.store.db.prepare(`SELECT page FROM bilibili_video_catalog WHERE bvid=?
   ORDER BY (page=1) DESC,prepared_at DESC,page LIMIT 1`).get(bvid);
  if(row)return this.catalog(owner,bvid,Number(row.page));
 }
 private pack(bvid:string,page:number):WatchPack|undefined{
  const row=this.store.db.prepare('SELECT pack_json FROM bilibili_video_catalog WHERE bvid=? AND page=?').get(bvid,page);
  return row?JSON.parse(String(row.pack_json)):undefined;
 }
 private recordCoverage(owner:string,bvid:string,page:number,hash:string,start:number,end:number,total:number,at:number){
  const key=[owner,bvid,page,hash] as const;
  const previous=this.store.db.prepare('SELECT ranges_json,finished_seq FROM bilibili_video_watch_coverage WHERE owner=? AND bvid=? AND page=? AND pack_sha256=?').get(...key);
  if(previous?.finished_seq!=null||start===end&&!previous)return;
  const ranges:WatchedRange[]=previous?JSON.parse(String(previous.ranges_json)):[];
  if(start<end)ranges.push([start,end]);
  const merged:WatchedRange[]=[];
  for(const [from,to] of ranges.sort((a,b)=>a[0]-b[0])){
   const last=merged.at(-1);
   if(last&&from<=last[1])last[1]=Math.max(last[1],to);
   else merged.push([from,to]);
  }
  // The playback cursor can jump. A digest needs actual coverage of this pack.
  const complete=end===total&&merged.length===1&&merged[0][0]===0&&merged[0][1]===total;
  const sequence=complete?Number(this.store.db.prepare('SELECT coalesce(max(finished_seq),0)+1 AS next FROM bilibili_video_watch_coverage').get()!.next):null;
  this.store.db.prepare(`INSERT INTO bilibili_video_watch_coverage(owner,bvid,page,pack_sha256,ranges_json,finished_seq,finished_at) VALUES(?,?,?,?,?,?,?)
   ON CONFLICT(owner,bvid,page,pack_sha256) DO UPDATE SET ranges_json=excluded.ranges_json,finished_seq=excluded.finished_seq,finished_at=excluded.finished_at`)
   .run(...key,JSON.stringify(merged),sequence,complete?at:null);
 }
 watchNext(owner:string,bvid:string,page:number,mode?:'scene'|'line',jumpToSec?:number){
  return this.store.transaction(()=>{
   const pack=this.pack(bvid,page);
   if(!pack)throw new FishError('BILIBILI_VIDEO_NOT_PREPARED');
   const settings=this.settings(),kind=mode??settings.defaultWatchMode,catalog=this.catalog(owner,bvid,page)!;
   const totalLines=pack.lines.length;
   let start=jumpToSec===undefined?catalog.watchedLines:pack.lines.findIndex(line=>line.endMs>jumpToSec*1000||line.startMs>=jumpToSec*1000);
   if(start<0)start=totalLines;
   let end=start,endMs=0;
   const first=pack.lines[start];
   if(first){
    end++;
    endMs=first.endMs;
    while(kind==='scene'&&end<totalLines&&end-start<settings.maxSceneLines){
     const next=pack.lines[end];
     const nextEnd=Math.max(endMs,next.endMs);
     if(nextEnd-first.startMs>settings.maxSceneSec*1000||
        endMs-first.startMs>=12_000&&next.frameId!==pack.lines[end-1].frameId)break;
     endMs=nextEnd;
     end++;
    }
   }
   const finished=end>=totalLines,at=this.now();
   this.store.db.prepare(`INSERT INTO bilibili_video_watch_state VALUES(?,?,?,?,?,?,?) ON CONFLICT(owner,bvid,page) DO UPDATE SET
    cursor_line=excluded.cursor_line,total_lines=excluded.total_lines,status=excluded.status,last_watched_at=excluded.last_watched_at`)
    .run(owner,bvid,page,end,totalLines,finished?'finished':'watching',at);
   if(catalog.packSha256)this.recordCoverage(owner,bvid,page,catalog.packSha256,start,end,totalLines,at);
   const sameFrameAsPrev=!!first&&start>0&&start===catalog.watchedLines&&first.sameFrameAsPrev&&jumpToSec===undefined;
   const lines=pack.lines.slice(start,end);
   const frames=new Map<string,Frame&{frameId:string;startSec:number}>();
   for(const line of lines){
    const id=line.frameId;
    if(id&&!frames.has(id)&&pack.frames[id])frames.set(id,{frameId:id,startSec:line.startMs/1000,...pack.frames[id]});
   }
   const single=frames.size===1?frames.values().next().value:undefined;
   const reusedFirstFrame=sameFrameAsPrev?first.frameId:null;
   const singleNewFrame=single?.frameId!==reusedFirstFrame?single:undefined;
   return {bvid,page,title:catalog.title??pack.video.title,mode:kind,
    paceHint:finished?undefined:'想吐槽的话，可以在下一轮动作的同一条回复里，用第一人称带一句刚看到的感受。随时可以留个断点，下次探索接着看。',
    startSec:first?first.startMs/1000:undefined,endSec:first?endMs/1000:undefined,
    watchedLines:end,totalLines,progressPercent:Math.round(100*end/totalLines),finished,
    lines:lines.map(({text,type,startMs,endMs,frameId})=>({text,type,startSec:startMs/1000,endSec:endMs/1000,
     ...(kind==='scene'?{frameId}:{})})),
    frames:kind==='scene'?[...frames.values()].filter(frame=>frame.frameId!==reusedFirstFrame):undefined,
    frameId:frames.size<=1?single?.frameId??first?.frameId:undefined,
    sameFrameAsPrev:first&&frames.size<=1?sameFrameAsPrev:undefined,
    scene:singleNewFrame?.scene,screenText:singleNewFrame?.screenText};
  });
 }
 timeline(owner:string,bvid:string,page:number,offset:number){
  const pack=this.pack(bvid,page),catalog=this.catalog(owner,bvid,page);
  if(!pack||!catalog)throw new FishError('BILIBILI_VIDEO_NOT_PREPARED');
  const lines=pack.lines.slice(offset,offset+30).map((line,index)=>({
   ...line,index:offset+index,...(line.frameId?pack.frames[line.frameId]:undefined),
  }));
  return {...catalog,stats:pack.stats,models:pack.models,lines,nextOffset:offset+lines.length<catalog.totalLines?offset+lines.length:null};
 }
 overview(owner:string,offset:number){
  const db=this.store.db;
  const videos=db.prepare(`SELECT d.bvid,coalesce(nullif(c.title,''),nullif(d.title,''),d.bvid) AS title,coalesce(nullif(c.author,''),d.author) AS author,
   coalesce(c.duration_seconds,d.duration_seconds) AS durationSeconds, d.url,d.source_mode AS sourceMode,d.source_query AS sourceQuery,
   d.discovered_at AS discoveredAt,d.last_seen_at AS lastSeenAt,d.discovered_by AS discoveredBy,
   coalesce(c.page,j.page,1) AS page,c.total_lines AS totalLines,coalesce(w.cursor_line,0) AS watchedLines,
   c.prepared_at AS preparedAt,'J'||j.rowid AS jobId,j.status AS jobStatus,j.stage,j.progress_json AS progress,j.error_code AS error,j.error_message AS message
   FROM bilibili_discovered_videos d LEFT JOIN (
     SELECT bvid,page FROM bilibili_video_catalog UNION SELECT bvid,page FROM bilibili_video_jobs WHERE function_name='video.prepare'
   ) p ON p.bvid=d.bvid
   LEFT JOIN bilibili_video_catalog c ON c.bvid=d.bvid AND c.page=p.page
   LEFT JOIN bilibili_video_watch_state w ON w.owner=? AND w.bvid=c.bvid AND w.page=c.page
   LEFT JOIN bilibili_video_jobs j ON j.job_id=(SELECT job_id FROM bilibili_video_jobs
    WHERE owner=? AND bvid=d.bvid AND page=p.page AND function_name='video.prepare' ORDER BY created_at DESC,rowid DESC LIMIT 1)
   ORDER BY d.last_seen_at DESC,d.bvid,coalesce(p.page,1) LIMIT 31 OFFSET ?`).all(owner,owner,offset) as unknown as DiscoveredRow[];
  return {videos:videos.slice(0,30).map(row=>({...row,progress:row.progress?JSON.parse(row.progress) as JsonObject:null})),
   nextOffset:videos.length>30?offset+30:null,follows:this.follows()};
 }
 watchOverview(owner:string,limit=5){
  const db=this.store.db;
  const watching=db.prepare(`SELECT c.bvid,c.page,coalesce(nullif(c.title,''),c.bvid) AS title,
   CASE WHEN w.cursor_line>0 THEN 'watching' ELSE 'ready' END AS status,
   round(100.0*coalesce(w.cursor_line,0)/c.total_lines) AS progressPercent
   FROM bilibili_video_catalog c LEFT JOIN bilibili_video_watch_state w ON w.owner=? AND w.bvid=c.bvid AND w.page=c.page
   WHERE coalesce(w.cursor_line,0)<c.total_lines AND (w.owner IS NOT NULL OR EXISTS (
    SELECT 1 FROM bilibili_video_jobs j WHERE j.owner=? AND j.bvid=c.bvid AND j.page=c.page
    AND j.function_name='video.prepare' AND j.status='ready'))
   ORDER BY status DESC,coalesce(w.last_watched_at,c.prepared_at) DESC,c.bvid,c.page LIMIT ?`).all(owner,owner,limit);
  const jobs=db.prepare(`SELECT j.bvid,j.page,coalesce(nullif(d.title,''),j.bvid) AS title,
   'J'||j.rowid AS jobId,j.status,j.stage,j.progress_json AS progress
   FROM bilibili_video_jobs j LEFT JOIN bilibili_discovered_videos d ON d.bvid=j.bvid
   WHERE j.owner=? AND j.function_name='video.prepare' AND j.status IN ('queued','leased','syncing','unknown')
   ORDER BY j.created_at DESC,j.rowid DESC LIMIT ?`).all(owner,limit) as {
    bvid:string;page:number;title:string;jobId:string;status:string;stage:string|null;progress:string|null;
   }[];
  const preparing=jobs.map(({progress,...job})=>({...job,progress:progress===null?null:JSON.parse(progress) as JsonObject}));
  const failedPreparations=db.prepare(`SELECT 'J'||j.rowid AS jobId,j.bvid,j.page,coalesce(nullif(d.title,''),j.bvid) AS title,j.status,j.stage,
   j.error_code AS error,j.error_message AS message FROM bilibili_video_jobs j LEFT JOIN bilibili_discovered_videos d ON d.bvid=j.bvid
   WHERE j.owner=? AND j.function_name='video.prepare' AND j.status='failed' AND j.updated_at>=?
   AND j.error_code IS NOT NULL AND j.error_message IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM bilibili_video_jobs newer
    WHERE newer.owner=j.owner AND newer.bvid=j.bvid AND newer.page=j.page AND newer.function_name=j.function_name
    AND (newer.created_at,newer.rowid)>(j.created_at,j.rowid))
   ORDER BY j.updated_at DESC,j.rowid DESC LIMIT 3`).all(owner,this.now()-86_400_000);
  const finished=db.prepare(`SELECT c.bvid,c.page,coalesce(nullif(c.title,''),c.bvid) AS title
   FROM bilibili_video_watch_state w JOIN bilibili_video_catalog c ON c.bvid=w.bvid AND c.page=w.page
   WHERE w.owner=? AND w.status='finished' ORDER BY w.last_watched_at DESC,c.bvid,c.page LIMIT 3`).all(owner);
  return {watching,preparing,failedPreparations,finished};
 }
 exploration(owner:string){
  const settings=this.settings();
  if(!settings.enabled||!settings.explorationEnabled)return;
  return {...this.watchOverview(owner,settings.maxActiveWatchingInPrompt),
   followedUps:Number(this.store.db.prepare('SELECT count(*) AS n FROM bilibili_followed_ups WHERE active=1').get()?.n),
   discoveryMode:settings.explorationDiscoveryMode,keywords:settings.explorationKeywords};
 }
}
