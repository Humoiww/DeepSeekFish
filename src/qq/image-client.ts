import {matchesResolvedImageRef} from './image-ref.js';
import {setTimeout as delay} from 'node:timers/promises';
import { request } from 'node:http';
import { safePath } from '../paths.js';
import { FishError,type Message } from '../types.js';
import type { ImagePlan } from '../web/images.js';
import type {ImageRequestText} from '../image/request-text.js';
import {verifyGeneratedImage} from '../image/generated.js';
import { verifyArtifact } from '../codex/verify.js';
import type { Artifact } from '../codex/artifacts.js';
import type { ImageSource } from './image-library.js';
import {catalogPath,type CatalogFile} from './file-library.js';
import {ProviderError} from '../diagnostics.js';
import type {VisionImage,VisionResult} from '../image/codex-vision.js';

export const qqBrokerSocket=(root:string)=>safePath(root,'runtime/broker/qq.sock');
export class QQImageClient {
  constructor(private root:string){}
  private call(body:unknown,timeout=20000,signal?:AbortSignal,maxBytes=65536):Promise<any>{
    return new Promise((resolve,reject)=>{
      const data=JSON.stringify(body),req=request({socketPath:qqBrokerSocket(this.root),path:'/',method:'POST',signal,
        headers:{'content-type':'application/json','content-length':Buffer.byteLength(data)}},res=>{
        const chunks:Buffer[]=[];let bytes=0;
        res.on('data',(chunk:Buffer)=>{bytes+=chunk.length;if(bytes>maxBytes){res.destroy();return;}chunks.push(chunk);});
        res.on('error',()=>reject(new FishError('QQ_IMAGE_BROKER_UNAVAILABLE')));
        res.on('end',()=>{try{const value=JSON.parse(Buffer.concat(chunks).toString('utf8'));if(res.statusCode!==200)throw new ProviderError(value.error??'QQ_IMAGE_BROKER_FAILED',value.diagnostic??{});resolve(value);}catch(e){reject(e instanceof FishError?e:new FishError('QQ_IMAGE_BROKER_FAILED'));}});
      });
      req.setTimeout(timeout,()=>req.destroy());req.on('error',()=>reject(new FishError('QQ_IMAGE_BROKER_UNAVAILABLE')));req.end(data);
    });
  }
  status(message:Message,signal?:AbortSignal){return this.call({op:'status',conversation:message.group,user:message.user},20000,signal);}
  list(message:Message,source:ImageSource='all',offset=0,signal?:AbortSignal,query?:string){return this.call({op:'list',conversation:message.group,user:message.user,source,offset,query},20000,signal);}
  view(message:Message,imageIds:string[],signal?:AbortSignal){return this.call({op:'view',conversation:message.group,user:message.user,referenceIds:imageIds},20000,signal,18000000);}
  async importWorkspace(owner:string,path:string,signal:AbortSignal,sha256?:string):Promise<{id:string;ref:string;label:string;source:'workspace';alreadyInLibrary:boolean}>{
    const body={op:'workspace_image',conversation:'private:'+owner,user:owner,path,sha256};
    try{return await this.call(body,110000,signal);}
    catch(error){
      signal.throwIfAborted();
      if(!(error instanceof FishError)||error.code!=='QQ_IMAGE_BROKER_UNAVAILABLE')throw error;
      await delay(500,undefined,{signal});
      return this.call(body,110000,signal);
    }
  }
  listFiles(message:Message,offset=0,signal?:AbortSignal){return this.call({op:'files',conversation:message.group,user:message.user,offset},20000,signal);}
  async resolveFile(message:Message,fileId:string,signal?:AbortSignal):Promise<CatalogFile>{
    const file=await this.call({op:'file',conversation:message.group,user:message.user,fileId},20000,signal);
    if(!matchesResolvedImageRef(fileId,file))throw new FishError('FILE_NOT_AVAILABLE');catalogPath(this.root,file);return file;
  }
  generate(message:Message,plan:Partial<ImagePlan>,timeout:number,signal?:AbortSignal,referenceIds:string[]=[],options?:ImageRequestText){
    return this.call({op:'image',conversation:message.group,user:message.user,messageId:message.id,request:message.text,plan,referenceIds,withoutReference:options?.withoutReference,referenceNotes:options?.referenceNotes,context:options?.context},timeout+45000,signal);
  }
  async inspectVision(conversation:string,user:string,images:VisionImage[],hint?:string,signal?:AbortSignal):Promise<VisionResult[]>{
    const result=await this.call({op:'vision',conversation,user,images:images.map(({bytes,mime,label})=>({base64:bytes.toString('base64'),mime,label})),hint},105000,signal,262144);
    if(!Array.isArray(result.images))throw new FishError('CODEX_VISION_INVALID_RESULT');
    return result.images;
  }
  verifiedImage(id:string,manifest:Artifact,maxBytes:number):string{
    if(!/^[0-9a-f-]{36}$/.test(id)||!['image.png','image.gif'].includes(manifest?.name))throw new FishError('INVALID_IMAGE_MANIFEST');
    const file=safePath(this.root,'runtime/outputs/'+id+'/'+manifest.name);verifyArtifact(file,manifest,maxBytes);return verifyGeneratedImage(this.root,'runtime/outputs/'+id+'/'+manifest.name,maxBytes);
  }
}
