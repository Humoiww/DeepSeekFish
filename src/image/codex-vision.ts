import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import type {Config} from '../config.js';
import type {Store} from '../storage/db.js';
import {FishError} from '../types.js';
import {makeDir,safePath} from '../paths.js';
import {AppServerRunner} from '../codex/runner.js';
import {CodexRateLimitError} from '../codex/rate-limit.js';
import type {CodexQuotaMonitor} from '../codex/quota.js';
import {imageMime} from '../memory/people.js';
import {decodeMedia} from '../qq/media-decoder.js';
import {MAX_IMAGE_BYTES} from './limits.js';
import {codexVisionPrompt} from '../character.js';

export type VisionImage={bytes:Buffer;label?:string;mime?:string};
type VisionKind='meme'|'image';
export type VisionResult={sha256:string;description:string;kind?:VisionKind;cached:boolean;model?:string;omitted?:boolean};
export type VisionContext={conversation:string;user:string;hint?:string;signal?:AbortSignal};
export interface VisionInspector{
  cached?(sha256:string):VisionResult|undefined;
  inspect(images:VisionImage[],context:VisionContext):Promise<VisionResult[]>;
}
export type VisionRunner=Pick<AppServerRunner,'inspectImages'>;
export const VISION_LIMIT_NOTICE='本轮超过 6 张未缓存新图，仅优先识别前 6 张；如需细看请指定图片 ID。';
const visionFormat='输出严格 JSON：{"images":[{"index":1,"kind":"meme 或 image","description":"以【表情包】或【普通图片】开头的完整中文描述"}]}，每图独立，不引用其他图片或用户身份，每项不超过 6000 字。';
const withVisionFormat=(prompt:string)=>prompt+'\n'+visionFormat;
export const codexVisionInstructions=(root:string)=>withVisionFormat(codexVisionPrompt(root));
export const visionPromptHash=(prompt:string)=>createHash('sha256').update(prompt).digest('hex').slice(0,24);
const initialized=new WeakSet<Store>();
export function ensureVisionCache(store:Store){
  if(initialized.has(store))return;
  const migrate=()=>{
    const columns=store.db.prepare('PRAGMA table_info(codex_vision_cache)').all();
    if(columns.length&&!columns.some(column=>column.name==='prompt_hash')){
      store.db.exec('DROP TABLE codex_vision_cache');
    }
    store.db.exec(`CREATE TABLE IF NOT EXISTS codex_vision_cache(
      sha256 TEXT NOT NULL,prompt_hash TEXT NOT NULL,description TEXT NOT NULL,model TEXT,at INTEGER NOT NULL,
      PRIMARY KEY(sha256,prompt_hash));
      DELETE FROM codex_vision_cache WHERE prompt_hash IS NULL OR prompt_hash='';
    `);
  };
  if(store.db.isTransaction)migrate();
  else{store.transaction(migrate);initialized.add(store);}
}
export const visionSha256=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
export function cachedVision(store:Store,sha256:string,promptHash:string):VisionResult|undefined{
  ensureVisionCache(store);
  const row=store.db.prepare('SELECT description,model FROM codex_vision_cache WHERE sha256=? AND prompt_hash=?').get(sha256,promptHash);
  if(!row||typeof row.description!=='string'||!row.description.trim()||row.description.length>6000)return;
  return {sha256,...classified(row.description),cached:true,...(typeof row.model==='string'?{model:row.model}:{})};
}
export function saveVisionCache(store:Store,results:VisionResult[],promptHash:string,at=Date.now()){
  ensureVisionCache(store);
  const write=()=>{
    for(const result of results){
      if(result.omitted)continue;
      if(!/^[a-f0-9]{64}$/.test(result.sha256)||typeof result.description!=='string'||!result.description.trim()||result.description.length>6000)throw new FishError('CODEX_VISION_INVALID_RESULT');
      store.db.prepare('INSERT OR REPLACE INTO codex_vision_cache(sha256,prompt_hash,description,model,at) VALUES (?,?,?,?,?)')
        .run(result.sha256,promptHash,classified(result.description,result.kind).description,result.model?.slice(0,100)??null,at);
    }
    store.db.exec('DELETE FROM codex_vision_cache WHERE rowid NOT IN (SELECT rowid FROM codex_vision_cache ORDER BY at DESC,rowid DESC LIMIT 500)');
  };
  if(store.db.isTransaction)write();else store.transaction(write);
}
export function validateVisionImage(image:VisionImage){
  if(!image||!Buffer.isBuffer(image.bytes)||image.bytes.length<12||image.bytes.length>MAX_IMAGE_BYTES)throw new FishError('CODEX_VISION_IMAGE_LIMIT');
  const mime=imageMime(image.bytes);
  if(image.mime!==undefined&&image.mime!==mime)throw new FishError('CODEX_VISION_MIME_INVALID');
  if(image.label!==undefined&&(typeof image.label!=='string'||image.label.length>500))throw new FishError('CODEX_VISION_INPUT_INVALID');
  return mime;
}
export function decodeVisionBase64(base64:unknown,mime?:string,label?:string):VisionImage{
  if(typeof base64!=='string'||!base64.length||base64.length>Math.ceil(MAX_IMAGE_BYTES/3)*4||base64.length%4!==0||!/^[A-Za-z0-9+/]*={0,2}$/.test(base64))throw new FishError('CODEX_VISION_IMAGE_INVALID');
  const image={bytes:Buffer.from(base64,'base64'),mime,label};
  if(image.bytes.toString('base64')!==base64)throw new FishError('CODEX_VISION_IMAGE_INVALID');
  validateVisionImage(image);return image;
}

/** Resolve every cached image, but pay for at most six distinct new images. */
export async function inspectVisionBatch(images:VisionImage[],inspector:VisionInspector,context:VisionContext):Promise<VisionResult[]>{
  context.signal?.throwIfAborted();
  const unique=new Map<string,VisionImage>(),resolved=new Map<string,VisionResult>();
  const hashes=images.map(image=>{validateVisionImage(image);const sha=visionSha256(image.bytes);if(!unique.has(sha))unique.set(sha,image);return sha;});
  const pending:VisionImage[]=[],pendingHashes:string[]=[];
  for(const [sha,image] of unique){
    const cached=inspector.cached?.(sha);
    if(cached){resolved.set(sha,cached);continue;}
    if(pending.length<6){pending.push(image);pendingHashes.push(sha);}
    else resolved.set(sha,{sha256:sha,description:VISION_LIMIT_NOTICE,cached:false,omitted:true});
  }
  if(pending.length){
    const results=await inspector.inspect(pending,context);context.signal?.throwIfAborted();
    if(!Array.isArray(results))throw new FishError('CODEX_VISION_INVALID_RESULT');
    for(const sha of pendingHashes){
      const result=results.find(r=>r.sha256===sha);
      if(!result||result.omitted||typeof result.description!=='string'||!result.description.trim()||result.description.length>6000)throw new FishError('CODEX_VISION_INVALID_RESULT');
      resolved.set(sha,result);
    }
  }
  return hashes.map(sha=>resolved.get(sha)!);
}

/** The runner owns cache writes using the exact prompt it sent, including across the socket. */
export function createVisionInspector(root:string,store:Store,inspect:VisionInspector['inspect']):VisionInspector{
  ensureVisionCache(store);
  return {cached:sha=>cachedVision(store,sha,visionPromptHash(codexVisionPrompt(root))),inspect};
}

function classified(text:string,value?:unknown):{kind:VisionKind;description:string}{
  const trimmed=text.trim();
  const prefix=/^(?:【表情包\/梗图】|【表情包】|【梗图】|【普通图片】)/.exec(trimmed)?.[0];
  const kind=value==='meme'||value==='image'?value:prefix&&prefix!=='【普通图片】'?'meme':'image';
  const description=(kind==='meme'?'【表情包】':'【普通图片】')+trimmed.slice(prefix?.length??0);
  return {kind,description:description.slice(0,6000)};
}

function descriptions(text:string,count:number):ReturnType<typeof classified>[]{
  let value:any;
  try{value=JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/g,''));}catch{
    if(count===1&&text.trim()&&text.trim().length<=6000)return [classified(text)];
    throw new FishError('CODEX_VISION_INVALID_RESULT');
  }
  const rows=Array.isArray(value)?value:value?.images;
  if(!Array.isArray(rows)||rows.length!==count)throw new FishError('CODEX_VISION_INVALID_RESULT');
  return Array.from({length:count},(_,i)=>{
    const matches=rows.filter(row=>row?.index===i+1),description=matches[0]?.description;
    if(matches.length!==1||typeof description!=='string'||!description.trim()||description.length>6000)throw new FishError('CODEX_VISION_INVALID_RESULT');
    return classified(description,matches[0]?.kind);
  });
}

export async function runCodexVision(root:string,store:Store,images:VisionImage[],options:{cfg:Pick<Config,'codexTimeoutMs'>;signal?:AbortSignal;hint?:string;mock?:boolean;runner?:VisionRunner;quota?:Pick<CodexQuotaMonitor,'limited'>}):Promise<VisionResult[]>{
  if(!Array.isArray(images)||!images.length)throw new FishError('CODEX_VISION_INPUT_INVALID');
  ensureVisionCache(store);
  const content=codexVisionPrompt(root),promptHash=visionPromptHash(content);
  const timeout=AbortSignal.timeout(Math.min(options.cfg.codexTimeoutMs,90000)),signal=options.signal?AbortSignal.any([options.signal,timeout]):timeout;
  return inspectVisionBatch(images,{cached:sha=>cachedVision(store,sha,promptHash),async inspect(pending){
    const cwd=makeDir(root,'runtime/workspace/'+randomUUID());
    try{
      const paths:string[]=[],labels:{index:number;label:string;frames?:{index:number;atMs:number}[];pages?:number}[]=[];
      for(const [i,image] of pending.entries()){
        signal.throwIfAborted();const mime=validateVisionImage(image),decoded=await decodeMedia(image.bytes);signal.throwIfAborted();
        const animated=decoded.pages>1,ext=animated?'png':mime==='image/jpeg'?'jpg':mime.slice(6),file=safePath(cwd,'inspect-'+(i+1)+'.'+ext);
        let bytes=image.bytes;
        if(animated){
          const {default:sharp}=await import('sharp');
          const columns=Math.min(2,decoded.frames.length),rows=Math.ceil(decoded.frames.length/columns);
          bytes=await sharp({create:{width:columns*1024,height:rows*1024,channels:4,background:'#ffffff'}})
            .composite(decoded.frames.map((f,j)=>({input:f.png,left:j%columns*1024,top:Math.floor(j/columns)*1024}))).png().toBuffer();
        }
        fs.writeFileSync(file,bytes,{flag:'wx',mode:0o600});paths.push(file);
        labels.push({index:i+1,label:(image.label??'').slice(0,500),...(animated?{pages:decoded.pages,frames:decoded.frames.map(({index,atMs})=>({index,atMs}))}:{})});
      }
      signal.throwIfAborted();
      const prompt=withVisionFormat(content)+'\n'+JSON.stringify({images:labels,question:(options.hint??'').slice(0,500)});
      const response=options.mock?{text:JSON.stringify({images:pending.map((image,i)=>({index:i+1,description:'【Mock】'+imageMime(image.bytes)+' 图片 '+visionSha256(image.bytes).slice(0,12)+' 的客观画面描述（离线占位，未调用 Codex）。'}))}),model:'mock-codex-vision'}:
        await (options.runner??new AppServerRunner(root)).inspectImages(cwd,prompt,paths,signal);
      signal.throwIfAborted();const texts=descriptions(response.text,pending.length);
      const results=pending.map((image,i)=>({sha256:visionSha256(image.bytes),...texts[i],cached:false,...(response.model?{model:response.model}:{})}));
      saveVisionCache(store,results,promptHash);return results;
    }catch(error){if(error instanceof CodexRateLimitError)options.quota?.limited(error);throw error;}
    finally{
      fs.rmSync(cwd,{recursive:true,force:true});
      fs.rmSync(safePath(root,'runtime/tmp/codex-'+path.basename(cwd)),{recursive:true,force:true});
    }
  }},{conversation:'',user:'',hint:options.hint,signal});
}
