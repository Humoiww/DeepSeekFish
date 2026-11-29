import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import sharp from 'sharp';
import type {Store} from '../storage/db.js';
import {redact} from '../storage/db.js';
import {diagnosticSafe} from '../diagnostics.js';
import {safePath} from '../paths.js';
import {FishError} from '../types.js';
import {imageMime} from '../memory/people.js';
import {groupName} from '../memory/group-names.js';
import {generatedImage} from '../image/generated.js';
import {resolveCharacterReference} from '../image/character-reference.js';
import {MAX_IMAGE_BYTES} from '../image/limits.js';

type FileStatus='ok'|'missing'|'size_mismatch'|'invalid';
type Health={fileStatus:FileStatus;actualBytes:number;mime:string|null;width:number;height:number;frames:number;animated:boolean;durationMs:number};
type Row=Record<string,any>;
type Entry={id:string;conversation:string;source:string;description:string;at:number;relative?:string;expectedBytes?:number;name?:string;invalid?:boolean};
const mediaId=/^media-[a-f0-9]{32}$/,generatedId=/^[0-9a-f-]{36}$/;
const emptyHealth=(fileStatus:FileStatus,actualBytes=0):Health=>({fileStatus,actualBytes,mime:null,width:0,height:0,frames:0,animated:false,durationMs:0});
const json=(value:unknown)=>{try{return typeof value==='string'?JSON.parse(value):null;}catch{return null;}};
const numeric=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:0;
class MediaFileError extends FishError{
 constructor(readonly status:FileStatus,readonly actualBytes=0){super(status==='missing'?'MEDIA_NOT_FOUND':'MEDIA_INVALID');}
}
const statusOf=(error:unknown):FileStatus=>error instanceof MediaFileError?error.status:['ENOENT','ENOTDIR'].includes(String((error as NodeJS.ErrnoException)?.code))?'missing':'invalid';

/** A human-only, read-only view. No catalog constructor or schema initializer runs here. */
export class MediaGallery{
 private healthCache=new Map<string,{stamp:string;value:Health}>();
 constructor(private root:string,private webStore:Store,private botStore:Store){}
 private has(store:Store,table:string){return !!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);}
 private cleanUrl(value:unknown):string|null{
  if(typeof value!=='string'||value.length>4096)return null;
  try{
   const url=new URL(value);if(!['http:','https:'].includes(url.protocol))return null;
   url.username='';url.password='';url.search='';url.hash='';
   return url.href.replaceAll(this.root,'[路径省略]');
  }catch{return null;}
 }
 private clean(value:unknown,max=1200):string{
  if(typeof value!=='string')return '';
  return String(diagnosticSafe(redact(value)))
   .replace(/https?:\/\/[^\s<>"']+/gi,url=>this.cleanUrl(url)??'[链接省略]')
   .replace(/(["']?(?:token|rkey|skey|p_skey|access_token|refresh_token|id_token|signature|sig)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&]+)/gi,'$1[凭据省略]')
   .replaceAll(this.root,'[路径省略]')
   .replace(/file:\/\/[^\s"'<>]+|(?<!\w)(?:[a-z]:[\\/][^\s"'<>]+|\\\\[^\s"'<>]+)|(?<![:/\w])\/[^\s/\\"'<>:]+(?:\/[^\s"'<>]*)?/gi,'[路径省略]')
   .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g,'').slice(0,max);
 }
 private label(conversation:string){
  return this.clean(conversation.startsWith('private:')?'私聊 · '+conversation.slice(8):conversation.startsWith('web:')?'网页 · '+conversation.slice(4,12):groupName(this.botStore,conversation)??'群聊 · '+conversation,300);
 }
 private mediaPath(row:Row){
  if(!mediaId.test(row.id)||typeof row.path!=='string'||!['png','jpeg','gif','webp'].some(ext=>row.path==='runtime/memory/media/'+row.id+'/original.'+ext))throw new MediaFileError('invalid');
  return row.path as string;
 }
 private read(relative:string,expectedBytes?:number):Buffer{
  const file=safePath(this.root,relative),stat=fs.lstatSync(file);
  if(!stat.isFile()||stat.nlink!==1||stat.size<12||stat.size>MAX_IMAGE_BYTES)throw new MediaFileError('invalid',stat.size);
  if(expectedBytes!==undefined&&stat.size!==expectedBytes)throw new MediaFileError('size_mismatch',stat.size);
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
  try{
   const opened=fs.fstatSync(fd);
   if(!opened.isFile()||opened.nlink!==1||opened.dev!==stat.dev||opened.ino!==stat.ino||opened.size!==stat.size)throw new MediaFileError('invalid');
   const bytes=Buffer.alloc(opened.size);let offset=0;
   while(offset<bytes.length){const count=fs.readSync(fd,bytes,offset,bytes.length-offset,offset);if(!count)throw new MediaFileError('invalid');offset+=count;}
   const after=fs.fstatSync(fd);if(after.size!==opened.size||after.nlink!==1||after.mtimeMs!==opened.mtimeMs||after.ctimeMs!==opened.ctimeMs)throw new MediaFileError('invalid');
   const mime=imageMime(bytes),ext=path.extname(relative).toLowerCase().slice(1);
   if(mime!=='image/'+(ext==='jpg'?'jpeg':ext))throw new MediaFileError('invalid');
   return bytes;
  }finally{fs.closeSync(fd);}
 }
 private async health(relative:string,expectedBytes?:number):Promise<Health>{
  try{
   const stat=fs.lstatSync(safePath(this.root,relative));
   if(!stat.isFile()||stat.nlink!==1||stat.size<12||stat.size>MAX_IMAGE_BYTES)return emptyHealth('invalid',stat.size);
   if(expectedBytes!==undefined&&stat.size!==expectedBytes)return emptyHealth('size_mismatch',stat.size);
   const key=relative+'\0'+String(expectedBytes),stamp=[stat.dev,stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs].join(':');
   const cached=this.healthCache.get(key);if(cached?.stamp===stamp)return cached.value;
   let value:Health;
   try{
    const bytes=this.read(relative,expectedBytes),meta=await sharp(bytes,{limitInputPixels:24000000,failOn:'warning'}).metadata();
    const width=meta.width??0,height=meta.pageHeight??meta.height??0,frames=meta.pages??1;
    if(!width||!height||width*height>24000000||frames>500)throw new MediaFileError('invalid');
    value={fileStatus:'ok',actualBytes:bytes.length,mime:imageMime(bytes),width,height,frames,animated:frames>1,durationMs:(meta.delay??[]).reduce((n,d)=>n+d,0)};
   }catch(error){value=emptyHealth(statusOf(error),stat.size);}
   this.healthCache.set(key,{stamp,value});if(this.healthCache.size>4096)this.healthCache.delete(this.healthCache.keys().next().value!);
   return value;
  }catch(error){return emptyHealth(statusOf(error),error instanceof MediaFileError?error.actualBytes:0);}
 }
 private characters():Entry[]{
  const entries:Entry[]=[];
  try{entries.push({id:'character',relative:path.relative(this.root,resolveCharacterReference(this.root)).split(path.sep).join('/'),conversation:'',source:'character',description:'鲸酱本人原设定图',at:0});}catch{}
  for(const folder of ['assets/character','runtime/character']){
   try{
    const dir=safePath(this.root,folder);if(!fs.existsSync(dir))continue;
    for(const name of fs.readdirSync(dir).slice(0,40)){
     if(!/\.(?:png|jpe?g|gif|webp)$/i.test(name)||name==='whalechan-reference.png')continue;
     const relative=folder+'/'+name;
     entries.push({id:'asset-'+createHash('sha256').update(relative).digest('hex').slice(0,20),relative,conversation:'',source:'character',description:this.clean(name),at:0});
    }
   }catch{/* An absent or linked character directory is not an inspection grant. */}
  }
  return entries;
 }
 private generated():Entry[]{
  const entries=new Map<string,Entry>();
  if(this.has(this.botStore,'qq_image_requests'))for(const row of this.botStore.db.prepare("SELECT image_id,conversation FROM qq_image_requests WHERE state='completed' ORDER BY rowid DESC").all()){
   const id=String(row.image_id??'');if(!generatedId.test(id)||entries.has(id))continue;
   entries.set(id,{id,conversation:String(row.conversation??''),source:'qq-generated',description:'QQ 生成图片',at:0});
  }
  if(this.has(this.webStore,'web_images'))for(const row of this.webStore.db.prepare('SELECT id,sid,plan,manifest,created FROM web_images ORDER BY created DESC').all()){
   const id=String(row.id??'');if(!generatedId.test(id)||entries.has(id))continue;
   const plan=json(row.plan),manifest=json(row.manifest),name=manifest?.name;
   entries.set(id,{id,conversation:'web:'+String(row.sid??''),source:'web-generated',description:this.clean(plan?.subject??'网页生成图片'),at:numeric(row.created),
    expectedBytes:typeof manifest?.bytes==='number'?manifest.bytes:undefined,name,invalid:!['image.png','image.gif'].includes(name)});
  }
  return [...entries.values()];
 }
 private generatedPath(id:string,name?:string){
  try{return path.relative(this.root,generatedImage(this.root,id,MAX_IMAGE_BYTES,name)).split(path.sep).join('/');}
  catch(error){
   if(statusOf(error)==='missing')throw new MediaFileError('missing');
   try{if(!['image.png','image.gif'].some(name=>fs.existsSync(safePath(this.root,'runtime/outputs/'+id+'/'+name))))throw new MediaFileError('missing');}
   catch(probe){if(probe instanceof MediaFileError)throw probe;}
   throw new MediaFileError('invalid');
  }
 }
 async list(params:URLSearchParams){
  const allowed=['tab','filter','conversation','q','sort','offset','limit'];
  for(const key of params.keys())if(!allowed.includes(key)||params.getAll(key).length!==1)throw new FishError('MEDIA_QUERY_INVALID');
  const tab=params.get('tab')??'media',filter=params.get('filter')??'all',sort=params.get('sort')??'observed_desc',q=params.get('q')??'',conversation=params.get('conversation');
  const integer=(name:string,fallback:number,min:number,max:number)=>{
   const value=params.get(name);if(value===null)return fallback;
   const n=Number(value);if(!/^(?:0|[1-9]\d*)$/.test(value)||!Number.isSafeInteger(n)||n<min||n>max)throw new FishError('MEDIA_QUERY_INVALID');return n;
  };
  const offset=integer('offset',0,0,Number.MAX_SAFE_INTEGER),limit=integer('limit',24,1,60);
  if(!['media','generated','character'].includes(tab)||!['all','meme','image','web','collected','received','broken'].includes(filter)||
   !['observed_desc','last_sent_desc','observed_asc','bytes_desc'].includes(sort)||q.length>120||conversation!==null&&conversation.length>256)throw new FishError('MEDIA_QUERY_INVALID');
  const generated=this.generated(),characters=this.characters(),media:Row[]=[];
  if(this.has(this.botStore,'qq_media'))for(const row of this.botStore.db.prepare('SELECT * FROM qq_media').all() as Row[]){
   const meta=json(row.meta)??{},tags=json(row.tags),meme=!!row.meme;
   let health:Health;try{health=await this.health(this.mediaPath(row),Number(row.bytes));}catch(error){health=emptyHealth(statusOf(error));}
   const details=health.fileStatus==='ok'?health:{...health,width:numeric(meta.width),height:numeric(meta.height),frames:numeric(meta.pages)||(Array.isArray(meta.frames)?meta.frames.length:0),animated:numeric(meta.pages)>1,durationMs:numeric(meta.durationMs)};
   media.push({kind:'media',id:this.clean(row.id,180),conversation:this.clean(row.conversation,256),conversationLabel:this.label(String(row.conversation??'')),sender:this.clean(row.sender,256),meme,
    source:meme&&meta.sourceImageId?'collected':meta.web?'web':'received',description:this.clean(row.description),tags:Array.isArray(tags)?tags.filter(v=>typeof v==='string').slice(0,30).map(tag=>this.clean(tag,120)):[],
    bytes:numeric(row.bytes),observedAt:numeric(row.observed),lastSentAt:numeric(row.last_sent)||null,...details,
    sourceImageId:this.clean(meta.sourceImageId,180)||null,sourceUrl:this.cleanUrl(meta.web?.url)});
  }
  let items:Row[]=media;
  if(tab!=='media'){
   items=[];
   for(const entry of tab==='generated'?generated:characters){
    let relative=entry.relative,health:Health;
    try{if(entry.invalid)throw new MediaFileError('invalid');relative??=this.generatedPath(entry.id,entry.name);health=await this.health(relative,entry.expectedBytes);}
    catch(error){health=emptyHealth(statusOf(error));}
    let at=entry.at;if(!at&&relative)try{at=fs.lstatSync(safePath(this.root,relative)).mtimeMs;}catch{}
    items.push({kind:tab,id:entry.id,conversation:this.clean(entry.conversation,256),conversationLabel:entry.conversation?this.label(entry.conversation):'设定图',sender:'',meme:false,
     source:entry.source,description:entry.description,tags:[],bytes:entry.expectedBytes??health.actualBytes,observedAt:at,lastSentAt:null,...health,sourceImageId:tab==='generated'?'generated-'+entry.id:null,sourceUrl:null});
   }
  }
  const conversations=[...new Set(items.map(item=>String(item.conversation)).filter(Boolean))].sort().map(id=>({id,label:this.label(id)}));
  const query=q.trim().toLowerCase();
  const found=items.filter(item=>(conversation===null||item.conversation===conversation)&&
   (filter==='all'||filter==='meme'&&item.meme||filter==='image'&&!item.meme||filter==='broken'&&item.fileStatus!=='ok'||item.source===filter)&&
   (!query||[item.id,item.description,item.tags.join(' '),item.sourceUrl,item.sourceImageId,item.conversation].some(value=>typeof value==='string'&&value.toLowerCase().includes(query))));
  const field=sort==='bytes_desc'?'bytes':sort==='last_sent_desc'?'lastSentAt':'observedAt',direction=sort==='observed_asc'?1:-1;
  found.sort((a,b)=>direction*(numeric(a[field])-numeric(b[field]))||String(a.id).localeCompare(String(b.id)));
  return {tab,total:found.length,offset,limit,hasMore:offset+limit<found.length,items:found.slice(offset,offset+limit),conversations,
   stats:{total:media.length,memes:media.filter(item=>item.meme).length,nonMemes:media.filter(item=>!item.meme).length,
    web:media.filter(item=>item.source==='web').length,collected:media.filter(item=>item.source==='collected').length,received:media.filter(item=>item.source==='received').length,
    totalBytes:media.reduce((n,item)=>n+item.bytes,0),storageLimitBytes:536870912,missingFiles:media.filter(item=>item.fileStatus==='missing').length,generatedTotal:generated.length,characterTotal:characters.length}};
 }
 file(kind:unknown,id:unknown,preview=false):Buffer{
  try{
   if(typeof id!=='string')throw new MediaFileError('missing');
   if(kind==='media'&&mediaId.test(id)&&this.has(this.botStore,'qq_media')){
    const row=this.botStore.db.prepare('SELECT * FROM qq_media WHERE id=?').get(id);if(!row)throw new MediaFileError('missing');
    const relative=this.mediaPath(row);
    if(preview){const frame='runtime/memory/media/'+id+'/frame-0.png';try{fs.lstatSync(safePath(this.root,frame));return this.read(frame);}catch(error){if(statusOf(error)!=='missing')throw error;}}
    return this.read(relative,Number(row.bytes));
   }
   if(kind==='generated'&&generatedId.test(id)){
    const entry=this.generated().find(item=>item.id===id);if(!entry)throw new MediaFileError('missing');if(entry.invalid)throw new MediaFileError('invalid');
    return this.read(this.generatedPath(id,entry.name),entry.expectedBytes);
   }
   if(kind==='character'){
    if(id!=='character'&&!/^asset-[a-f0-9]{20}$/.test(id))throw new MediaFileError('missing');
    const entry=this.characters().find(item=>item.id===id);if(!entry?.relative)throw new MediaFileError('missing');return this.read(entry.relative);
   }
   throw new MediaFileError('missing');
  }catch(error){throw new FishError(statusOf(error)==='missing'?'MEDIA_NOT_FOUND':'MEDIA_INVALID');}
 }
}
