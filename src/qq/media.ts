import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { Store,redact } from '../storage/db.js';
import { makeDir,safePath } from '../paths.js';
import { FishError,codeOf,type Message,type ChatPart,type ModelTool } from '../types.js';
import { imageMime } from '../memory/people.js';
import { dayStart } from '../memory/journal.js';
import { MAX_IMAGE_BYTES } from '../image/limits.js';
import {decodeMedia} from './media-decoder.js';
import {ProviderError} from '../diagnostics.js';
import {imageRefHint,mediaShortRef,resolveImageRef} from './image-ref.js';
import {workMetadata,type WorkOrigin} from './works.js';
import {cleanTiebaEmoticons} from '../tieba/replies.js';
export {decodeMedia} from './media-decoder.js';

const MAX_BYTES=MAX_IMAGE_BYTES;
const CDN=new Set(['multimedia.nt.qq.com.cn','multimedia.nt.qq.com','gchat.qpic.cn','c2cpicdw.qpic.cn','gchat.qlogo.cn']);
export function qqImageUrl(value:string):URL{
  let url:URL;try{url=new URL(value);}catch{throw new FishError('QQ_MEDIA_URL_DENIED');}
  if(value.length>4096||!['http:','https:'].includes(url.protocol)||!CDN.has(url.hostname)||url.username||url.password||url.port||url.hash)throw new FishError('QQ_MEDIA_URL_DENIED');
  url.protocol='https:';return url;
}
interface MediaRow {rowid:number;id:string;conversation:string;sender:string;path:string;bytes:number;meta:string;observed:number;meme:number;description:string;tags:string;last_sent:number}
export interface ReceivedMedia {messageId:string;id?:string;error?:string;position:number;stickerHint?:boolean}
const isDescription=(value:unknown):value is string=>typeof value==='string'&&!!value.trim()&&value.length<=300;
const areTags=(value:unknown):value is string[]=>Array.isArray(value)&&value.length<=6&&
  value.every(tag=>typeof tag==='string'&&!!tag.trim()&&tag.length<=30);
const encodeTags=(tags:string[])=>JSON.stringify(tags.map(tag=>redact(tag.trim())));
export class QQMedia {
  constructor(private root:string,private store:Store,private fallback?:(file:string)=>Promise<string>,private http:typeof fetch=fetch){
    makeDir(root,'runtime/memory/media');
    store.db.exec(`CREATE TABLE IF NOT EXISTS qq_media(id TEXT PRIMARY KEY,conversation TEXT,sender TEXT,path TEXT,bytes INTEGER,meta TEXT,observed INTEGER,meme INTEGER,description TEXT,tags TEXT,last_sent INTEGER);
      CREATE INDEX IF NOT EXISTS qq_media_scope ON qq_media(conversation,observed);
      CREATE TABLE IF NOT EXISTS qq_media_messages(conversation TEXT,message_id TEXT,position INTEGER,media_id TEXT,sender TEXT,PRIMARY KEY(conversation,message_id,position));`);
    const hasSender=()=>store.db.prepare('PRAGMA table_info(qq_media_messages)').all().some(column=>column.name==='sender');
    if(!hasSender())store.transaction(()=>{
      if(!hasSender())store.db.exec('ALTER TABLE qq_media_messages ADD COLUMN sender TEXT');
    });
  }
  private async download(value:string,signal?:AbortSignal):Promise<Buffer>{
    const response=await this.http(qqImageUrl(value),{redirect:'error',signal:AbortSignal.any([AbortSignal.timeout(12000),...(signal?[signal]:[])])});
    if(!response.ok||!response.body){await response.body?.cancel();throw new FishError('QQ_MEDIA_DOWNLOAD_FAILED');}
    const reader=response.body.getReader(),chunks:Uint8Array[]=[];let size=0;
    try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>MAX_BYTES)throw new FishError('QQ_MEDIA_TOO_LARGE');chunks.push(value);}}
    finally{await reader.cancel().catch(()=>{});}
    return Buffer.concat(chunks);
  }
  private async keepOriginal(conversation:string,sender:string,bytes:Buffer,at:number,sourceImageId?:string,guard?:()=>void){
    const id='media-'+createHash('sha256').update(conversation+'\0').update(bytes).digest('hex').slice(0,32);
    const known=()=>this.store.db.prepare('SELECT id FROM qq_media WHERE id=? AND conversation=?').get(id,conversation);
    const decoded=known()?undefined:await decodeMedia(bytes);
    // QQ and the broker can finish decoding the same file concurrently.
    // Serialize the second lookup, quota check and file creation across processes.
    return this.store.transaction(()=>{
      guard?.();
      if(known()){this.store.db.prepare('UPDATE qq_media SET observed=? WHERE id=?').run(at,id);return id;}
      if(!decoded)throw new FishError('QQ_MEDIA_NOT_AVAILABLE');
      const size=(this.store.db.prepare('SELECT coalesce(sum(bytes),0) AS n FROM qq_media').get() as {n:number}).n;
      if(size+bytes.length>536870912)throw new FishError('QQ_MEDIA_STORAGE_FULL');
      const folder='runtime/memory/media/'+id;makeDir(this.root,folder);
      const relative=folder+'/original.'+decoded.mime.split('/')[1],{frames,...meta}=decoded;
      try{
        fs.writeFileSync(safePath(this.root,relative),bytes,{flag:'wx',mode:0o600});
        for(const frame of frames)fs.writeFileSync(safePath(this.root,folder+'/frame-'+frame.index+'.png'),frame.png,{flag:'wx',mode:0o600});
        const info={...meta,sha256:createHash('sha256').update(bytes).digest('hex'),frames:frames.map(({png,...frame})=>frame),...(sourceImageId?{sourceImageId}:{})};
        this.store.db.prepare('INSERT INTO qq_media VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(id,conversation,sender,relative,bytes.length,JSON.stringify(info),at,0,'','[]',0);
      }catch(e){fs.rmSync(safePath(this.root,folder),{recursive:true,force:true});throw e;}
      return id;
    });
  }
  workspaceOriginal(owner:string,sha256:string){
    const row=this.store.db.prepare("SELECT id,path,bytes FROM qq_media WHERE conversation=? AND json_extract(meta,'$.workspace.sha256')=?")
      .get('private:'+owner,sha256) as Pick<MediaRow,'id'|'path'|'bytes'>|undefined;
    if(!row)return;
    if(!/^media-[a-f0-9]{32}$/.test(row.id)||!['png','jpeg','webp'].some(ext=>row.path==='runtime/memory/media/'+row.id+'/original.'+ext))throw new FishError('QQ_MEDIA_NOT_AVAILABLE');
    const file=safePath(this.root,row.path),st=fs.lstatSync(file,{throwIfNoEntry:false});
    if(st?.isFile()&&st.nlink===1&&st.size===row.bytes&&st.size<=16*1024*1024)return fs.readFileSync(file);
    throw new FishError('QQ_MEDIA_NOT_AVAILABLE');
  }
  async fromWorkspace(owner:string,bytes:Buffer,name:string,guard?:()=>void,origin:WorkOrigin='manual'){
    if(!/^[1-9]\d{0,19}$/.test(owner))throw new FishError('WINDOWS_WORKSPACE_NOT_ALLOWED');
    if(!['image/png','image/jpeg','image/webp'].includes(imageMime(bytes)))throw new FishError('WINDOWS_PREVIEW_FORMAT');
    const conversation='private:'+owner;
    const incoming=workMetadata(name,createHash('sha256').update(bytes).digest('hex'),origin);
    const id=await this.keepOriginal(conversation,'DeepSeekFish',bytes,Date.now(),undefined,guard);
    return this.store.transaction(()=>{
      const row=this.row(conversation,id),meta=JSON.parse(row.meta),alreadyInLibrary=!!meta.workspace;
      // A later verified handoff can identify a manual import. Opening it again cannot downgrade it.
      if(!alreadyInLibrary||incoming.verified&&!meta.workspace.verified){
        meta.workspace=incoming;
        this.store.db.prepare("UPDATE qq_media SET meta=?,description=coalesce(nullif(description,''),?) WHERE id=? AND conversation=?")
          .run(JSON.stringify(meta),incoming.label,id,conversation);
      }
      return {id,ref:mediaShortRef(row.rowid),source:'workspace' as const,label:meta.workspace.label as string,alreadyInLibrary};
    });
  }
  async fromWeb(conversation:string,bytes:Buffer,url:string){
    const expected='media-'+createHash('sha256').update(conversation+'\0').update(bytes).digest('hex').slice(0,32);
    const alreadyInLibrary=!!this.store.db.prepare('SELECT id FROM qq_media WHERE id=? AND conversation=?').get(expected,conversation);
    const id=await this.keepOriginal(conversation,'DeepSeekFish',bytes,Date.now());
    this.store.transaction(()=>{
      const meta=JSON.parse(this.row(conversation,id).meta);meta.web={url,downloadedAt:Date.now()};
      this.store.db.prepare('UPDATE qq_media SET meta=? WHERE id=? AND conversation=?').run(JSON.stringify(meta),id,conversation);
    });return {...this.describe(conversation,id),alreadyInLibrary};
  }
  async collect(conversation:string,imageId:string,bytes:Buffer,description:unknown,tags:unknown){
    // The caller obtains bytes by resolving an opaque, conversation-scoped catalog ID.
    if(typeof imageId!=='string'||!imageId||imageId.length>180||!isDescription(description)||!areTags(tags))throw new FishError('QQ_MEDIA_DESCRIPTION_INVALID');
    const id=await this.keepOriginal(conversation,'DeepSeekFish',bytes,Date.now(),imageId);
    return this.remember(conversation,[{id,description,tags,meme:true}],[id])[0];
  }
  async ingest(batch:Message[],signal?:AbortSignal):Promise<ReceivedMedia[]>{
    const result:ReceivedMedia[]=[];
    for(const m of batch)for(const [position,attachment] of (m.images??[]).entries()){
      if(result.length>=4){result.push({messageId:m.id,position,error:'QQ_MEDIA_BATCH_LIMIT'});continue;}
      try{
        signal?.throwIfAborted();
        const prior=this.store.db.prepare('SELECT media_id FROM qq_media_messages WHERE conversation=? AND message_id=? AND position=?').get(m.group,m.id,position) as {media_id:string}|undefined;
        if(prior){result.push({messageId:m.id,position,id:prior.media_id,stickerHint:attachment.stickerHint});continue;}
        let bytes:Buffer;
        try{if(!attachment.url)throw new FishError('QQ_IMAGE_URL_MISSING');bytes=await this.download(attachment.url,signal);}
        catch(e){if(!attachment.file||!this.fallback||signal?.aborted)throw e;bytes=await this.download(await this.fallback(attachment.file),signal);}
        const id=await this.keepOriginal(m.group,m.user,bytes,m.at);
        this.store.db.prepare('INSERT INTO qq_media_messages(conversation,message_id,position,media_id,sender) VALUES (?,?,?,?,?)')
          .run(m.group,m.id,position,id,m.user);
        result.push({messageId:m.id,position,id,stickerHint:attachment.stickerHint});
      }catch(e){result.push({messageId:m.id,position,error:codeOf(e)});this.store.audit('media-error',m.group,codeOf(e));}
    }
    return result;
  }
  private row(conversation:string,id:string,memeOnly=false):MediaRow{
    const row=this.store.db.prepare('SELECT rowid,* FROM qq_media WHERE id=? AND conversation=?').get(id,conversation) as unknown as MediaRow|undefined;
    if(!row||memeOnly&&!row.meme)throw new ProviderError('QQ_MEDIA_NOT_AVAILABLE',{field:'id'});
    return row;
  }
  resolve(conversation:string,input:unknown,memeOnly=false):string{
    const rows=this.store.db.prepare('SELECT rowid,id,description FROM qq_media WHERE conversation=?'+(memeOnly?' AND meme=1':'')).all(conversation);
    const candidates=rows.map(row=>({id:String(row.id),ref:mediaShortRef(Number(row.rowid)),label:String(row.description??'')}));
    const found=typeof input==='string'&&input.length<=180?resolveImageRef(input,candidates):undefined;
    if(found?.ok)return found.id;
    throw new ProviderError('QQ_MEDIA_NOT_AVAILABLE',{stage:'resolve_media',field:'id',invalidId:typeof input==='string'?input.slice(0,180):'',didYouMean:found?.didYouMean??[],
      hint:(memeOnly?'请先用 find_memes 核对当前会话已收藏的表情包。':'请先用 list_images 核对当前会话的图片。')+imageRefHint});
  }
  describe(conversation:string,id:string){const r=this.row(conversation,id),m=JSON.parse(r.meta);return {id,ref:mediaShortRef(r.rowid),sourceImageId:m.sourceImageId,sourceUrl:m.web?.url,animated:m.pages>1,frames:m.pages,sampledFrames:m.frames.map((f:any)=>f.index+1),durationMs:m.durationMs,description:r.description,tags:JSON.parse(r.tags),meme:!!r.meme};}
  recordSentMessage(conversation:string,messageId:string|number,mediaId:string){
    this.store.db.prepare(`INSERT OR IGNORE INTO qq_media_messages(conversation,message_id,position,media_id,sender)
      SELECT conversation,?,0,id,'DeepSeekFish' FROM qq_media WHERE conversation=? AND id=?`)
      .run(String(messageId),conversation,mediaId);
  }
  byMessage(conversation:string,messageId:string){
    const rows=this.store.db.prepare(`SELECT media.id,media.description,media.tags,media.meme,ref.sender
      FROM qq_media_messages AS ref JOIN qq_media AS media ON media.id=ref.media_id AND media.conversation=ref.conversation
      WHERE ref.conversation=? AND ref.message_id=? ORDER BY ref.position`)
      .all(conversation,messageId) as unknown as (Pick<MediaRow,'id'|'description'|'tags'|'meme'>&{sender:string|null})[];
    const [sender,...others]=new Set(rows.flatMap(row=>row.sender?[row.sender]:[]));
    return {sender:others.length?undefined:sender,
      images:rows.map(row=>({id:row.id,description:row.description,tags:JSON.parse(row.tags) as string[],meme:!!row.meme}))};
  }
  parts(conversation:string,media:ReceivedMedia[]):ChatPart[]{
    const parts:ChatPart[]=[],seen=new Set<string>();
    const allowance=Math.max(1,Math.floor(8/Math.max(1,new Set(media.flatMap(m=>m.id?[m.id]:[])).size)));
    for(const item of media){
      if(!item.id){parts.push({type:'text',text:JSON.stringify({imagePosition:item.position+1,error:item.error})});continue;}
      if(seen.has(item.id))continue;seen.add(item.id);
      const row=this.row(conversation,item.id),meta=JSON.parse(row.meta);
      const frames=meta.frames.length<=allowance?meta.frames:Array.from({length:allowance},(_,i)=>meta.frames[allowance===1?0:Math.round(i*(meta.frames.length-1)/(allowance-1))]);
      parts.push({type:'text',text:JSON.stringify({...this.describe(conversation,item.id),messageId:item.messageId,sampledFrames:frames.map((f:any)=>f.index+1),stickerHint:item.stickerHint,source:meta.workspace?'Windows 工作区图片':meta.web?'网页下载的原图':'QQ收到的图片',sampling:meta.pages>1?'按顺序抽帧，不是完整视频':undefined})});
      for(const frame of frames){
        const file=safePath(this.root,'runtime/memory/media/'+item.id+'/frame-'+frame.index+'.png');
        parts.push({type:'text',text:JSON.stringify({imageId:item.id,ref:mediaShortRef(row.rowid),frame:frame.index+1,atMs:frame.atMs})},
          {type:'image_url',image_url:{url:'data:image/png;base64,'+fs.readFileSync(file).toString('base64'),detail:'high'}});
      }
    }
    return parts;
  }
  remember(conversation:string,records:unknown,allowed:string[]){
    if(!Array.isArray(records)||records.length!==allowed.length||new Set(records.map(r=>r?.id)).size!==records.length)throw new FishError('QQ_MEDIA_DESCRIPTION_REQUIRED');
    const candidates=allowed.map(id=>this.describe(conversation,id));
    const entries=records.map(r=>{
      if(!r||typeof r.id!=='string')throw new FishError('QQ_MEDIA_DESCRIPTION_INVALID');
      const found=resolveImageRef(r.id,candidates);if(!found.ok)throw new FishError('QQ_MEDIA_DESCRIPTION_INVALID');
      return {...r,id:found.id};
    });
    if(new Set(entries.map(r=>r?.id)).size!==entries.length)throw new FishError('QQ_MEDIA_DESCRIPTION_REQUIRED');
    return this.store.transaction(()=>entries.map(r=>{
      if(!r||!allowed.includes(r.id)||typeof r.meme!=='boolean'||!isDescription(r.description)||!areTags(r.tags)||
        Object.keys(r).some(k=>!['id','description','meme','tags'].includes(k)))throw new FishError('QQ_MEDIA_DESCRIPTION_INVALID');
      this.row(conversation,r.id);
      this.store.db.prepare('UPDATE qq_media SET description=?,tags=?,meme=? WHERE id=? AND conversation=?')
        .run(redact(r.description.trim()),encodeTags(r.tags),Number(r.meme),r.id,conversation);
      return this.describe(conversation,r.id);
    }));
  }
  update(conversation:string,args:unknown){
    const invalid=(field:string,reason:string)=>new ProviderError('QQ_MEDIA_DESCRIPTION_INVALID',{field,reason});
    if(!args||typeof args!=='object'||Array.isArray(args))throw invalid('arguments','请传入 JSON 参数对象。');
    const unknown=Object.keys(args).find(key=>!['id','description','tags','meme'].includes(key));
    if(unknown!==undefined)throw invalid(unknown,'只接受 id、description、tags 和 meme 字段。');
    const {id,description,tags,meme}=args as Record<string,unknown>;
    if(typeof id!=='string'||!id.trim()||id.length>180)throw invalid('id','请填写当前会话图库中的图片 ID 或短号。');
    if(description===undefined&&tags===undefined&&meme===undefined)
      throw invalid('description/tags/meme','至少填写一项要更新的图片信息。');
    if(description!==undefined&&!isDescription(description))throw invalid('description','请填写最多 300 字符的非空图片描述。');
    if(tags!==undefined&&!areTags(tags))throw invalid('tags','请填写最多 6 个标签，每个标签最多 30 字符。');
    if(meme!==undefined&&typeof meme!=='boolean')throw invalid('meme','请填写布尔值 true 或 false。');
    const canonical=this.resolve(conversation,id);
    return this.store.transaction(()=>{
      const changed=this.store.db.prepare(`UPDATE qq_media SET description=coalesce(?,description),
        tags=coalesce(?,tags),meme=coalesce(?,meme) WHERE id=? AND conversation=?`)
        .run(description===undefined?null:redact(description.trim()),tags===undefined?null:encodeTags(tags),
          meme===undefined?null:Number(meme),canonical,conversation);
      if(!changed.changes)throw new ProviderError('QQ_MEDIA_NOT_AVAILABLE',{field:'id'});
      return this.describe(conversation,canonical);
    });
  }
  context(conversation:string,since=dayStart()-86400000,until=Date.now(),messageIds?:string[]){
    const scoped=messageIds?.length?' AND EXISTS(SELECT 1 FROM qq_media_messages m WHERE m.conversation=qq_media.conversation AND m.media_id=qq_media.id AND m.message_id IN ('+messageIds.map(()=>'?').join(',')+'))':'';
    const rows=messageIds&&!messageIds.length?[]:this.store.db.prepare('SELECT rowid,id,description FROM qq_media WHERE conversation=? AND observed>=? AND observed<=?'+scoped+' ORDER BY observed DESC LIMIT 3').all(conversation,since,until,...(messageIds??[])) as {rowid:number;id:string;description:string}[];
    const count=this.store.db.prepare('SELECT count(*) AS n FROM qq_media WHERE conversation=? AND meme=1').get(conversation) as {n:number};
    const recentImages=rows.map(r=>({id:r.id,ref:mediaShortRef(r.rowid),description:r.description.slice(0,160)}));
    if(!count.n)return {recentImages,memes:{count:0,lookup:'find_memes'}};
    const tags=this.store.db.prepare(`SELECT trim(entry.value) AS tag FROM qq_media AS media
      JOIN json_each(CASE WHEN json_valid(media.tags) THEN media.tags ELSE '[]' END) AS entry
      WHERE media.conversation=? AND media.meme=1 AND entry.type='text' AND typeof(entry.key)='integer'
        AND length(trim(entry.value)) BETWEEN 1 AND 30
      GROUP BY trim(entry.value) ORDER BY count(DISTINCT media.id) DESC,tag ASC LIMIT 15`).all(conversation) as {tag:string}[];
    return {recentImages,memes:{count:count.n,lookup:'find_memes',sampleTags:[...new Set(tags.map(({tag})=>redact(tag)))]}};
  }
  find(conversation:string,query:string){return this.browse(conversation,query).memes;}
  browse(conversation:string,query:string,offset=0,{excludeIds=[],recentWindowMs=30*60_000,now=Date.now()}:
    {excludeIds?:Iterable<string>;recentWindowMs?:number;now?:number}={}){
    if(typeof query!=='string'||query.length>100||!Number.isInteger(offset)||offset<0||offset>10000)throw new FishError('QQ_MEME_QUERY_INVALID');
    const rows=this.store.db.prepare(`SELECT id,description,tags,last_sent FROM qq_media
      WHERE conversation=? AND meme=1 AND id NOT IN (SELECT value FROM json_each(?))
      ORDER BY CASE WHEN sender!='DeepSeekFish' AND last_sent=0 AND observed>=? THEN 1 ELSE 0 END ASC,
        last_sent ASC,observed DESC LIMIT 500`)
      .all(conversation,JSON.stringify([...excludeIds]),now-recentWindowMs) as {id:string;description:string;tags:string;last_sent:number}[];
    const words=[...new Set(query.toLowerCase().split(/[\s,，、]+/).filter(Boolean))];
    // Keep partial matches. Stable ties preserve the existing rotation order.
    const found=words.length?rows.map(row=>{
      const text=(row.description+' '+row.tags).toLowerCase();
      return {row,hits:words.filter(word=>text.includes(word)).length};
    }).filter(item=>item.hits).sort((a,b)=>b.hits-a.hits).map(item=>item.row):rows;
    return {memes:found.slice(offset,offset+12).map(r=>({...this.describe(conversation,r.id),lastSent:r.last_sent||null})),total:found.length,nextOffset:offset+12<found.length?offset+12:null};
  }
  original(conversation:string,id:string):Buffer{
    const r=this.row(conversation,this.resolve(conversation,id,true),true),file=safePath(this.root,r.path),st=fs.lstatSync(file);
    if(!st.isFile()||st.nlink!==1||st.size!==r.bytes||st.size>MAX_BYTES)throw new FishError('QQ_MEDIA_FILE_INVALID');
    const bytes=fs.readFileSync(file);imageMime(bytes);return bytes;
  }
  sent(conversation:string,id:string){this.store.db.prepare('UPDATE qq_media SET last_sent=? WHERE id=? AND conversation=?').run(Date.now(),id,conversation);}
}
const memeProperties={imageId:{type:'string'},description:{type:'string',maxLength:300},tags:{type:'array',maxItems:6,items:{type:'string',maxLength:30}}};
export function presentForwardEmoticons<T>(context:T){
 if(!context||typeof context!=='object'||!('records' in context)||!Array.isArray(context.records))return context;
 let replaced=false;
 const records=context.records.map(record=>{
  if(!record||typeof record!=='object')return record;
  const entry={...record};
  for(const field of ['text','title'] as const){
   const value=record[field];if(typeof value!=='string')continue;
   const cleaned=cleanTiebaEmoticons(value);
   if(cleaned!==value){entry[field]=cleaned;replaced=true;}
  }
  return entry;
 });
 return replaced?{...context,records,emoticonHint:'[贴吧表情] 是原记录里的表情占位。想用相近的表情包，可用 find_memes 查本会话的收藏。'}:context;
}
export const updateImageMemoryTool:ModelTool={type:'function',function:{
  name:'update_image_memory',
  description:'修改当前会话图库里已有的 media- 图片。主人纠正角色、IP 或梗点（例如「这是怪猎水芸画的呆猫」），或你想调整描述、标签、是否收藏为表情包时，用图片 ID 更新至少一项。省略的字段会保留。'+imageRefHint,
  parameters:{type:'object',properties:{id:{type:'string'},description:memeProperties.description,tags:memeProperties.tags,meme:{type:'boolean'}},
    required:['id'],additionalProperties:false},
}};
export function mediaTools(ids:string[],refs:string[]=[]):ModelTool[]{return [
  ...(ids.length?[{type:'function' as const,function:{name:'remember_images',description:'看完图片或动图可以直接聊天。想给图库补充描述、方便以后回忆时再调用；只把自己喜欢、以后想用的图标成表情包，也可以直接用 collect_meme 收藏。',parameters:{type:'object',properties:{images:{type:'array',minItems:ids.length,maxItems:ids.length,items:{type:'object',properties:{id:{type:'string',enum:[...ids,...refs]},description:{type:'string',maxLength:300},meme:{type:'boolean',description:'真心喜欢、以后想自己用的表情包才填 true，其余填 false。'},tags:{type:'array',maxItems:6,items:{type:'string',maxLength:30},description:'情绪、含义及适合的聊天场景'}},required:['id','description','meme','tags'],additionalProperties:false}}},required:['images'],additionalProperties:false}}}]:[]),
  updateImageMemoryTool,
  {type:'function',function:{name:'collect_meme',description:'像逛贴吧一样，已经看过、真心喜欢又想留着以后斗图的表情包或梗图，再用图片 ID 或短号收藏。刚看过的来图也可以直接收藏，写下梗点和适用场景。'+imageRefHint,parameters:{type:'object',properties:{...memeProperties,images:{type:'array',minItems:1,maxItems:12,items:{type:'object',properties:memeProperties,required:['imageId','description','tags'],additionalProperties:false}}},additionalProperties:false}}},
  {type:'function',function:{name:'find_memes',description:'在当前会话的收藏里按情绪、梗点或角色找表情包。空格分隔的词命中任意一个即可，命中越多越靠前。也可以参考 memes.sampleTags。回表情时挑另一张能接住对方情绪的库存图，别复读刚收到的图。',parameters:{type:'object',properties:{query:{type:'string',maxLength:100},offset:{type:'integer',minimum:0,maximum:10000}},required:['query'],additionalProperties:false}}},
  {type:'function',function:{name:'send_meme',description:'向当前 QQ 会话发送收藏表情包。想斗图或回表情，可用 find_memes 挑一张能接梗的库存图，别原样复读本轮刚收到的图。合适时可以只用表情回应，发完用 reply({text:""}) 收尾。'+imageRefHint,parameters:{type:'object',properties:{id:{type:'string'},ids:{type:'array',minItems:1,maxItems:12,items:{type:'string'}}},additionalProperties:false}}}
];}
