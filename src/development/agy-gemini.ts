import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import dns from 'node:dns/promises';
import {isIP} from 'node:net';
import {randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {safePath,writePrivateAtomic} from '../paths.js';
import {publicAddress} from '../search/public-web.js';
import {publicUrl} from '../search/provider.js';
import {diagnosticSafe} from '../diagnostics.js';
import {linuxExecutable} from '../codex/platform.js';
import {redact} from '../storage/db.js';
import {FishError,codeOf} from '../types.js';
import {matchesSchema,neonBackendDefaults,neonBackendSchema,reviewSchema,taskIdPattern,triageSchema,
 type AgyConversation,type BridgeEvent,type GeminiConnectionResult,type GeminiModelsResult,type NeonBackendConfig,type NeonBackendSummary,
 type NeonBackendUpdate,type Review,type Triage} from './agy-bridge-types.js';

const configFile='neon-backend.json';
const conversationFile='gemini-conversation.json';
const responseLimit=256*1024;
const fileLimit=512*1024;
const resultLimit=12*1024;
const modelId=/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const levelModel=/^gemini-[34](?:[.-]|$)/i;
type GeminiConfig=NeonBackendConfig&{apiKey?:string};
type Part={text?:string;thought?:boolean;thoughtSignature?:string;functionCall?:{name?:string;args?:unknown;id?:string};
 functionResponse?:{name:string;response:object;id?:string}};
type Content={role:'user'|'model';parts:Part[]};
type History=AgyConversation&{contents:Content[]};
type ShellRead={command:string;args:string[];cwd:string;signal:AbortSignal};
type GeminiTurn={stage:'triage'|'review';prompt:string;cwd:string;appRoot:string;signal:AbortSignal;
 history?:Content[];run:(options:ShellRead)=>Promise<string>;event:(step:BridgeEvent)=>void};

export function cleanGeminiText(text:string,key?:string){
 return redact(key?text.replaceAll(key,'[REDACTED]'):text);
}

function baseUrl(value:string){
 try{
  if(value!==value.trim()||/[\u0000-\u0020\\]/.test(value)||value.includes('?')||value.includes('#')||redact(value)!==value)throw Error();
  const url=new URL(value),host=url.hostname;
  if(url.username||url.password||!/^\/[A-Za-z0-9._~/-]*$/.test(url.pathname))throw Error();
  if(url.protocol==='http:'&&['127.0.0.1','localhost'].includes(host))return url.href.replace(/\/+$/,'');
  if(url.protocol!=='https:')throw Error();
  if(isIP(host.replace(/^\[|\]$/g,''))?!publicAddress(host.replace(/^\[|\]$/g,'')):!publicUrl('https://'+host))throw Error();
  return url.href.replace(/\/+$/,'');
 }catch{throw new FishError('DEV_AGY_GEMINI_URL_INVALID');}
}

export function neonBackendUpdate(value:unknown):NeonBackendUpdate{
 if(!matchesSchema(neonBackendSchema,value))throw new FishError('DEV_AGY_CONFIG_INVALID');
 const input=value as NeonBackendUpdate;
 if(input.geminiModel!==undefined&&(!modelId.test(input.geminiModel)||
    redact(input.geminiModel)!==input.geminiModel))throw new FishError('DEV_AGY_GEMINI_MODEL_INVALID');
 if(input.apiKey&&(!/^[A-Za-z0-9_\-.]{16,256}$/.test(input.apiKey)||input.clearApiKey))throw new FishError('DEV_AGY_GEMINI_KEY_INVALID');
 return {...input,...(input.geminiBaseUrl!==undefined?{geminiBaseUrl:baseUrl(input.geminiBaseUrl)}:{})};
}

function privateJson(directory:string,name:string,limit:number){
 const file=safePath(directory,name);
 let fd:number|undefined;
 try{
  fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  const stat=fs.fstatSync(fd);
  if(!stat.isFile()||stat.nlink!==1||stat.uid!==process.getuid?.()||(stat.mode&0o777)!==0o600||stat.size>limit)
   throw new FishError('DEV_AGY_GEMINI_STATE_INVALID');
  return JSON.parse(fs.readFileSync(fd,'utf8')) as unknown;
 }catch(error){
  if((error as NodeJS.ErrnoException).code!=='ENOENT')throw new FishError('DEV_AGY_GEMINI_STATE_INVALID');
 }finally{if(fd!==undefined)fs.closeSync(fd);}
}

export class GeminiBackend{
 private current:GeminiConfig;
 constructor(private directory:string){
  const saved=privateJson(directory,configFile,4096);
  this.current=this.merge({...neonBackendDefaults},saved??{});
 }
 private merge(previous:GeminiConfig,value:unknown):GeminiConfig{
  const {apiKey,clearApiKey,...fields}=neonBackendUpdate(value);
  const next={...previous,...fields,apiKey:clearApiKey?undefined:apiKey||previous.apiKey};
  if([next.apiKey,previous.apiKey].some(key=>key&&(next.geminiModel.includes(key)||next.geminiBaseUrl.includes(key))))
   throw new FishError('DEV_AGY_GEMINI_KEY_INVALID');
  return next;
 }
 config(){return this.current;}
 transient(input:unknown){return this.merge(this.current,input);}
 summary():NeonBackendSummary{
  const {apiKey,...config}=this.current;
  return {...config,apiKeyConfigured:!!apiKey,...(apiKey?{apiKeyHint:'…'+apiKey.slice(-4)}:{})};
 }
 save(input:unknown){
  const next=this.transient(input);
  if(next.provider==='gemini_api'&&!next.apiKey){
   if(!(input as NeonBackendUpdate).clearApiKey)throw new FishError('DEV_AGY_GEMINI_KEY_REQUIRED');
   next.provider='agy';
  }
  writePrivateAtomic(this.directory,configFile,JSON.stringify(next));
  this.current=next;
  return this.summary();
 }
 history():History|undefined{
  const row=privateJson(this.directory,conversationFile,16000) as History|undefined;
  if(!row)return;
  if(!taskIdPattern.test(row.conversationId)||!Number.isSafeInteger(row.updatedAt)||!Array.isArray(row.contents)||
     row.contents.length>8||row.contents.some((part,i)=>part?.role!==(i%2?'model':'user')||
       part.parts?.length!==1||typeof part.parts[0]?.text!=='string'||part.parts[0].text.length>4000))
   throw new FishError('DEV_AGY_GEMINI_STATE_INVALID');
  return row;
 }
 remember(previous:History|undefined,summary:string,result:Triage|Review):AgyConversation{
  const key=this.current.apiKey;
  const contents:Content[]=[...(previous?.contents??[]),
   {role:'user',parts:[{text:cleanGeminiText(summary,key).slice(0,1000)}]},
   {role:'model',parts:[{text:cleanGeminiText(JSON.stringify(result),key).slice(0,1400)}]}];
  const state={conversationId:previous?.conversationId??randomUUID(),updatedAt:Date.now(),contents:contents.slice(-6)};
  while(Buffer.byteLength(JSON.stringify(state))>15500)state.contents.splice(0,2);
  writePrivateAtomic(this.directory,conversationFile,JSON.stringify(state));
  return {conversationId:state.conversationId,updatedAt:state.updatedAt};
 }
 reset(){fs.rmSync(safePath(this.directory,conversationFile),{force:true});}
}

function thinking(config:GeminiConfig){
 if(/^gemini-2\.5(?:-|$)/i.test(config.geminiModel)){
  return {thinkingBudget:{low:512,medium:2048,high:4096}[config.geminiEffort]};
 }
 if(levelModel.test(config.geminiModel)){
  const effort=/^gemini-3-pro(?:-|$)/i.test(config.geminiModel)&&config.geminiEffort==='medium'?'low':config.geminiEffort;
  return {thinkingLevel:effort.toUpperCase()};
 }
}

async function pinnedRequest(url:URL,headers:Record<string,string>,body:string|undefined,signal:AbortSignal):Promise<{status:number;text:string}>{
 // Pin the validated addresses for custom HTTPS hosts. A second DNS resolution
 // by fetch would allow a custom hostname to switch to an internal address.
 const host=url.hostname.replace(/^\[|\]$/g,'');
 signal.throwIfAborted();
 const addresses=await new Promise<{address:string;family:number}[]>((resolve,reject)=>{
  const abort=()=>reject(signal.reason);
  signal.addEventListener('abort',abort,{once:true});
  dns.lookup(host,{all:true}).then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort));
 });
 signal.throwIfAborted();
 if(!addresses.length||addresses.some(a=>!publicAddress(a.address)))throw new FishError('DEV_AGY_GEMINI_URL_INVALID');
 const address=addresses.find(a=>a.family===4)??addresses[0];
 return await new Promise((resolve,reject)=>{
  const req=https.request(url,{method:body===undefined?'GET':'POST',agent:false,signal,
   headers:{...headers,...(body===undefined?{}:{'content-length':Buffer.byteLength(body)}),'accept-encoding':'identity'},
   lookup:(_host,options,callback)=>options.all?callback(null,[address]):callback(null,address.address,address.family),
  },res=>{
   const chunks:Buffer[]=[];let bytes=0;
   res.on('error',reject);
   res.on('data',(chunk:Buffer)=>{
    bytes+=chunk.length;
    if(bytes>responseLimit)res.destroy(new FishError('DEV_AGY_GEMINI_RESPONSE_TOO_LARGE'));
    else chunks.push(chunk);
   });
   res.once('end',()=>resolve({status:res.statusCode??0,text:Buffer.concat(chunks).toString('utf8')}));
  });
  req.on('error',reject);
  req.end(body);
 });
}

async function googleRequest(url:URL,headers:Record<string,string>,body:string|undefined,signal:AbortSignal){
 if(url.protocol==='http:')url.hostname='127.0.0.1'; // Do not resolve localhost through DNS.
 const response=await fetch(url,{method:body===undefined?'GET':'POST',headers,body,signal,redirect:'manual'});
 const reader=response.body?.getReader();
 const chunks:Uint8Array[]=[];let bytes=0;
 if(reader)try{
  while(true){
   const {done,value}=await reader.read();
   if(done)break;
   bytes+=value.byteLength;
   if(bytes>responseLimit)throw new FishError('DEV_AGY_GEMINI_RESPONSE_TOO_LARGE');
   chunks.push(value);
  }
 }finally{await reader.cancel().catch(()=>{});}
 return {status:response.status,text:Buffer.concat(chunks).toString('utf8')};
}

export function geminiPlainText(value:unknown,key?:string,limit=240){
 if(typeof value!=='string'||/<\s*[a-z/!?]/i.test(value))return undefined;
 const text=(diagnosticSafe(cleanGeminiText(value,key)) as string).replace(/[\u0000-\u001f\u007f-\u009f]/g,' ').replace(/\s+/g,' ').trim();
 return Array.from(text).slice(0,limit).join('')||undefined;
}

class GeminiHttpError extends FishError{
 constructor(code:string,readonly errorDetail?:string){super(code);}
}
export function geminiErrorDetail(error:unknown){
 return error instanceof GeminiHttpError?error.errorDetail:undefined;
}

async function requestGemini(config:GeminiConfig,url:URL,body:string|undefined,signal:AbortSignal){
 if(!config.apiKey)throw new FishError('DEV_AGY_GEMINI_KEY_REQUIRED');
 let response:{status:number;text:string};
 try{
  const send=url.protocol==='http:'||url.origin==='https://generativelanguage.googleapis.com'?googleRequest:pinnedRequest;
  response=await send(url,{'content-type':'application/json','x-goog-api-key':config.apiKey},body,signal);
 }catch(error){
  signal.throwIfAborted();
  if(error instanceof FishError)throw error;
  throw new FishError('DEV_AGY_GEMINI_NETWORK');
 }
 if(response.status<200||response.status>=300){
  let message:unknown;
  try{message=JSON.parse(response.text)?.error?.message;}catch{/* Ignore non-JSON upstream bodies. */}
  const detail=geminiPlainText(message,config.apiKey);
  if(body!==undefined&&response.status===400&&typeof message==='string'&&/thinking[_ -]?(?:config|level|budget)/i.test(message))
   throw new GeminiHttpError('DEV_AGY_GEMINI_THINKING_UNSUPPORTED',detail);
  throw new GeminiHttpError(response.status>=300&&response.status<400?'DEV_AGY_GEMINI_REDIRECT':
   'DEV_AGY_GEMINI_HTTP_'+response.status,detail);
 }
 try{return JSON.parse(response.text);}
 catch{throw new FishError('DEV_AGY_GEMINI_RESPONSE_INVALID');}
}

async function generate(config:GeminiConfig,input:object,signal:AbortSignal):Promise<Content>{
 const url=new URL(config.geminiBaseUrl+'/models/'+encodeURIComponent(config.geminiModel)+':generateContent');
 const responseBody=await requestGemini(config,url,JSON.stringify(input),signal);
 const candidate=responseBody?.candidates?.[0];
 if(Array.isArray(candidate?.content?.parts))return {role:'model',parts:candidate.content.parts};
 if(candidate?.finishReason==='MAX_TOKENS')return {role:'model',parts:[]};
 throw new FishError('DEV_AGY_GEMINI_RESPONSE_INVALID');
}

export async function testGeminiConnection(config:GeminiConfig):Promise<GeminiConnectionResult>{
 const started=performance.now(),signal=AbortSignal.timeout(15000);
 let error:string|undefined,errorDetail:string|undefined;
 try{
  const contents=[{parts:[{text:'Reply OK.'}]}],generationConfig={maxOutputTokens:64};
  const useLow=levelModel.test(config.geminiModel);
  try{await generate(config,{contents,generationConfig:{...generationConfig,...(useLow?{thinkingConfig:{thinkingLevel:'LOW'}}:{})}},signal);}
  catch(cause){
   if(!useLow||codeOf(cause)!=='DEV_AGY_GEMINI_THINKING_UNSUPPORTED')throw cause;
   await generate(config,{contents,generationConfig},signal);
  }
 }catch(cause){error=signal.aborted?'DEV_AGY_GEMINI_TIMEOUT':codeOf(cause);errorDetail=geminiErrorDetail(cause);}
 return {ok:!error,model:config.geminiModel,latencyMs:Math.round(performance.now()-started),error,errorDetail};
}

export async function listGeminiModels(config:GeminiConfig):Promise<GeminiModelsResult>{
 const signal=AbortSignal.timeout(15000),models=new Map<string,{id:string;displayName:string}>();
 let pageToken:string|undefined,truncated=false;
 try{
  for(let page=0;page<4;page++){
   const url=new URL(config.geminiBaseUrl+'/models');
   url.searchParams.set('pageSize','100');
   if(pageToken)url.searchParams.set('pageToken',pageToken);
   const response=await requestGemini(config,url,undefined,signal);
   if(!Array.isArray(response?.models))throw new FishError('DEV_AGY_GEMINI_RESPONSE_INVALID');
   for(const item of response.models){
    const id=typeof item?.name==='string'?item.name.replace(/^models\//,''):'';
    if(!modelId.test(id)||cleanGeminiText(id,config.apiKey)!==id||
       !Array.isArray(item.supportedGenerationMethods)||!item.supportedGenerationMethods.includes('generateContent'))continue;
    models.set(id,{id,displayName:geminiPlainText(item.displayName,config.apiKey,128)??id});
    if(models.size===200){truncated=true;break;}
   }
   const next=response.nextPageToken;
   if(truncated||typeof next!=='string'||!next)break;
   if(next.length>2048)throw new FishError('DEV_AGY_GEMINI_RESPONSE_INVALID');
   pageToken=next;
   if(page===3)truncated=true;
  }
  return {ok:true,models:[...models.values()],...(truncated?{truncated}:{})};
 }catch(cause){
  return {ok:false,models:[],error:signal.aborted?'DEV_AGY_GEMINI_TIMEOUT':codeOf(cause),errorDetail:geminiErrorDetail(cause)};
 }
}

const readableRoots=new Set(['src','docs','tests','prompts','personas','assets','deploy','scripts','public','third_party']);
const rootFiles=new Set(['README.md','AGENTS.md','package.json','package-lock.json','tsconfig.json']);
const sensitiveNames=['*secret*','*token*','*credential*','*password*','*apikey*','*api-key*','*api_key*',
 'auth.*','neon-backend.*','gemini-conversation.*','*.pem','*.key','*.p12','*.pfx','*.sqlite','*.sqlite3','*.db','.*'];
const sensitivities=new RegExp('^(?:'+sensitiveNames.map(name=>name.replaceAll('.','\\.').replaceAll('*','.*')).join('|')+')$','i');
function allowedSegment(name:string){return !!name&&!/[\\:\u0000-\u001f\u007f]/.test(name)&&!sensitivities.test(name);}
type TargetType='file'|'directory'|'either';
function readTarget(raw:unknown,cwd:string,appRoot:string,type:TargetType='file'){
 if(typeof raw!=='string'||raw.length>1024||/[\\:\u0000-\u001f]/.test(raw))throw new FishError('DEV_AGY_GEMINI_PATH_DENIED');
 const dirs=type!=='file';
 const name=(dirs?raw.replace(/\/+$/,''):raw).replace(/^\.\//,'');
 if(dirs&&(name==='.'||name===cwd||name===appRoot))return name===appRoot?appRoot:cwd;
 // Reject lexical traversal before resolving an absolute path.
 if(name.replace(/^\//,'').split('/').some(part=>!allowedSegment(part)))throw new FishError('DEV_AGY_GEMINI_PATH_DENIED');
 const absolute=path.isAbsolute(name)?name:path.join(cwd,name);
 for(const root of [cwd,appRoot]){
  const relative=path.relative(root,absolute);
  if(!relative||relative.startsWith('..')||path.isAbsolute(relative))continue;
  const [first,...rest]=relative.split('/');
  if(!readableRoots.has(first)&&!(root===appRoot&&relative.startsWith('runtime/logs/')&&rest.length>1)&&
     !(dirs&&root===appRoot&&relative==='runtime/logs')&&!(rest.length===0&&rootFiles.has(first)))continue;
  const file=safePath(root,relative),stat=fs.lstatSync(file);
  if(dirs&&stat.isDirectory()||type!=='directory'&&stat.isFile()&&stat.nlink===1)return file;
 }
 throw new FishError('DEV_AGY_GEMINI_PATH_DENIED');
}

function clipped(value:string){
 const bytes=Buffer.from(value);
 return bytes.length<=resultLimit?value:bytes.subarray(0,resultLimit).toString('utf8')+'\n[输出已截断]';
}
function textFile(file:string,start:number,end:number,key?:string){
 const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
 try{
  const stat=fs.fstatSync(fd);
  if(!stat.isFile()||stat.nlink!==1)throw new FishError('DEV_AGY_GEMINI_PATH_DENIED');
  const buffer=Buffer.alloc(Math.min(stat.size,fileLimit));
  const bytes=buffer.subarray(0,fs.readSync(fd,buffer,0,buffer.length,0));
  if(bytes.includes(0))throw new FishError('DEV_AGY_GEMINI_NOT_TEXT');
  const all=cleanGeminiText(bytes.toString('utf8'),key).split(/\r?\n/);
  return {text:clipped(all.slice(start-1,end).map((line,i)=>(start+i)+': '+line).join('\n')),truncated:stat.size>bytes.length||end<all.length};
 }finally{fs.closeSync(fd);}
}

type Inspection={command:string;args:string[];truncated?:boolean}|{text:string;truncated?:boolean};
type Entry={file:string;stat:fs.Stats};
function inventory(roots:string[],cwd:string,appRoot:string,depth:number,includeRoot:boolean,includeDirectories:boolean){
 const entries:Entry[]=[];let visited=0,truncated=false;
 function visit(file:string,level:number,include:boolean){
  if(++visited>1800||entries.length>=512){truncated=true;return;}
  let stat:fs.Stats;
  try{
   const checked=readTarget(file,cwd,appRoot,'either');
   stat=fs.lstatSync(checked);
  }catch{return;}
  if(include&&(stat.isFile()||includeDirectories))entries.push({file,stat});
  if(!stat.isDirectory()||level>=depth)return;
  const dir=fs.opendirSync(file);
  try{
   for(let entry=dir.readSync();entry&&!truncated;entry=dir.readSync()){
    if(++visited>1800){truncated=true;break;}
    if(allowedSegment(entry.name)&&(entry.isDirectory()||entry.isFile()))visit(path.join(file,entry.name),level+1,true);
   }
  }finally{dir.closeSync();}
 }
 for(const root of roots)visit(root,0,includeRoot);
 return {entries,truncated};
}

function grepBinary(appRoot:string){
 if(fs.existsSync('/usr/bin/rg'))return '/usr/bin/rg';
 try{
  const executable=path.join(path.dirname(path.dirname(linuxExecutable(appRoot))),'codex-path','rg');
  if(fs.lstatSync(executable).isFile()){fs.accessSync(executable,fs.constants.X_OK);return executable;}
 }catch{/* The native Codex package is optional on other platforms. */}
 throw new FishError('DEV_AGY_GEMINI_RG_UNAVAILABLE');
}

function gitInspection(args:string[],cwd:string,appRoot:string):Inspection{
 const [subcommand,...options]=args;
 if(!fs.lstatSync(path.join(cwd,'.git'),{throwIfNoEntry:false})?.isDirectory())throw new FishError('DEV_AGY_GEMINI_COMMAND_DENIED');
 const command='/usr/bin/git';
 const common=['--no-pager','--no-optional-locks','-c','core.fsmonitor=false','-c','core.hooksPath=/dev/null',
  '-c','core.attributesFile=/dev/null','--git-dir='+path.join(cwd,'.git'),'--work-tree='+cwd];
 const scope=[...readableRoots,...rootFiles];
 const exclude=sensitiveNames.flatMap(name=>[':(exclude,glob,icase)**/'+name,':(exclude,glob,icase)**/'+name+'/**']);
 if(subcommand==='status'&&options.length===1&&options[0]==='-sb'){
  return {command,args:[...common,'status','-sb','--no-renames','--ignore-submodules=all','--',...scope,...exclude]};
 }
 if(subcommand==='log'&&options.length===2&&options[0]==='-n'&&/^(?:[1-9]|[12]\d|30)$/.test(options[1])){
  return {command,args:[...common,'log','--no-show-signature','--no-patch','--format=%h %as %s','-n',options[1],'--',...scope,...exclude]};
 }
 if(subcommand==='diff'){
  const separator=options.indexOf('--');
  const flags=separator<0?options:options.slice(0,separator);
  if(flags.some(flag=>!['--cached','--staged','--stat','--name-only'].includes(flag)))throw new FishError('DEV_AGY_GEMINI_COMMAND_DENIED');
  const paths=separator<0?[]:options.slice(separator+1).map(file=>{
   const target=readTarget(file,cwd,appRoot,'either');
   const relative=path.relative(cwd,target);
   if(!relative||relative.startsWith('..')||!scope.includes(relative.split('/')[0]))throw new FishError('DEV_AGY_GEMINI_PATH_DENIED');
   return ':(literal)'+relative;
  });
  return {command,args:[...common,'diff','--no-ext-diff','--no-textconv','--no-renames','--no-color','--ignore-submodules=all',
   ...flags,'--',...(paths.length?paths:scope),...exclude]};
 }
 throw new FishError('DEV_AGY_GEMINI_COMMAND_DENIED');
}

function commandLine(command:unknown,cwd:string,appRoot:string):Inspection{
 if(typeof command!=='string'||command.length>768||/[\r\n\u0000]/.test(command))
  throw new FishError('DEV_AGY_GEMINI_COMMAND_DENIED');
 const words=command.trim().match(/"[^"]*"|'[^']*'|[^\s"'\x60]+/g)??[];
 if(!/^\s*(?:"[^"]*"|'[^']*'|[^\s"'\x60]+)(?:\s+(?:"[^"]*"|'[^']*'|[^\s"'\x60]+))*\s*$/.test(command))
  throw new FishError('DEV_AGY_GEMINI_COMMAND_DENIED');
 const [name,...args]=words.map(word=>word.replace(/^(["'])(.*)\1$/,'$2'));
 const target=(name:string,type?:TargetType)=>readTarget(name,cwd,appRoot,type);
 if(name==='pwd'&&!args.length)return {command:'/usr/bin/pwd',args:[]};
 if(name==='ls'){
  let flags='',i=0;
  while(/^-[alt1r]+$/.test(args[i]??''))flags+=args[i++].slice(1);
  if(args[i]==='--')i++;
  if(args.length-i>1||((args[i]??'').startsWith('-')))throw new FishError('DEV_AGY_GEMINI_COMMAND_DENIED');
  const dir=target(args[i]??'.','directory');
  const {entries,truncated}=inventory([dir],cwd,appRoot,1,false,true);
  if(!entries.length)return {text:'',truncated};
  const options=flags.includes('l')?'ld':'1d';
  return {command:'/usr/bin/ls',args:['-'+options+(flags.includes('t')?'t':'')+(flags.includes('r')?'r':''),
   '--color=never','--',...entries.map(entry=>entry.file)],truncated};
 }
 if(name==='cat'&&args.length===1)return {command:'/usr/bin/head',args:['-c',String(resultLimit+256),'--',target(args[0])]};
 if(name==='head'&&args.length===3&&args[0]==='-n'&&/^[1-9][0-9]?$/.test(args[1]))
  return {command:'/usr/bin/head',args:['-n',args[1],'--',target(args[2])]};
 if(name==='rg'){
  const flags:string[]=[];let i=0;
  while((args[i]??'').startsWith('-')&&args[i]!=='--'){
   const option=args[i++];
   if(/^-[niFl]+$/.test(option))flags.push(option);
   else if(option==='-C'&&/^[0-5]$/.test(args[i]??''))flags.push('-C',args[i++]);
   else if(/^-C[0-5]$/.test(option))flags.push(option);
   else throw new FishError('DEV_AGY_GEMINI_COMMAND_DENIED');
  }
  if(args[i]==='--')i++;
  const pattern=args[i++];
  if(!pattern||pattern.length>256||args.length-i>8)throw new FishError('DEV_AGY_GEMINI_COMMAND_DENIED');
  const requested=args.slice(i);
  const roots=(requested.length?requested:['.']).map(name=>target(name,'either'));
  const {entries,truncated}=inventory(roots,cwd,appRoot,12,true,false);
  const files=entries.filter(entry=>entry.stat.size<=fileLimit).map(entry=>entry.file);
  if(!files.length)return {text:'',truncated};
  return {command:grepBinary(appRoot),args:['--no-config','--no-follow','--with-filename','--color=never','--threads','1',
   '--max-count','24','--max-columns','480','--regex-size-limit','1M',...flags,'--',pattern,...files],truncated};
 }
 if(name==='git')return gitInspection(args,cwd,appRoot);
 if(name==='find'){
  const root=target(args[0]??'.','directory'),filters:string[]=[];
  let depth=4;
  for(let i=1;i<args.length;i+=2){
   const flag=args[i],value=args[i+1]??'';
   if(flag==='-maxdepth'&&/^[0-6]$/.test(value))depth=Number(value);
   else if(flag==='-type'&&/^[fd]$/.test(value)||flag==='-name'&&value.length>0&&value.length<=128&&!value.includes('/'))filters.push(flag,value);
   else throw new FishError('DEV_AGY_GEMINI_COMMAND_DENIED');
  }
  const {entries,truncated}=inventory([root],cwd,appRoot,depth,true,true);
  if(!entries.length)return {text:'',truncated};
  return {command:'/usr/bin/find',args:['-P',...entries.map(entry=>entry.file),'-maxdepth','0',...filters,'-print'],truncated};
 }
 throw new FishError('DEV_AGY_GEMINI_COMMAND_DENIED');
}

type Params=Parameters<typeof matchesSchema>[0];
const reading:Params={type:'object',properties:{path:{type:'string',maxLength:1024},startLine:{type:'integer'},endLine:{type:'integer'}},
 required:['path'],additionalProperties:false};
const command:Params={type:'object',properties:{command:{type:'string',maxLength:768}},required:['command'],additionalProperties:false};

function cleanResult(value:unknown,key?:string):unknown{
 if(typeof value==='string')return cleanGeminiText(value,key);
 if(Array.isArray(value))return value.map(item=>cleanResult(item,key));
 if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([field,entry])=>[field,cleanResult(entry,key)]));
 return value;
}

function deliver(schema:Params,value:unknown,key?:string):Triage|Review|undefined{
 // Verify the original shape first; redacting JSON keys cannot manufacture a valid result.
 if(!matchesSchema(schema,value))return;
 const clean=cleanResult(value,key);
 if(!matchesSchema(schema,clean))return;
 return clean as Triage|Review;
}

export async function runGemini(config:GeminiConfig,turn:GeminiTurn):Promise<Triage|Review>{
 const conclusion=turn.stage==='triage'?triageSchema:reviewSchema;
 const submit=turn.stage==='triage'?'submit_triage':'submit_review';
 const tools=[{functionDeclarations:[
  {name:'read_file',description:'Read UTF-8 text in the checkout or installed app. Lines start at 1.',parametersJsonSchema:reading},
  {name:'run_command',description:'Read-only inspection: pwd, ls [-la|-lt] [directory], cat file, head -n N file, rg [-niFl] [-C 0..5] "pattern" [directory or file], git status -sb, git diff [-- file], git log -n N, or find directory [-maxdepth N] [-type f|d] [-name pattern]. Hidden and sensitive paths are excluded. No shell or pipelines.',
   parametersJsonSchema:command},
  {name:submit,description:'Submit the structured conclusion for this stage.',parametersJsonSchema:conclusion},
 ]}];
 const prompt=cleanGeminiText(turn.prompt,config.apiKey);
 const contents:Content[]=[...(turn.history??[]),{role:'user',parts:[{text:prompt}]}];
 let repairs=0,thinkingConfig=thinking(config);
 for(let round=0;round<20;round++){
  turn.signal.throwIfAborted();
  const generateTurn=()=>generate(config,{contents,tools,generationConfig:{maxOutputTokens:8192,...(thinkingConfig?{thinkingConfig}:{})}},turn.signal);
  let model:Content;
  try{model=await generateTurn();}
  catch(error){
   if(!thinkingConfig||codeOf(error)!=='DEV_AGY_GEMINI_THINKING_UNSUPPORTED')throw error;
   thinkingConfig=undefined;
   turn.event({role:'bridge',title:'Google AI API 模型使用默认思考设置'});
   model=await generateTurn();
  }
  const text=model.parts.filter(part=>!part.thought).map(part=>part.text??'').join('');
  const calls=model.parts.flatMap(part=>part.functionCall?[part.functionCall]:[]);
  turn.event({role:'assistant',title:'Google AI API 响应',text:text?cleanGeminiText(text,config.apiKey).slice(0,700):calls.length+' 个工具请求'});
  if(calls.length>6)throw new FishError('DEV_AGY_GEMINI_TOOL_LIMIT');
  contents.push(model);
  const parts:Part[]=[];
  for(const call of calls){
   const name=call.name??'unknown',args=call.args;
   turn.event({role:'tool',title:['read_file','run_command',submit].includes(name)?name:'不支持的工具'});
   if(calls.length===1&&name===submit){
    const result=deliver(conclusion,args,config.apiKey);
    if(result)return result;
   }
   let response:object;
   try{
    if(name==='read_file'&&matchesSchema(reading,args)){
     const {path:raw,startLine=1,endLine=startLine+149}=args as {path:string;startLine?:number;endLine?:number};
     if(startLine<1||endLine<startLine||endLine-startLine>=150)throw new FishError('DEV_AGY_GEMINI_LINES_INVALID');
     response=textFile(readTarget(raw,turn.cwd,turn.appRoot),startLine,endLine,config.apiKey);
    }else if(name==='run_command'&&matchesSchema(command,args)){
     const invocation=commandLine((args as {command:string}).command,turn.cwd,turn.appRoot);
     const output='text' in invocation?invocation.text:await turn.run({...invocation,cwd:turn.cwd,signal:turn.signal});
     const lines=cleanGeminiText(output,config.apiKey).split('\n');
     const text=lines.slice(0,150).join('\n');
     response={text:clipped(text),truncated:!!invocation.truncated||lines.length>150||Buffer.byteLength(text)>resultLimit};
    }else if(name===submit){
     if(++repairs>2)throw new FishError('DEV_AGY_GEMINI_SCHEMA_INVALID');
     response={error:'Submit exactly one conclusion that matches the tool schema.'};
    }else response={error:'DEV_AGY_GEMINI_TOOL_INVALID'};
   }catch(error){
    turn.signal.throwIfAborted();
    if(codeOf(error)==='DEV_AGY_GEMINI_SCHEMA_INVALID')throw error;
    response={error:error instanceof FishError?codeOf(error):'DEV_AGY_GEMINI_READ_FAILED'};
   }
   parts.push({functionResponse:{name,response,...(call.id?{id:call.id}:{})}});
  }
  if(parts.length){
   contents.push({role:'user',parts});
   continue;
  }
  try{
   const candidate=JSON.parse(text.trim().replace(/^\x60{3}(?:json)?\s*\n([\s\S]*?)\n?\x60{3}$/i,'$1'));
   const result=deliver(conclusion,candidate,config.apiKey);
   if(result)return result;
  }catch{/* Ask once more using the structured tool. */}
  if(++repairs>2)throw new FishError('DEV_AGY_GEMINI_SCHEMA_INVALID');
  contents.push({role:'user',parts:[{text:'Return valid JSON matching the '+submit+' schema, or call '+submit+' once.'}]});
 }
 throw new FishError('DEV_AGY_GEMINI_TOOL_LIMIT');
}
