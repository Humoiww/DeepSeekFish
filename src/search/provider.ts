import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import type { Config } from '../config.js';
import { Ledger } from '../budget/ledger.js';
import { FishError,codeOf } from '../types.js';
import {ProviderError,diagnosticSafe} from '../diagnostics.js';
import { boundedJson,errorBody } from '../agent/model.js';
import { pageEvidence } from './evidence.js';

export interface SearchResult { title:string; url:string; snippet:string; summary?:string; date?:string|null; siteName?:string|null; retrievedAt?:string }
export type WebCharge={requests:number;chargedCny:number;cached:boolean;uncertain?:boolean;reservationId?:string};
export const searchEvidence=(results:SearchResult[])=>({source:'DeepSeek Search',evidence:'search_index',latestVerified:false,notice:'搜索排序不代表时间顺序；确认最新内容需读取原站列表及发布时间。',results,billing:(results as any).billing});
export interface FetchedPage {url:string;title:string;content:string;truncated:boolean;fetchedAt:string}
export interface SearchProvider { search(query:string):Promise<SearchResult[]>;fetch?(url:string):Promise<FetchedPage> }
/** No arbitrary URL fetching: only a fixed official API. IPv6 literals fail closed. */
export function publicUrlIssue(raw:string):'format'|'protocol'|'credentials'|'port'|'host'|undefined{
  try {
    const u=new URL(raw),host=u.hostname.toLowerCase().replace(/\.$/,'');
    if (!['https:','http:'].includes(u.protocol)) return 'protocol';
    if (u.username||u.password) return 'credentials';
    if (u.port&&!['80','443'].includes(u.port)) return 'port';
    if (!host.includes('.')||host.includes(':')||host.startsWith('[')||/\.(localhost|local|internal|lan|home|test|invalid)$/.test(host)) return 'host';
    if (isIP(host)) {
      const [a,b]=host.split('.').map(Number);
      if(a===0||a===10||a===127||a===169&&b===254||a===172&&b>=16&&b<=31||a===192&&b===168||a===100&&b>=64&&b<=127||a>=224||a===198&&[18,19].includes(b)||a===192&&b===0) return 'host';
    }else if(!/^[a-z0-9.-]+$/.test(host)){
      return 'host';
    }
  } catch { return 'format'; }
}
export function publicUrl(raw:string):boolean{return publicUrlIssue(raw)===undefined;}
export class DeepSeekSearchProvider implements SearchProvider {
  constructor(private credential:string|(()=>string), private cfg:()=>Config, private http:typeof fetch=fetch) {}
  private async check(response:Response,operation:'SEARCH'|'FETCH',key:string){
    if(response.ok)return;
    const body=await errorBody(response).catch(()=>null);
    const reason=body?.error?.message??body?.message??(typeof body?.error==='string'?body.error:undefined);
    const details:Record<string,unknown>={httpStatus:response.status,stage:operation==='SEARCH'?'search_response':'fetch_response'};
    if(typeof reason==='string'&&!/^\s*</.test(reason)){
      details.providerMessage=diagnosticSafe(reason.replaceAll(key,'[凭据省略]').split('\n')[0].slice(0,360));
    }
    throw new ProviderError(operation+'_HTTP_'+response.status,details);
  }
  async search(query:string):Promise<SearchResult[]> {
    const key=typeof this.credential==='string'?this.credential:this.credential();
    if (!key) throw new FishError('DEEPSEEK_KEY_MISSING');
    const res=await this.http('https://api.deepseek.com/v1/tools/search',{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(this.cfg().searchTimeoutMs),
      headers:{authorization:'Bearer '+key,'content-type':'application/json'},
      body:JSON.stringify({query,count:this.cfg().searchCount,need_content:false}),
    });
    await this.check(res,'SEARCH',key);
    const data=await boundedJson(res);
    if(!Array.isArray(data.results))throw new FishError('SEARCH_INVALID_RESPONSE');
    const results=data.results.filter((r:any)=>typeof r.url==='string'&&publicUrl(r.url)).slice(0,this.cfg().searchCount).map((r:any)=>({
      title:String(r.title??'').slice(0,120),url:r.url.slice(0,8192),snippet:String(r.snippet??r.summary??'').slice(0,500),
      summary:String(r.summary??r.snippet??'').slice(0,1200),date:typeof r.date==='string'?r.date.slice(0,50):null,siteName:typeof r.site_name==='string'?r.site_name.slice(0,120):null,
    }));
    Object.defineProperty(results,'billable',{value:data.results.length>0});return results;
  }
  async fetch(url:string):Promise<FetchedPage>{
    const key=typeof this.credential==='string'?this.credential:this.credential();
    if(!key)throw new FishError('DEEPSEEK_KEY_MISSING');
    if(typeof url!=='string'||url.length>8192||!publicUrl(url))throw new FishError('FETCH_PUBLIC_URL_REQUIRED');
    const res=await this.http('https://api.deepseek.com/v1/tools/fetch',{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(this.cfg().searchTimeoutMs),
      headers:{authorization:'Bearer '+key,'content-type':'application/json'},body:JSON.stringify({url}),
    });
    await this.check(res,'FETCH',key);
    const data=await boundedJson(res);
    if(typeof data.title!=='string'||typeof data.content!=='string')throw new FishError('FETCH_INVALID_RESPONSE');
    return {url,title:data.title.slice(0,200),content:data.content.slice(0,200000),truncated:data.content.length>200000,fetchedAt:new Date().toISOString()};
  }
}
export class MockSearchProvider implements SearchProvider {
  async search(query:string):Promise<SearchResult[]> { return [{title:'Mock 搜索：'+query,url:'https://example.com/mock',snippet:'这是离线测试结果。'}]; }
  async fetch(url:string):Promise<FetchedPage>{return {url,title:'Mock 网页',content:'这是离线网页正文。',truncated:false,fetchedAt:new Date().toISOString()};}
}
export class SearchService {
  private pending=new Map<string,Promise<unknown>>();
  constructor(private provider:SearchProvider,private ledger:Ledger,private cfg:()=>Config) {}
  async search(query:string,group:string,user:string,fresh=false,charge?:(usage:WebCharge)=>void):Promise<SearchResult[]> {
    if(!this.cfg().search)throw new FishError('SEARCH_DISABLED');
    if(typeof query!=='string')throw new FishError('SEARCH_QUERY_LENGTH');
    query=query.trim();
    if([...query].length<1||[...query].length>128)throw new FishError('SEARCH_QUERY_LENGTH');
    // A search query is text sent to the fixed API, not a URL fetched by this host.
    if(typeof fresh!=='boolean')throw new FishError('INVALID_TOOL_ARGS');
    return this.cached<SearchResult[]>('search:'+query+'|'+this.cfg().searchCount,group,user,async()=>{
      const results=await this.provider.search(query),retrievedAt=new Date().toISOString();
      for(const result of results)result.retrievedAt=retrievedAt;return results;
    },fresh,charge);
  }
  async fetch(url:string,group:string,user:string,offset=0,fresh=false,charge?:(usage:WebCharge)=>void){
    if(!this.cfg().search)throw new FishError('SEARCH_DISABLED');
    if(typeof url!=='string'||url.length>8192||!publicUrl(url))throw new FishError('FETCH_PUBLIC_URL_REQUIRED');
    if(/\.(png|jpe?g|gif|webp|bmp|ico|svg|avif)$/i.test(new URL(url).pathname))throw new ProviderError('FETCH_IMAGE_URL_NOT_SUPPORTED',{stage:'fetch_page',reason:'fetch_page 只能抓取网页文本正文，不能下载图片；下图片请用 download_image 或换其他来源。'});
    if(!Number.isSafeInteger(offset)||offset<0||offset>200000)throw new FishError('FETCH_OFFSET_INVALID');
    const normalized=new URL(url);normalized.hash='';url=normalized.href;
    if(!this.provider.fetch)throw new FishError('FETCH_UNAVAILABLE');
    if(typeof fresh!=='boolean')throw new FishError('INVALID_TOOL_ARGS');
    const page=await this.cached<FetchedPage>('fetch:'+url,group,user,()=>this.provider.fetch!(url),fresh,charge);
    const content=page.content.slice(offset,offset+6000),nextOffset=offset+content.length<page.content.length?offset+content.length:null;
    return {...page,...pageEvidence(page.title,page.content),content,offset,totalCharacters:page.content.length,nextOffset,truncated:nextOffset!==null||page.truncated};
  }
  private async cached<T extends object>(identity:string,group:string,user:string,operation:()=>Promise<T>,fresh=false,charge?:(usage:WebCharge)=>void):Promise<T>{
    const withBilling=(result:T,billing:WebCharge):T=>Object.assign(Array.isArray(result)?[...result]:{...result},{billing}) as T;
    const free:WebCharge={requests:0,chargedCny:0,cached:true};
    const key=createHash('sha256').update(identity).digest('hex');
    const cached=this.ledger.store.db.prepare('SELECT value FROM cache WHERE key=? AND expires>?').get(key,Date.now()) as any;
    if(cached&&!fresh){charge?.(free);return withBilling(JSON.parse(cached.value),free);}
    const running=this.pending.get(key);if(running){charge?.(free);return withBilling(await running as T,free);}
    const pending=(async()=>{
      const id=this.ledger.reserve('search',group,user);
      let billed:boolean|undefined;
      try{
        const result=await operation();billed=(result as any)?.billable??(Array.isArray(result)?result.length>0:!!(result as any)?.content?.trim());
        this.ledger.store.db.prepare('INSERT OR REPLACE INTO cache VALUES (?,?,?)').run(key,Date.now()+600000,JSON.stringify(result));
        return withBilling(result,{requests:1,chargedCny:billed?0.005:0,cached:false,reservationId:id});
      }catch(e){if(/^(SEARCH|FETCH)_HTTP_/.test(codeOf(e)))billed=false;this.ledger.error();throw e;}finally{this.ledger.settleSearch(id,billed);charge?.({requests:1,chargedCny:this.ledger.receipt(id)?.amountCny??0,cached:false,uncertain:billed===undefined,reservationId:id});}
    })();
    this.pending.set(key,pending);try{return await pending;}finally{this.pending.delete(key);}
  }
}
