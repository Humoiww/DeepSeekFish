import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { safePath } from '../paths.js';
import { Store } from '../storage/db.js';
import { FishError } from '../types.js';
import { dayStart } from '../memory/journal.js';
import { resolveCharacterReference } from '../image/character-reference.js';
import { readReference,type SelectedReference } from '../image/references.js';
import {generatedImage,generatedInfo} from '../image/generated.js';
import {MAX_IMAGE_BYTES,MAX_IMAGE_REFERENCES,MAX_VISION_ORIGINAL_BYTES} from '../image/limits.js';
import {needsImageReference} from '../image/request-text.js';
import type {ImagePlan} from '../web/images.js';
import {ProviderError} from '../diagnostics.js';
import {searchImages,workInfo,visionLookup,type SearchImage} from './works.js';
import {assetShortRef,generatedShortRef,imageRefHint,imageRefSuggestions,mediaShortRef,resolveImageRef} from './image-ref.js';

export type ImageSource='all'|'character'|'avatar'|'qzone'|'generated'|'received'|'collected'|'web'|'workspace';
export interface LibraryImage extends SearchImage {id:string;ref?:string;source:Exclude<ImageSource,'all'>;label:string;owner?:string;postId?:string;position?:number;observedAt?:number;messageId?:string;sourceImageId?:string;sourceUrl?:string;path:string;format?:string;animated?:boolean;frames?:number}
function available(image:LibraryImage){
  try{const st=fs.lstatSync(image.path);return st.isFile()&&st.nlink===1&&st.size>=12&&st.size<=MAX_IMAGE_BYTES;}catch{return false;}
}
export class QQImageLibrary{
  constructor(private root:string,private broker:Store){}
  entries(conversation:string,user:string,search=false):LibraryImage[]{
    const images:LibraryImage[]=[];
    try{images.push({id:'character',ref:'character',source:'character',label:'鲸酱当前角色设定图',path:resolveCharacterReference(this.root)});}catch{}
    let assetIndex=0;
    for(const folder of ['assets/character','runtime/character']){
      const dir=safePath(this.root,folder);if(!fs.existsSync(dir))continue;
      for(const name of fs.readdirSync(dir).sort().slice(0,40)){
        if(!/\.(?:png|jpe?g|gif|webp)$/i.test(name)||name==='whalechan-reference.png')continue;
        const relative=folder+'/'+name;
        images.push({id:'asset-'+createHash('sha256').update(relative).digest('hex').slice(0,20),ref:assetShortRef(++assetIndex),source:'character',label:name,path:safePath(this.root,relative)});
      }
    }
    let db:DatabaseSync|undefined;
    try{
      const file=safePath(this.root,'runtime/data/fish.sqlite');if(fs.existsSync(file))db=new DatabaseSync(file,{readOnly:true});
      db?.exec('PRAGMA busy_timeout=2000');
      if(db?.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='qq_media'").get()){
        const vision=search?visionLookup(this.root,db):undefined;
        // High chat volume must not evict the work catalog or make an existing ref unresolvable.
        const received=db.prepare(`WITH scoped AS (
          SELECT rowid,id,path,description,tags,observed,meme,meta,json_extract(meta,'$.workspace.label') AS work
          FROM qq_media WHERE conversation=?
        ), chat AS (
          SELECT * FROM scoped WHERE work IS NULL AND (observed>=? OR meme=1 OR json_extract(meta,'$.web.url') IS NOT NULL)
          ORDER BY observed DESC,rowid DESC LIMIT 500
        )
        SELECT * FROM scoped WHERE work IS NOT NULL UNION ALL SELECT * FROM chat ORDER BY observed DESC,rowid DESC`)
          .all(conversation,dayStart()-86400000) as {rowid:number;id:string;path:string;description:string;tags:string;observed:number;meme:number;meta:string}[];
        for(const row of received){
          if(!/^media-[a-f0-9]{32}$/.test(row.id)||!['png','jpeg','gif','webp'].some(ext=>row.path==='runtime/memory/media/'+row.id+'/original.'+ext))continue;
          const {sourceImageId,web,workspace,sha256,mime}=JSON.parse(row.meta);
          if(workspace&&conversation!=='private:'+user)continue;
          const info={tags:JSON.parse(row.tags) as string[],meme:!!row.meme,format:mime?.split('/')[1],
            work:workspace?workInfo(workspace):undefined,vision:vision?.(workspace?.sha256??sha256)};
          images.push({...info,id:row.id,ref:mediaShortRef(row.rowid),source:workspace?'workspace':row.meme&&sourceImageId?'collected':web?'web':'received',sourceImageId,sourceUrl:web?.url,label:(workspace?'Windows 工作区：':web?'网页下载图片：':sourceImageId?'图库收藏表情：':row.meme?'聊天表情包：':'聊天图片：')+(row.description||workspace?.label||web?.url||''),observedAt:row.observed,path:safePath(this.root,row.path)});
        }
      }
      for(const [table,kind] of [['qzone_observations','qzone'],['person_observations','avatar']] as const){
        if(!db?.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table))continue;
        const rows=db.prepare('SELECT id,person,observed,data FROM '+table+' WHERE conversation=?'+(kind==='avatar'?' AND person=?':'')+' AND observed>=? ORDER BY observed DESC,rowid DESC LIMIT 30').all(conversation,...(kind==='avatar'?[user]:[]),dayStart()-86400000) as {id:string;person:string;observed:number;data:string}[];
        const seen=new Set<string>();
        for(const row of rows){
          const data=JSON.parse(row.data),owner=row.person;if(!/^[1-9]\d{0,19}$/.test(owner))continue;
          const append=(id:string,label:string,relative:unknown,extra:Partial<LibraryImage>={})=>{
            if(typeof relative!=='string'||!relative.startsWith('runtime/memory/people/'+owner+'/')||seen.has(id))return;
            seen.add(id);images.push({id,source:kind,label,owner,observedAt:row.observed,path:safePath(this.root,relative),...extra});
          };
          if(kind==='avatar')append('avatar-'+row.id,'对方 QQ 头像（不是空间动态）',data.avatar);
          else for(const post of data.posts??[])for(const [i,m] of (post.media??[]).entries()){
            if(m.status!=='downloaded'||post.owner!==undefined&&post.owner!==owner)continue;
            append('qzone-'+owner+'-'+post.id+'-'+i,'QQ '+owner+' 空间第'+post.position+'条'+(m.kind==='video_cover'?'视频封面':'配图')+'：'+String(post.text??'').slice(0,90),m.path,{postId:post.id,position:post.position});
          }
        }
      }
    }finally{db?.close();}
    if(!this.broker.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='qq_image_requests'").get())return images.filter(available);
    const rows=this.broker.db.prepare("SELECT rowid,image_id,message_id FROM qq_image_requests WHERE conversation=? AND state='completed' ORDER BY rowid DESC LIMIT 40").all(conversation) as {rowid:number;image_id:string;message_id:string}[];
    for(const [i,row] of rows.entries()){
      let file:string;try{file=generatedImage(this.root,row.image_id,MAX_IMAGE_BYTES);}catch{continue;}
      let observedAt:number|undefined;try{observedAt=fs.statSync(file).mtimeMs;}catch{}
      images.push({id:'generated-'+row.image_id,ref:generatedShortRef(row.rowid),source:'generated',label:i===0?'当前聊天最新生成的图片':'当前聊天倒数第'+(i+1)+'张生成图',position:i+1,observedAt,messageId:row.message_id,path:file,...generatedInfo(file)});
    }
    return images.filter(available);
  }
  list(conversation:string,user:string,source:ImageSource='all',offset=0,query?:string){
    if(!['all','character','avatar','qzone','generated','received','collected','web','workspace'].includes(source)||!Number.isInteger(offset)||offset<0||offset>1000)throw new FishError('IMAGE_CATALOG_QUERY_INVALID');
    const entries=this.entries(conversation,user,query!==undefined).filter(i=>source==='all'||i.source===source);
    const all=query===undefined?entries:searchImages(entries,query).map(({image,matched,fallback,missing})=>({...image,matched,...(fallback?{fallback,missing}:{})}));
    const page=all.slice(offset,offset+12);
    return {canAttachOriginals:true,images:page.map(({path,vision,...image})=>image),total:all.length,nextOffset:offset+12<all.length?offset+12:null};
  }
  missingReferences(conversation:string,user:string,ids:unknown,request:string,plan:Partial<ImagePlan>,context?:string,withoutReference?:boolean){
    if(withoutReference!==undefined&&(typeof withoutReference!=='boolean'||withoutReference&&(!Array.isArray(ids)||ids.length)))
      throw new FishError('IMAGE_REFERENCE_IDS_INVALID');
    if(withoutReference)return;
    if(!Array.isArray(ids)||ids.length||!needsImageReference(request,plan,context))return;
    let didYouMean:ReturnType<typeof imageRefSuggestions>=[];
    try{
      const entries=this.entries(conversation,user);
      const character=entries.find(image=>image.id==='character');
      const recent=entries.filter(image=>image.id!=='character'&&image.ref)
        .sort((a,b)=>(b.observedAt??0)-(a.observedAt??0)).slice(0,character?3:4);
      didYouMean=imageRefSuggestions(character?[...recent,character]:recent);
    }catch{} // Catalog lookup cannot turn a guarded request into a generation.
    return {
      ok:false as const,isError:true as const,error:'IMAGE_REFERENCE_REQUIRED',field:'referenceIds',
      reason:'你的描述提到了参考已有图片或上一张图，但 referenceIds 为空。',
      hint:'改图请补填图库 ID。确认不参考已有图时，用 referenceIds=[] 和 withoutReference=true 重新调用。',
      didYouMean
    };
  }
  select(conversation:string,user:string,ids:unknown,limit=MAX_IMAGE_REFERENCES):(SelectedReference&{ref?:string})[]{
    if(!Array.isArray(ids)||ids.length>limit||ids.some(id=>typeof id!=='string'||id.length>180)||new Set(ids).size!==ids.length)throw new FishError('IMAGE_REFERENCE_IDS_INVALID');
    if(!ids.length)return [];
    const entries=this.entries(conversation,user);
    const selected=ids.map(id=>{
      const result=resolveImageRef(id,entries);
      const found=result.ok?result.candidate:id.startsWith('qzone-')?entries.find(i=>i.owner===user&&i.id==='qzone-'+user+'-'+id.slice(6)):undefined;
      if(!found)throw new ProviderError('IMAGE_REFERENCE_NOT_AVAILABLE',{stage:'select_images',invalidId:id,didYouMean:result.ok?[]:result.didYouMean,hint:imageRefHint});
      return {id:found.id,...(found.ref?{ref:found.ref}:{}),label:found.label,path:found.path};
    });
    if(new Set(selected.map(item=>item.id)).size!==selected.length)throw new FishError('IMAGE_REFERENCE_IDS_INVALID');
    return selected;
  }
  view(conversation:string,user:string,ids:unknown){
    const selected=this.select(conversation,user,ids,3);let budget=12582912;
    return {images:selected.map(item=>{
      const relative=item.path.slice(this.root.length+1),originalBytes=fs.lstatSync(item.path).size;
      // Media ingestion already creates bounded frame previews. Keep the full
      // original available to GPT while avoiding a huge base64 vision response.
      const preview=originalBytes>MAX_VISION_ORIGINAL_BYTES&&/^media-[a-f0-9]{32}$/.test(item.id)&&relative.startsWith('runtime/memory/media/'+item.id+'/original.');
      const {bytes,mime}=readReference(this.root,preview?'runtime/memory/media/'+item.id+'/frame-0.png':relative);budget-=bytes.length;
      if(budget<0)throw new FishError('IMAGE_REFERENCE_LIMIT');
      return {id:item.id,...(item.ref?{ref:item.ref}:{}),label:item.label,mime,data:bytes.toString('base64'),...(preview?{preview:true,originalBytes,originalRetained:true}: {})};
    })};
  }
}
