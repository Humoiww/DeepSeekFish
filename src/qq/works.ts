import type {DatabaseSync} from 'node:sqlite';
import {codexVisionPrompt} from '../character.js';
import {visionPromptHash} from '../image/codex-vision.js';
import {redact} from '../storage/db.js';
import {FishError} from '../types.js';
import {mediaShortRef} from './image-ref.js';

export type WorkOrigin='astra'|'studio'|'manual';
export type WorkType='reference'|'preview'|'render'|'storyboard'|'keyframe'|'final';
export type WorkInfo={title:string;project?:string;creator?:'Astra'|'肥鱼';type:WorkType;verified:boolean;importedAt:number};
type WorkspaceMeta={label:string;project?:string;creator?:WorkInfo['creator'];type?:WorkType;verified?:boolean;importedAt:number;sha256:string};
const clean=(s:string)=>redact(s).replace(/[\p{C}<>]/gu,' ').replace(/\b\d{6,}\b/g,'…').trim().slice(0,100);
const reference=/(?:whalechan-reference|(?:^|[/_. -])refs?(?:erence)?(?:$|[/_. -])|设定图|参考图|三视图)/i;

export function workMetadata(path:string,sha256:string,origin:WorkOrigin):WorkspaceMeta{
 const parts=path.split('/'),file=parts.pop()!.replace(/\.(png|jpe?g|webp)$/i,'');
 const project=clean(parts[0]==='video-studio'&&parts[1]==='projects'?parts[2]??'':parts[0]??'')||undefined;
 const type:WorkType=reference.test(path)?'reference':/storyboard|分镜/i.test(file)?'storyboard':
  /key[-_ ]?frame|关键帧|(?:^|[/_-])frames?[/_-]?\d+/i.test(path)?'keyframe':
  /preview|草稿|预览|draft/i.test(file)?'preview':/final|成品|最终/i.test(file)?'final':
  /blender|render|渲染/i.test(path)?'render':origin==='astra'?'final':'preview';
 const creator=origin==='astra'?'Astra':origin==='studio'?'肥鱼':undefined;
 const label=clean(project&&type==='storyboard'?project+' 分镜图':file)||'工作区图片';
 return {label,project,type,creator,verified:origin!=='manual',sha256,importedAt:Date.now()};
}

export function workInfo(w:WorkspaceMeta):WorkInfo{
 return {title:clean(w.label),project:w.project,creator:w.creator,type:w.type??(reference.test(w.label)?'reference':'preview'),
  verified:w.verified===true,importedAt:w.importedAt};
}

// Imported works have no QQ message id. Reads/retries must not change their creation order.
export function recentWorks(db:DatabaseSync,conversation:string,root?:string){
 const rows=db.prepare("SELECT rowid,meta,tags FROM qq_media WHERE conversation=? AND json_extract(meta,'$.workspace.label') IS NOT NULL ORDER BY json_extract(meta,'$.workspace.importedAt') DESC,rowid DESC LIMIT 5").all(conversation);
 const lookup=root&&rows.length?visionLookup(root,db):undefined;
 return rows.map(row=>{
  const w:WorkspaceMeta=JSON.parse(String(row.meta)).workspace;
  const text=normalize(w.label+' '+(lookup?.(w.sha256)??''));
  const tags=new Set((JSON.parse(String(row.tags)) as string[]).slice(0,4).map(clean));
  for(const term of ['3D','挥手','近景','远景','全身','微笑','侧面','背面','正面','特写','三视图']){
   if(text.includes(term.toLowerCase()))tags.add(term);
  }
  return {ref:mediaShortRef(Number(row.rowid)),...workInfo(w),tags:[...tags].slice(0,6)};
 });
}

// Only enrich a scoped catalog entry with its matching vision prompt and digest.
// Raw cache descriptions stay local. They may contain transcribed instructions.
export function visionLookup(root:string,db:DatabaseSync){
 if(!db.prepare("SELECT 1 FROM pragma_table_info('codex_vision_cache') WHERE name='prompt_hash'").get())return ()=>undefined;
 const prompt=visionPromptHash(codexVisionPrompt(root));
 const read=db.prepare('SELECT description FROM codex_vision_cache WHERE sha256=? AND prompt_hash=?');
 return (sha?:string)=>sha?read.get(sha,prompt)?.description as string|undefined:undefined;
}

export type SearchImage={id:string;ref?:string;source:string;label:string;observedAt?:number;work?:WorkInfo;
 tags?:string[];format?:string;meme?:boolean;vision?:string};
const purposes:Record<WorkType,string>={
 reference:'设定图 参考图 三视图 reference',preview:'预览 草稿 preview',render:'渲染 成品 render',
 storyboard:'分镜 storyboard',keyframe:'关键帧 keyframe',final:'最终 成品 final'
};
const normalize=(s:string)=>s.normalize('NFKC').toLowerCase()
 .replace(/(?:astra\s*)?龙姐/g,'astra').replace(/三维|3\s*d/g,'3d').replace(/挥挥手|挥挥|招手/g,'挥手')
 .replace(/表情包|动图/g,'gif').replace(/storyboard/g,'分镜').replace(/key[-_ ]?frame/g,'关键帧');
const words=new Intl.Segmenter('zh',{granularity:'word'});
const filler=/^(?:了|你的|我的|上回|得|的|那|张|那个|这个|这|一|个|图|图片|图像|之前|上次|最新|最近|原图|一下|做|做的|做了|你|我|一下子|请|帮|给|发|发给|给我|发来|找|找找|把|翻|翻出|出来|来|有|在|看|看看|要|一个|是|里|呢|吧|再|给你|那张|这张|作品|工作区|视频|龙|姐)$/;
export function searchTerms(text:string){
 const s=normalize(text).replace(/不是这张|发给我|翻出来|找出来|拿出来|帮我|你应该有|那一张|看一下|做的|做过的|上次|上回|上一张|最近|最新|刚才|工作区|那张|这张/g,' ')
  .replace(/(astra|3d|blender|gif|肥鱼|挥手|设定图|参考图|三视图|分镜|关键帧|渲染|预览|成品|截图|近景|讨token|[a-z0-9]+(?:[_-][a-z0-9]+)+)/g,' $1 ');
 const terms=new Set<string>();
 for(const word of s.split(/\s+/)){
  if(/^[a-z0-9_-]+$|^(?:肥鱼|挥手|分镜|预览|渲染|设定图|参考图|三视图|关键帧|讨token)$/.test(word)){terms.add(word);continue;}
  for(const part of words.segment(word))if(part.isWordLike&&!filler.test(part.segment))terms.add(part.segment);
 }
 return [...terms].slice(0,20);
}

export function searchImages<T extends SearchImage>(images:T[],query:string){
 if(typeof query!=='string'||!query.trim()||query.length>300)throw new FishError('IMAGE_CATALOG_QUERY_INVALID');
 const terms=searchTerms(query),q=normalize(query);
 const scope=/工作区/.test(q),wantAstra=terms.includes('astra'),want3d=terms.includes('3d');
 const wantRef=/参考图|设定图|三视图/.test(q);
 const wantMeme=/讨token|gif/.test(q)||/表情/.test(q)&&!wantAstra&&!want3d&&!scope;
 const wantType=/分镜/.test(q)?'storyboard':/关键帧/.test(q)?'keyframe':/预览/.test(q)?'preview':undefined;
 const details=terms.filter(t=>!['astra','3d','blender','gif','分镜','关键帧','渲染','预览','成品'].includes(t));
 const ranked=images.flatMap(image=>{
  const w=image.work,ref=w?.type==='reference'||image.source==='character';
  if(scope&&!w||wantAstra&&w?.creator!=='Astra'||wantType&&w?.type!==wantType||
     wantRef&&!ref||!wantRef&&ref&&(want3d||wantAstra||/挥手|渲染|成品|分镜|关键帧/.test(q)))return [];
  if(wantMeme&&!image.meme&&image.format!=='gif'&&!/表情包|动图/.test(image.label))return [];
  const text=normalize([image.ref,image.label,w?.title,w?.project,w?.creator,w&&purposes[w.type],image.format,
   image.meme?'表情包':'',...image.tags??[]].join(' '));
  const vision=normalize(image.vision??'');
  const missing3d=want3d&&!/3d|blender/.test(text+' '+vision);
  const matched=terms.filter(t=>text.includes(t)||vision.includes(t)||t==='3d'&&text.includes('blender'));
  // Keep identifiers and provenance exact. Descriptions can miss visual details.
  const missing=terms.filter(t=>!matched.includes(t));
  if(missing.some(t=>/^(?:[a-z]+[0-9]+|[a-z0-9]+(?:[_-][a-z0-9]+)+)$/.test(t)))return [];
  const fallback=missing3d||missing.some(t=>/^(?:挥手|近景|截图)$/.test(t))||
   details.length>0&&!details.some(t=>matched.includes(t));
  if(!matched.length&&!scope&&!wantType&&!wantRef&&!(/作品/.test(q)&&w))return [];
  const score=matched.reduce((n,t)=>n+(text.includes(t)?6:3)+(vision.includes(t)?2:0),0)
    +(w?.verified?2:0)+(wantRef&&image.id==='character'?5:0)+(wantMeme&&image.meme?3:0)
    +(image.ref?.toLowerCase()===q.trim()?1000:0);
  return [{image,matched,score,fallback,missing}];
 });
 const exact=ranked.filter(r=>!r.fallback);
 return (exact.length?exact:ranked).sort((a,b)=>b.score-a.score||(b.image.work?.importedAt??b.image.observedAt??0)-(a.image.work?.importedAt??a.image.observedAt??0));
}
