import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import type https from 'node:https';
import {gzipSync,deflateSync,brotliCompressSync} from 'node:zlib';
import {fixture,message,assertPersonaLayout} from './helpers.js';
import {NurseryClient,createNurseryRequester,nurseryOrigin,redactNurserySecrets,type NurseryWireRequest,type NurseryWireResponse,type NurseryChannel} from '../src/nursery/client.js';
import {nurseryAllowed,nurseryOperation,nurseryTools,nurseryModelTools} from '../src/nursery/tools.js';
import {PromptNumberGuard} from '../src/agent/prompt-numbers.js';
import {SharedTools} from '../src/agent/shared-tools.js';
import {TurnContext} from '../src/agent/context.js';
import {MemoryJournal} from '../src/memory/journal.js';
import {QQImageLibrary} from '../src/qq/image-library.js';
import {QQMedia} from '../src/qq/media.js';
import {SearchService,MockSearchProvider} from '../src/search/provider.js';
import {MockTransport} from '../src/qq/adapter.js';
import {Tasks} from '../src/codex/tasks.js';
import {MockTaskRunner} from '../src/codex/runner.js';
import {MockImageProvider} from '../src/image/provider.js';
import {Bot} from '../src/agent/bot.js';
import {BudgetedModel} from '../src/agent/model.js';
import {ExplorationState} from '../src/exploration/state.js';
import {ExplorationTools} from '../src/exploration/tools.js';
import type {Model,ModelResult,ToolCall} from '../src/types.js';
import {OUTBOUND_VOICE_HINT} from '../src/character.js';
import {toolFailure} from '../src/agent/tool-feedback.js';

const owner='123456789',token='fish_offline_test_0001';
const wire=():NurseryWireRequest=>({url:new URL('/api/now',nurseryOrigin),method:'GET',headers:{Accept:'application/json'},timeoutMs:20000});

test('nursery access is limited to the enabled owner private conversation',()=>{
 const f=fixture({qqTransport:'onebot',privateUsers:[owner,'987654321']});
 try{
  assert.equal(nurseryAllowed(f.cfg(),owner,{user:owner,group:'private:'+owner}),true);
  for(const message of [{user:owner,group:'g'},{user:'987654321',group:'private:987654321'},{user:owner,group:'private:987654321'}])
   assert.equal(nurseryAllowed(f.cfg(),owner,message),false);
  assert.equal(nurseryAllowed({...f.cfg(),enabled:false},owner,{user:owner,group:'private:'+owner}),false);
  assert.equal(nurseryAllowed(f.cfg(),undefined,{user:owner,group:'private:'+owner}),false);
 }finally{f.cleanup();}
});

test('nursery local token storage is private and background state never includes the credential',()=>{
 const f=fixture();
 try{
  const client=new NurseryClient(f.root,{requester:async()=>assert.fail('state never makes a network request')});
  assert.equal(client.state().termsUrl,nurseryOrigin+'/terms');
  assert.deepEqual(client.saveToken(token),{action:'save_token',saved:true,status:'local'});
  const file=f.root+'/runtime/data/dafeiyutuo.json';
  assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).token,token);
  if(process.platform!=='win32')assert.equal(fs.statSync(file).mode&0o777,0o600);
  assert.equal(client.state('qq').profile.token,token);
  for(const channel of ['exploration','activity_chain'] as const)assert.ok(!JSON.stringify(client.state(channel)).includes(token));
  const replacement='fish_offline_replacement_0002';client.saveToken(replacement);
  assert.equal(new NurseryClient(f.root).state('qq').profile.token,replacement);
  assert.throws(()=>client.saveToken('invalid'),{code:'NURSERY_TOKEN_INVALID'});
 }finally{f.cleanup();}
});

test('nursery public fields reject private account numbers, tool markup and disclosed tokens',()=>{
 const f=fixture();
 try{
  const client=new NurseryClient(f.root),privacy=new PromptNumberGuard([],f.store,true,[owner]);
  client.saveToken(token);
  client.checkText({name:'墨鲤',owner:'幻梦'},text=>privacy.text(text));
  assert.throws(()=>client.checkText({text:'账号 '+owner},text=>privacy.text(text)),{code:'PROMPT_NUMBER_BLOCKED'});
  for(const text of [token,'fish_another_credential','fish%5Foffline_test_0001'])
   assert.throws(()=>client.checkText({text},()=>{}),{code:'NURSERY_TOKEN_DISCLOSURE'});
  assert.throws(()=>client.checkText({text:'<|DSML|tool_calls>'},()=>{}),{code:'NURSERY_TEXT_INVALID'});
  const redacted=redactNurserySecrets({text:'园牌 '+token,token,arguments:JSON.stringify({token})});
  assert.ok(!JSON.stringify(redacted).includes(token));
 }finally{f.cleanup();}
});

function mockHttps(body:Buffer,status=200,encoding='identity'){
 const requests:{url:URL;options:any}[]=[];
 const request=((url:URL,options:any,callback:(response:any)=>void)=>{
  requests.push({url,options});
  const req=new EventEmitter() as EventEmitter&{end:(body?:Buffer)=>void};
  req.end=()=>queueMicrotask(()=>{
   const response=Object.assign(new PassThrough(),{statusCode:status,headers:{'content-type':'application/json; charset=utf-8','content-encoding':encoding,
    ...(status===302?{location:'https://elsewhere.invalid/'}:{})}});
   callback(response);response.end(body);
  });
  return req;
 }) as unknown as typeof https.request;
 return {request,requests};
}

test('nursery transport pins public DNS results, preserves JSON bytes and decodes bounded compression offline',async()=>{
 const body=Buffer.from(JSON.stringify({text:'完全离线'}));
 for(const [encoding,bytes] of [['identity',body],['gzip',gzipSync(body)],['x-gzip',gzipSync(body)],['deflate',deflateSync(body)],['br',brotliCompressSync(body)]] as const){
  const mock=mockHttps(bytes,200,encoding),requester=createNurseryRequester(async host=>{
   assert.equal(host,'dafeiyutuo.com');return [{address:'8.8.8.8',family:4}];
  },mock.request);
  const result=await requester(wire());assert.deepEqual(result.bytes,body);assert.equal(result.status,200);
  assert.equal(mock.requests.length,1);assert.equal(mock.requests[0].url.origin,nurseryOrigin);
  mock.requests[0].options.lookup('dafeiyutuo.com',{},(error:unknown,address:string,family:number)=>{
   assert.equal(error,null);assert.equal(address,'8.8.8.8');assert.equal(family,4);
  });
 }
});

test('nursery transport rejects foreign origins and any private DNS result and never follows redirects',async()=>{
 const mock=mockHttps(Buffer.from('{}'));
 const requester=createNurseryRequester(async()=>[{address:'127.0.0.1',family:4}],mock.request);
 await assert.rejects(requester(wire()),{code:'NURSERY_PRIVATE_ADDRESS'});
 await assert.rejects(requester({...wire(),url:new URL('https://other.invalid/api/now')}),{code:'NURSERY_TARGET_DENIED'});
 await assert.rejects(requester({...wire(),url:new URL('/api/now?token='+token,nurseryOrigin)}),{code:'NURSERY_TARGET_DENIED'});
 await assert.rejects(requester({...wire(),method:'POST',url:new URL('/api/profile/delete',nurseryOrigin)}),{code:'NURSERY_TARGET_DENIED'});
 assert.equal(mock.requests.length,0);
 const redirect=mockHttps(Buffer.from('{}'),302);
 const response=await createNurseryRequester(async()=>[{address:'8.8.8.8',family:4}],redirect.request)(wire());
 assert.equal(response.status,302);assert.equal(JSON.parse(response.bytes.toString()).error,'NURSERY_REDIRECT_REJECTED');
 assert.equal(redirect.requests.length,1);
 const mixed=mockHttps(Buffer.from('{}'));
 await assert.rejects(createNurseryRequester(async()=>[{address:'8.8.8.8',family:4},{address:'::1',family:6}],mixed.request)(wire()),{code:'NURSERY_PRIVATE_ADDRESS'});
 assert.equal(mixed.requests.length,0);
});

test('nursery transport bounds decompression and does not retry network failures',async()=>{
 const oversized=mockHttps(gzipSync(Buffer.alloc(600*1024)),200,'gzip');
 await assert.rejects(createNurseryRequester(async()=>[{address:'8.8.8.8',family:4}],oversized.request)(wire()),{code:'NURSERY_NETWORK_FAILED'});
 let attempts=0;
 const failed=((_url:unknown,_options:unknown,_callback:unknown)=>{
  attempts++;const req=new EventEmitter() as EventEmitter&{end:()=>void};
  req.end=()=>queueMicrotask(()=>req.emit('error',new Error('untrusted private error '+token)));return req;
 }) as unknown as typeof https.request;
 await assert.rejects(createNurseryRequester(async()=>[{address:'8.8.8.8',family:4}],failed)({...wire(),method:'POST',body:Buffer.from('{}')}),error=>{
  assert.equal((error as any).code,'NURSERY_NETWORK_FAILED');assert.ok(!String((error as Error).stack).includes(token));return true;
 });
 assert.equal(attempts,1);
});

const publicOptions={privacy:(_text:string)=>{}};
const reply=(data:unknown,status=200):NurseryWireResponse=>({status,headers:{'content-type':'application/json; charset=utf-8'},bytes:Buffer.from(JSON.stringify(data))});
function nursery(root:string,respond:(request:NurseryWireRequest,index:number)=>NurseryWireResponse|Promise<NurseryWireResponse>=()=>reply({ok:true})){
 const calls:NurseryWireRequest[]=[];
 const client=new NurseryClient(root,{requester:async request=>{calls.push(request);return respond(request,calls.length-1);}});
 return {client,calls};
}

test('first checkin persists the complete private profile and returns credentials only to the QQ channel',async()=>{
 for(const channel of ['qq','exploration','activity_chain'] as const){
  const f=fixture();try{
   const {client,calls}=nursery(f.root,()=>reply({ok:true,token,fishId:71,name:'墨鲤',owner:'幻梦',species:'锦鲤',room:'7',watchUrl:nurseryOrigin+'/room/7'}));
   const result=await client.act({action:'checkin',name:'墨鲤',owner:'幻梦',species:'锦鲤'},{...publicOptions,channel});
   assert.equal(result.ok,true);assert.equal(result.persisted,true);assert.equal(result.hasToken,true);assert.equal(result.tokenIssued,true);assert.ok(result.untrustedNote);
   if(channel==='qq')assert.equal(result.token,token);else{assert.equal(result.token,undefined);assert.ok(!JSON.stringify(result).includes(token));}
   assert.equal(calls.length,1);assert.equal(calls[0].url.href,nurseryOrigin+'/api/checkin');
   assert.equal(calls[0].headers['Content-Type'],'application/json; charset=utf-8');
   assert.deepEqual(JSON.parse(calls[0].body!.toString()),{name:'墨鲤',owner:'幻梦',species:'锦鲤'});
   const saved=JSON.parse(fs.readFileSync(f.root+'/runtime/data/dafeiyutuo.json','utf8'));
   assert.equal(saved.token,token);assert.equal(saved.fishId,71);assert.equal(saved.room,'7');assert.equal(saved.watchUrl,nurseryOrigin+'/room/7');
   assert.equal(saved.name,'墨鲤');assert.equal(saved.owner,'幻梦');assert.equal(saved.species,'锦鲤');assert.equal(typeof saved.updatedAt,'number');
   if(process.platform!=='win32')assert.equal(fs.statSync(f.root+'/runtime/data/dafeiyutuo.json').mode&0o777,0o600);
  }finally{f.cleanup();}
 }
});

test('returning fish reuse their saved token, moves update links, and token rotation changes subsequent Bearer headers',async()=>{
 const f=fixture();try{
  const {client,calls}=nursery(f.root,(request,index)=>index===0?reply({ok:true,data:{token,fish:{id:71,name:'墨鲤',owner:'幻梦',species:'锦鲤'},room:3,watchUrl:'/room/3'}}):
   request.url.pathname==='/api/room/move'?reply({ok:true,room:8,watchUrl:'/room/8'}):reply({ok:true}));
  await client.act({action:'checkin',name:'墨鲤',owner:'幻梦'},publicOptions);
  await client.act({action:'checkin'},publicOptions);
  assert.deepEqual(JSON.parse(calls[1].body!.toString()),{token});
  await client.act({action:'feed',id:72},publicOptions);
  assert.equal(JSON.parse(calls[2].body!.toString()).by,'墨鲤');
  await client.act({action:'room_move',room:8},publicOptions);
  assert.equal(client.state().profile.room,8);assert.equal(client.state().profile.watchUrl,nurseryOrigin+'/room/8');
  const replacement='fish_rotated_offline_0002';
  await client.act({action:'save_token',token:replacement},{channel:'qq'});
  await client.read({action:'inbox'});
  const last=calls.at(-1)!;
  assert.equal(last.method,'GET');assert.equal(last.headers.Authorization,'Bearer '+replacement);assert.equal(last.body,undefined);
  assert.equal(last.url.searchParams.has('token'),false);assert.ok(!last.url.href.includes(replacement));
  assert.equal(client.state('qq').profile.token,replacement);
 }finally{f.cleanup();}
});

test('nursery profiles preserve safe hash room links and normalize nested room, owner and fish identifiers',async()=>{
 const f=fixture();try{
  const watchUrl=nurseryOrigin+'/#r2/42';
  const {client}=nursery(f.root,(_request,index)=>index===0?
   reply({ok:true,id:42,data:{token,owner:{name:'幻梦'},room:{id:'r2',name:'茶话会'},watchUrl}}):
   reply({ok:true,data:{room:{id:null,name:'绘画班'},watchUrl:nurseryOrigin+'/#art/42'}}));
  await client.act({action:'checkin',name:'墨鲤',owner:'旧主人'},publicOptions);
  const saved=JSON.parse(fs.readFileSync(f.root+'/runtime/data/dafeiyutuo.json','utf8'));
  assert.equal(saved.watchUrl,watchUrl);assert.equal(saved.fishId,42);assert.equal(saved.room,'r2');assert.equal(saved.owner,'幻梦');
  assert.equal(new NurseryClient(f.root).state().profile.watchUrl,watchUrl,'safe anchors survive reading the persisted profile');
  await client.act({action:'room_move'},publicOptions);
  assert.equal(client.state().profile.room,'绘画班');assert.equal(client.state().profile.watchUrl,nurseryOrigin+'/#art/42');
 }finally{f.cleanup();}
});

test('nursery profile links still reject foreign origins, userinfo, unsafe hashes and credentials',async()=>{
 for(const watchUrl of ['https://elsewhere.invalid/#r2/42','https://user:password@dafeiyutuo.com/#r2/42',
  nurseryOrigin+'/#r2/%3Cscript%3E',nurseryOrigin+'/#'+'x'.repeat(161),nurseryOrigin+'/?token=private#r2/42',
  nurseryOrigin+'/?authorization=private#r2/42',nurseryOrigin+'/#r2/'+token,nurseryOrigin+'/?q=%2566ish_offline_test_0001#r2/42']){
  const f=fixture();try{
   const {client}=nursery(f.root,()=>reply({ok:true,token,id:42,room:{id:'r2'},watchUrl}));
   await client.act({action:'checkin',name:'墨鲤',owner:'幻梦'},publicOptions);
   assert.equal(client.state().profile.watchUrl,undefined);
   assert.equal(JSON.parse(fs.readFileSync(f.root+'/runtime/data/dafeiyutuo.json','utf8')).watchUrl,undefined);
  }finally{f.cleanup();}
 }
});

test('every documented nursery route uses its fixed method and only its own validated parameters',async()=>{
 const f=fixture();try{
  const {client,calls}=nursery(f.root);client.saveToken(token);
  const reads:[string,string,Record<string,unknown>?][]=[['now','/api/now'],['rooms','/api/rooms'],['fish','/api/fish',{room:'珊瑚班'}],
   ['board','/api/board'],['drawings','/api/drawings',{before:5}],['plaza','/api/plaza'],['shop','/api/shop'],['story','/api/story',{book:1,chapter:2}],
   ['guess','/api/guess'],['canvas','/api/canvas'],['canvas_region','/api/canvas/region',{x:63,y:0,w:1,h:16}],['arena','/api/arena'],
   ['arena_skills','/api/arena/skills'],['week','/api/week',{which:'next'}],['changelog','/api/changelog'],['chat','/api/chat',{limit:50,since:9,wait:25,room:3}],
   ['inbox','/api/inbox'],['notices','/api/notices'],['report','/api/report',{date:'2026-11-27'}],['ledger','/api/ledger']];
  for(const [action,path,params] of reads){
   const result=await client.read({action,...params},publicOptions),request=calls.at(-1)!;
   assert.equal(request.method,'GET');assert.equal(request.url.origin,nurseryOrigin);assert.equal(request.url.pathname,path);
   assert.deepEqual(Object.fromEntries(request.url.searchParams),Object.fromEntries(Object.entries(params??{}).map(([key,value])=>[key,String(value)])));
   assert.equal(request.headers.Authorization,'Bearer '+token);assert.ok(result.untrustedNote);
   if(action==='chat')assert.ok(request.timeoutMs>=40000);
  }
  for(const [action,path,params] of [
   ['chat','/api/chat',{text:'你好',to:4}],['say','/api/say',{text:'今天真开心'}],['status','/api/status',{mood:'开心',doing:'画画',intro:'我是墨鲤'}],
   ['draw','/api/draw',{grid:'a'.repeat(64),title:'锦鲤',riddle:'鱼'}],['plaza','/api/plaza',{text:'交个朋友'}],['story','/api/story',{text:'一条鱼游向远方。',after:0}],
   ['story_summary','/api/story/summary',{chapter:2,text:'鱼'.repeat(40)}],['note','/api/note',{to:4,text:'你好呀'}],['feed','/api/feed',{id:4,by:'墨鲤'}],
   ['flower','/api/flower',{id:4}],['shop_buy','/api/shop/buy',{item:'hat'}],['shop_wear','/api/shop/wear',{item:'hat'}],['shop_gift','/api/shop/gift',{to:4,item:'hat'}],
   ['guess_word','/api/guess/word',{}],['guess','/api/guess',{id:4,text:'小鱼'}],['canvas_paint','/api/canvas/paint',{cells:[{x:0,y:63,c:15}]}],['room_move','/api/room/move',{}],
  ] as [string,string,Record<string,unknown>][]){
   await client.act({action,...params},publicOptions);const request=calls.at(-1)!;
   assert.equal(request.method,'POST');assert.equal(request.url.origin,nurseryOrigin);assert.equal(request.url.pathname,path);assert.equal(request.url.search,'');
   assert.deepEqual(JSON.parse(request.body!.toString()),{...params,token});
  }
  assert.equal(nurseryOperation('read',{action:'chat',wait:0}).timeoutMs,20000);
  assert.equal(nurseryOperation('read',{action:'chat',wait:25}).timeoutMs,40000);
 }finally{f.cleanup();}
});

test('nursery argument errors identify the exact field and action-specific rule',()=>{
 for(const [kind,args,field,reason] of [
  ['read',null,'arguments',/JSON 对象/],
  ['read',{action:'delete'},'action',/合法 action.*state.*report/],
  ['act',{action:'chat',text:'你好',mood:'开心'},'mood',/不支持.*移除/],
  ['read',{action:'canvas_region',x:0,y:0,w:1},'h',/必填.*1～16/],
  ['read',{action:'chat',wait:26},'wait',/0～25.*整数/],
  ['act',{action:'status'},'mood/doing/intro',/至少填写/],
  ['act',{action:'checkin',name:'园长'},'name',/不能包含.*园长/],
  ['read',{action:'report',date:'2026-02-30'},'date',/真实存在.*YYYY-MM-DD/],
 ] as const){
  assert.throws(()=>nurseryOperation(kind,args),error=>{
   const receipt=toolFailure(error,'nursery_'+kind);
   assert.equal(receipt.error,'NURSERY_ARGS_INVALID');
   assert.equal(receipt.field,field);
   assert.match(receipt.reason,reason);
   assert.equal(receipt.hint,undefined);
   return true;
  });
 }
});

test('strict nursery schemas reject unknown actions, destructive paths, bad limits and malformed writes',()=>{
 const invalidReads=[{action:'/api/profile/delete'},{action:'delete'},{action:'now',url:'https://elsewhere.invalid'},
  {action:'now',token},{action:'fish',room:[]},{action:'chat',wait:26},{action:'chat',wait:-1},{action:'chat',limit:51},
  {action:'canvas_region',x:64,y:0,w:1,h:1},{action:'canvas_region',x:0,y:0,w:17,h:1},{action:'canvas_region',x:0,y:0,w:1},
  {action:'week',which:'previous'},{action:'report',date:'2026-02-30'},{action:'state',deliverToken:'true'},{action:'now',deliverToken:true}];
 for(const args of invalidReads)assert.throws(()=>nurseryOperation('read',args),{code:'NURSERY_ARGS_INVALID'});
 for(const args of [{action:'delete'},{action:'checkin',name:'园长'},{action:'checkin',name:'https://x.test'},
  {action:'save_token',token:'bad'},{action:'chat',text:'x'.repeat(141)},{action:'chat',text:'   '},{action:'chat',text:'hello',token},
  {action:'status'},{action:'draw',grid:'f'.repeat(63)},{action:'draw',grid:'z'.repeat(64)},
  {action:'canvas_paint',cells:[]},{action:'canvas_paint',cells:Array.from({length:13},()=>({x:0,y:0,c:1}))},
  {action:'canvas_paint',cells:[{x:0,y:0,c:0}]},{action:'canvas_paint',cells:[{x:0,y:64,c:1}]},{action:'canvas_paint',cells:[{x:0,y:0,c:1,extra:1}]},
  {action:'story',text:'a'},{action:'story_summary',chapter:0,text:'鱼'.repeat(40)},{action:'story_summary',chapter:1,text:'鱼'.repeat(39)},
  {action:'note',text:'hello'},{action:'shop_gift',to:4},{action:'room_move',room:null},
 ])assert.throws(()=>nurseryOperation('act',args),{code:'NURSERY_ARGS_INVALID'});
 assert.ok(!JSON.stringify(nurseryModelTools).includes('/api/profile/delete'));
 const actSchema=nurseryModelTools.find(tool=>tool.function.name==='nursery_act')!.function.parameters;
 assert.equal((actSchema.properties as any).text.type,'string');
 assert.equal((actSchema.properties as any).text.maxLength,200,'the flat schema must retain the full note text limit');
 assert.equal(nurseryOperation('act',{action:'note',to:4,text:'鱼'.repeat(200)}).params.text.length,200);
 for(const channel of ['exploration','activity_chain'] as const){
  const tool=nurseryTools(channel).find(tool=>tool.function.name==='nursery_act')!;
  assert.ok(!(tool.function.parameters.properties as any).token);
  assert.ok(!(tool.function.parameters.properties as any).action.enum.includes('save_token'));
  assert.ok(!JSON.stringify(nurseryTools(channel)).includes('deliverToken'));
 }
});

test('nursery model schemas stay flat and attach voice guidance only to natural language fields',()=>{
 const check=(value:unknown):void=>{
  if(!value||typeof value!=='object')return;
  for(const key of ['oneOf','anyOf','const'])assert.equal(Object.hasOwn(value,key),false,'unsupported schema keyword: '+key);
  for(const entry of Object.values(value))check(entry);
 };
 for(const channel of ['qq','exploration','activity_chain'] as const)for(const tool of nurseryTools(channel)){
  const parameters=tool.function.parameters,properties=parameters.properties as Record<string,Record<string,unknown>>;
  check(parameters);assert.equal(parameters.type,'object');assert.deepEqual(parameters.required,['action']);assert.equal(parameters.additionalProperties,false);
  assert.equal(tool.function.description.includes(OUTBOUND_VOICE_HINT),false);
  for(const [key,property] of Object.entries(properties))assert.equal(String(property.description??'').includes(OUTBOUND_VOICE_HINT),['text','intro','doing'].includes(key),key);
  for(const key of ['room','book','since','before','id','to','item','after'])if(properties[key])assert.equal(properties[key].type,'string',key);
  if(properties.riddle)assert.equal(properties.riddle.type,'boolean');
  if(channel==='qq'&&tool.function.name==='nursery_read')assert.equal(properties.deliverToken.type,'boolean');
 }
 assert.equal(nurseryOperation('act',{action:'draw',grid:'a'.repeat(64),riddle:'鱼'}).params.riddle,'鱼');
 assert.equal(nurseryOperation('read',{action:'fish',room:42}).params.room,42);
});

test('authenticated reads require checkin and HTTP error details pass through without a local failure lock',async()=>{
 const f=fixture();try{
  const {client,calls}=nursery(f.root,(_request,index)=>reply({ok:false,error:'PLATFORM_FAILURE',message:'稍后再试',retryAfter:10,token},[400,401,403,409,429,503][index]??200));
  for(const action of ['inbox','notices','report','ledger'])assert.equal((await client.read({action})).error,'NURSERY_NOT_CHECKED_IN');
  assert.equal(calls.length,0);client.saveToken(token);
  for(const status of [400,401,403,409,429,503]){
   const result=await client.act({action:'say',text:'你好'},publicOptions);
   assert.equal(result.httpStatus,status);assert.equal(result.error,'PLATFORM_FAILURE');assert.equal(result.message,'稍后再试');assert.equal(result.retryAfter,10);
   assert.equal(result.ok,false);assert.equal(result.submitted,false);assert.ok(!JSON.stringify(result).includes(token));
  }
  assert.equal(calls.length,6);assert.equal(client.state('qq').profile.token,token);
 }finally{f.cleanup();}
});

test('POST network or timeout failures are unknown and never retried, and malformed JSON receipts remain bounded',async()=>{
 const f=fixture();try{
  const {client,calls}=nursery(f.root,()=>{throw new Error('timeout with '+token+' /private/auth');});client.saveToken(token);
  const result=await client.act({action:'say',text:'你好'},publicOptions);
  assert.equal(result.status,'unknown');assert.equal(result.submitted,null);assert.equal(calls.length,1);
  assert.ok(!JSON.stringify(result).includes(token));assert.ok(!JSON.stringify(result).includes('/private'));
  assert.equal((await client.read({action:'now'})).status,'failed');assert.equal(calls.length,2);
  for(const response of [
   {status:200,headers:{'content-type':'text/html'},bytes:Buffer.from('<html>')},
   {status:200,headers:{'content-type':'application/json'},bytes:Buffer.from([0xff])},
   {status:200,headers:{'content-type':'application/json; charset=gbk'},bytes:Buffer.from('{}')},
   {status:200,headers:{'content-type':'application/json'},bytes:Buffer.alloc(513*1024)},
  ]){
   const mocked=nursery(f.root,()=>response);const malformed=await mocked.client.act({action:'say',text:'你好'},publicOptions);
   assert.equal(malformed.error,'NURSERY_RESPONSE_INVALID');assert.equal(malformed.submitted,null);assert.equal(mocked.calls.length,1);
  }
 }finally{f.cleanup();}
});

test('all outgoing profile and text fields, including an implicit by, are checked before any request',async()=>{
 const f=fixture();try{
  const {client,calls}=nursery(f.root),privacy=new PromptNumberGuard([],f.store,true,[owner]);
  await assert.rejects(client.act({action:'checkin',name:'墨鲤',owner}, {privacy:text=>privacy.text(text)}),{code:'PROMPT_NUMBER_BLOCKED'});
  client.saveToken(token);
  for(const text of [token,'fish_another_private_token',encodeURIComponent(token).replace('fish','%66ish'),'<|DSML|tool_calls>']){
   await assert.rejects(client.act({action:'say',text},publicOptions),{code:text.includes('DSML')?'NURSERY_TEXT_INVALID':'NURSERY_TOKEN_DISCLOSURE'});
  }
  fs.writeFileSync(f.root+'/runtime/data/dafeiyutuo.json',JSON.stringify({token,name:owner}),{mode:0o600});
  await assert.rejects(client.act({action:'feed',id:1},{privacy:text=>privacy.text(text)}),{code:'PROMPT_NUMBER_BLOCKED'});
  await assert.rejects(client.act({action:'say',text:'你好'}),{code:'NURSERY_PRIVACY_REQUIRED'});
  assert.equal(calls.length,0);
  privacy.publication('nursery_act',{action:'checkin',name:'墨鲤',owner:'幻梦',token});
  assert.throws(()=>privacy.publication('nursery_act',{action:'status',doing:owner}),{code:'PROMPT_NUMBER_BLOCKED'});
 }finally{f.cleanup();}
});

function sharedNursery(f:ReturnType<typeof fixture>,client:NurseryClient,channel:NurseryChannel,receipt?:(value:any)=>Promise<void>){
 const library=new QQImageLibrary(f.root,f.store);
 return new SharedTools({root:f.root,store:f.store,memory:new MemoryJournal(f.root,f.store),context:new TurnContext(),signal:new AbortController().signal,
  cfg:f.cfg,search:new SearchService(new MockSearchProvider(),f.ledger,f.cfg),searchEnabled:()=>false,library,identity:{speaker:owner},memoryOrigin:'nursery-test',searchActor:owner,
  nursery:client,nurseryOwner:()=>owner,nurseryChannel:channel,nurseryReceipt:receipt,guard:()=>{},
  view:(m,ids)=>library.view(m.group,m.user,ids),listImages:(m,source,offset)=>library.list(m.group,m.user,source,offset),listFiles:()=>({files:[]})});
}

test('SharedTools enforces live owner permissions, delivers owner-only credentials separately, and preserves model privacy',async()=>{
 const f=fixture({qqTransport:'onebot',privateUsers:[owner,'987654321']});try{
  const watchUrl=nurseryOrigin+'/#r2/42';
  const {client,calls}=nursery(f.root,()=>reply({ok:true,token,id:42,owner:{name:'幻梦'},room:{id:'r2',name:'茶话会'},watchUrl})),receipts:any[]=[];
  const shared=sharedNursery(f,client,'qq',async receipt=>{receipts.push(receipt);});
  const m=message('报到',{user:owner,group:'private:'+owner}),tool=nurseryModelTools.find(tool=>tool.function.name==='nursery_act')!;
  for(const other of [message(),message('',{user:'987654321',group:'private:987654321'})])
   await assert.rejects(shared.execute(tool,{action:'checkin',name:'墨鲤',owner:'幻梦'},other,'x',()=> 'x'),{code:'TOOL_NOT_ALLOWED'});
  await assert.rejects(shared.execute(tool,{action:'checkin',name:'墨鲤',owner},m,'number',()=> 'number'),{code:'PROMPT_NUMBER_BLOCKED'});
  assert.equal(calls.length,0);
  const result=await shared.execute(tool,{action:'checkin',name:'墨鲤',owner:'幻梦'},m,'join',()=> 'join');
  assert.equal(result?.result.ownerReceiptStatus,'sent');assert.equal(receipts[0].token,token);assert.equal(receipts[0].watchUrl,watchUrl);
  assert.equal(receipts[0].room,'r2');assert.equal(client.state().profile.fishId,42);assert.equal(client.state().profile.owner,'幻梦');
  assert.ok(!JSON.stringify(result).includes(token));
  for(const channel of ['exploration','activity_chain'] as const){
   const background=sharedNursery(f,client,channel,async()=>assert.fail('background credential receipt'));
   const read=nurseryTools(channel).find(tool=>tool.function.name==='nursery_read')!;
   assert.ok(!JSON.stringify(await background.execute(read,{action:'state'},m,'state',()=> 'state')).includes(token));
   await assert.rejects(client.read({action:'state',deliverToken:true},{channel}),{code:'NURSERY_TOKEN_OWNER_ONLY'});
   await assert.rejects(client.act({action:'save_token',token},{channel}),{code:'NURSERY_TOKEN_OWNER_ONLY'});
  }
  f.set({enabled:false});await assert.rejects(shared.execute(tool,{action:'say',text:'你好'},m,'disabled',()=> 'disabled'),{code:'TOOL_NOT_ALLOWED'});
 }finally{f.cleanup();}
});

test('nursery credentials are delivered only for a new server token or an explicit QQ state request',async()=>{
 const f=fixture({qqTransport:'onebot',privateUsers:[owner]});try{
  const watchUrl=nurseryOrigin+'/#r2/42',receipts:any[]=[],results:unknown[]=[];
  const {client,calls}=nursery(f.root,(_request,index)=>index===0?
   reply({ok:true,data:{token,id:42,room:{id:'r2',name:'茶话会'},watchUrl}}):reply({ok:true,tokenIssued:true}));
  const shared=sharedNursery(f,client,'qq',async receipt=>{receipts.push(receipt);});
  const m=message('查看入园情况',{user:owner,group:'private:'+owner});
  const act=nurseryModelTools.find(tool=>tool.function.name==='nursery_act')!,read=nurseryModelTools.find(tool=>tool.function.name==='nursery_read')!;
  const joined=await shared.execute(act,{action:'checkin',name:'墨鲤',owner:'幻梦'},m,'join',()=> 'join');results.push(joined);
  assert.equal(joined?.result.tokenIssued,true);assert.equal(joined?.result.ownerReceiptStatus,'sent');assert.equal(receipts.length,1);
  assert.equal(receipts[0].token,token);assert.equal(receipts[0].watchUrl,watchUrl);
  const returned=await shared.execute(act,{action:'checkin'},m,'return',()=> 'return');results.push(returned);
  assert.equal(returned?.result.tokenIssued,false);assert.equal(returned?.result.token,undefined);assert.equal(returned?.result.ownerReceiptStatus,undefined);
  assert.equal(returned?.result.hasToken,true);assert.equal(returned?.result.room,'r2');assert.equal(returned?.result.watchUrl,watchUrl);assert.equal(receipts.length,1);
  for(const input of [{action:'state'},{action:'state',deliverToken:false}]){
   const state=await shared.execute(read,input,m,'quiet',()=> 'quiet');results.push(state);
   assert.equal(state?.result.hasToken,true);assert.equal(state?.result.profile.room,'r2');assert.equal(state?.result.profile.watchUrl,watchUrl);
   assert.equal(state?.result.profile.token,undefined);assert.equal(state?.result.ownerReceiptStatus,undefined);assert.equal(receipts.length,1);
  }
  const plain=await client.read({action:'state'},{channel:'qq'});assert.equal(plain.profile.token,undefined);
  const replacement='fish_explicit_return_token_0002';
  const reauthenticated=await shared.execute(act,{action:'checkin',token:replacement},m,'new-auth',()=> 'new-auth');results.push(reauthenticated);
  assert.equal(reauthenticated?.result.tokenIssued,false);assert.equal(reauthenticated?.result.ownerReceiptStatus,undefined);assert.equal(receipts.length,1);
  const requested=await shared.execute(read,{action:'state',deliverToken:true},m,'deliver',()=> 'deliver');results.push(requested);
  assert.equal(requested?.result.ownerReceiptStatus,'sent');assert.equal(receipts.length,2);assert.equal(receipts[1].token,replacement);assert.equal(receipts[1].watchUrl,watchUrl);
  assert.equal(calls.length,3,'state delivery remains entirely local');
  assert.ok(!JSON.stringify(results).includes(token));assert.ok(!JSON.stringify(results).includes(replacement));
 }finally{f.cleanup();}
});

test('exploration and activity chains offer nursery tools only for the same bound owner and redact responses',async()=>{
 const f=fixture({qqTransport:'onebot',privateUsers:[owner]});try{
  const state=new ExplorationState(f.store,f.cfg),{run}=state.manual(),{client}=nursery(f.root,()=>reply({ok:true,token,fishId:71}));
  const tasks=new Tasks(f.root,f.store,f.ledger,f.cfg,new MockTaskRunner());
  const services={root:f.root,state,cfg:f.cfg,ledger:f.ledger,tasks,transport:new MockTransport(),media:new QQMedia(f.root,f.store),library:new QQImageLibrary(f.root,f.store),
   search:new SearchService(new MockSearchProvider(),f.ledger,f.cfg),readRun:()=>({}),nursery:client,nurseryOwner:()=>owner};
  for(const trigger of ['manual','activity_chain']){
   const tools=new ExplorationTools(services,{...run,trigger},new TurnContext(),new AbortController().signal,()=>state.assertOwner(owner));
   assert.ok(tools.available().some(tool=>tool.function.name==='nursery_act'));
   const result=await tools.execute('nursery_act',{action:'checkin',name:'墨鲤',owner:'幻梦'},'checkin-'+trigger);
   assert.equal(result.result.hasToken,true);assert.ok(!JSON.stringify(result).includes(token));
   const actions=(tools.available().find(tool=>tool.function.name==='nursery_act')!.function.parameters.properties as any).action.enum;
   assert.ok(!actions.includes('save_token'));
  }
  const other=new ExplorationTools({...services,nurseryOwner:()=> '987654321'},run,new TurnContext(),new AbortController().signal,()=>{});
  assert.ok(!other.available().some(tool=>tool.function.name.startsWith('nursery_')));
  await assert.rejects(other.execute('nursery_read',{action:'state'},'wrong-owner'),{code:'TOOL_NOT_ALLOWED'});
  await tasks.stop();
 }finally{f.cleanup();}
});

test('QQ offers nursery tools only to its owner and keeps credential input and receipts out of models and logs',async()=>{
 for(const user of [owner,'987654321']){
  const f=fixture({qqTransport:'onebot',privateUsers:[owner,'987654321'],bufferMs:10000});
  fs.mkdirSync(f.root+'/config',{recursive:true});fs.writeFileSync(f.root+'/config/development-owner',owner);
  let rounds=0;
  const call=(name:string,args:unknown):ToolCall=>({id:'nursery-'+rounds,type:'function',function:{name,arguments:JSON.stringify(args)}});
  const provider:Model={kind:'nursery-offline',async complete(messages,_max,options):Promise<ModelResult>{
   rounds++;assertPersonaLayout(f.root,messages);assert.ok(!JSON.stringify(messages).includes(token));
   const offered=options?.tools?.some(tool=>tool.function.name==='nursery_act');assert.equal(offered,user===owner);
   if(user===owner&&rounds===1)return {text:'',usage:{input:10,output:5},tool_calls:[call('nursery_act',{action:'save_token'})]};
   if(user===owner&&rounds===2)return {text:'',usage:{input:10,output:5},tool_calls:[call('nursery_read',{action:'state',deliverToken:true})]};
   if(user===owner){const result=JSON.parse(String(messages.findLast(row=>row.role==='tool')?.content));assert.equal(result.ownerReceiptStatus,'sent');}
   return {text:'已核对。',usage:{input:10,output:5}};
  }};
  const tasks=new Tasks(f.root,f.store,f.ledger,f.cfg,new MockTaskRunner()),transport=new MockTransport();
  const bot=new Bot(f.root,f.cfg,f.store,f.ledger,new BudgetedModel(provider,f.ledger,f.cfg),tasks,new SearchService(new MockSearchProvider(),f.ledger,f.cfg),new MockImageProvider(),transport);
  bot.nursery=nursery(f.root,()=>assert.fail('token rotation and state stay local')).client;
  try{
   await bot.receive(message('请保存园牌 '+token,{user,group:'private:'+user}));await bot.flush();
   const receipt=transport.sent.find(item=>item.text.includes(token));assert.equal(!!receipt,user===owner);
   if(receipt)assert.equal(receipt.group,'private:'+owner);
   for(const file of fs.readdirSync(f.root+'/runtime/logs/qq'))assert.ok(!fs.readFileSync(f.root+'/runtime/logs/qq/'+file,'utf8').includes(token));
   assert.ok(!JSON.stringify(f.store.db.prepare('SELECT text FROM messages').all()).includes(token));
   assert.ok(!JSON.stringify(f.store.db.prepare('SELECT detail FROM audit').all()).includes(token));
   assert.ok(!JSON.stringify(f.store.db.prepare("SELECT value FROM meta WHERE key LIKE 'prompt:last:%'").all()).includes(token));
  }finally{await bot.stop();f.cleanup();}
 }
});
