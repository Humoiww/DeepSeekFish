import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {Bot,hasDevelopmentKeyword} from '../src/agent/bot.js';
import {BudgetedModel} from '../src/agent/model.js';
import {Tasks} from '../src/codex/tasks.js';
import {MockTaskRunner} from '../src/codex/runner.js';
import {developmentSource,developmentMessages} from '../src/development/intake.js';
import {Jobs} from '../src/development/jobs.js';
import {MockImageProvider} from '../src/image/provider.js';
import {PersonMemory} from '../src/memory/people.js';
import {QzoneMemory} from '../src/memory/qzone.js';
import {MockTransport} from '../src/qq/adapter.js';
import {OneBotTransport,normalizeOneBot} from '../src/qq/onebot.js';
import {ForwardRecords} from '../src/qq/forward.js';
import {QQImageClient} from '../src/qq/image-client.js';
import {QQMedia} from '../src/qq/media.js';
import {QQAttachments} from '../src/qq/received-attachments.js';
import {ActivityChains,activityChainStatus} from '../src/qq/activity-chain.js';
import {MockSearchProvider,SearchService} from '../src/search/provider.js';
import {TiebaAccountClient} from '../src/tieba/client.js';
import {ExplorationState} from '../src/exploration/state.js';
import {ExplorationWorker} from '../src/exploration/worker.js';
import {QQImageLibrary} from '../src/qq/image-library.js';
import type {Model,Message,ChatMessage,ModelTool} from '../src/types.js';
import {fixture,assertPersonaLayout} from './helpers.js';

const owner='20002',self='10001',group='123456',policy={groups:[group,'654321'],names:['肥鱼']};
const words={type:'text',data:{text:'问一下 GPT 小姐。'}};
const neonWords={type:'text',data:{text:'Neon，问一下 GPT 小姐。'}};
const ping={type:'at',data:{qq:self}};
function event(extra:Record<string,unknown>={}){
 return {post_type:'message',message_type:'group',self_id:self,user_id:owner,group_id:group,
  message_id:'1',time:Math.floor(Date.now()/1000),message:[ping,words],...extra};
}

function bindOwner(root:string){
 fs.mkdirSync(path.join(root,'config'),{recursive:true});fs.writeFileSync(path.join(root,'config/development-owner'),owner);
}
function assertNoDevelopment(root:string,messages:ChatMessage[],tools:ModelTool[]=[]){
 assertPersonaLayout(root,messages);
 assert.doesNotMatch(JSON.stringify(tools),/request_development|development_status|developmentMessages|Neon小猫|ask_development/i);
 assert.doesNotMatch(messages.filter(message=>message.role==='system').map(message=>String(message.content)).join('\n'),/request_development|development_status|developmentMessages|Neon小猫|ask_development/i);
}

test('development intake merges ordinary owner requests in time order and records confirmed live follow-ups only once',()=>{
 const f=fixture(),jobs=new Jobs(f.root);
 const at=Date.now();
 const send=(source:string,time:number,brief=source,activityChainId?:string)=>{
  jobs.record({source,messageId:source,text:source,at:time,activityChainId});
  jobs.request(source,at,{action:'send',goal:source,brief,criteria:[source,'共同要求']});
 };
 try{
  send('补充二',at+2);
  send('任务链问题',at+1,'[activity-chain:chain-id]\n任务链问题','chain-id');
  send('原需求',at);
  send('补充一',at+1);
  const job=jobs.tx(()=>jobs.createPending(owner,jobs.pending()!,'agy'));
  assert.deepEqual(jobs.list().map(entry=>entry.id),[job.id]);
  assert.deepEqual(job.requests.map(entry=>entry.source),['原需求','补充一','补充二']);
  assert.equal(job.goal,'原需求');
  assert.deepEqual(job.criteria,['原需求','共同要求','补充一','补充二']);
  assert.equal(jobs.pending('send'),undefined);
  assert.equal(jobs.pending()?.source,'任务链问题');
  send('执行中追问',at+3);
  jobs.acceptSteer(job,'执行中追问','turn-1');
  jobs.acceptSteer(job,'执行中追问','turn-1');
  assert.equal(jobs.pending('send'),undefined);
  assert.equal(jobs.get(job.id)?.followUps?.length,1);
  assert.equal(jobs.get(job.id)?.requests.at(-1)?.source,'执行中追问');
  send('旧积压',at+4);
  send('打断后新需求',at+6);
  jobs.tx(()=>jobs.cancelMessages(at+5));
  assert.equal(jobs.pending('send')?.source,'打断后新需求');
  assert.equal(jobs.pending()?.source,'任务链问题');
 }finally{jobs.db.close();f.cleanup();}
});

test('development sources accept the bound owner in enabled groups with ordinary group wake rules',()=>{
 const get=(values:Record<string,unknown>={})=>developmentSource(normalizeOneBot(event(values),self)!,owner,policy);
 assert.equal(get()?.text,words.data.text);
 assert.ok(get({message:[{type:'text',data:{text:'肥鱼，找 GPT 小姐聊聊。'}}]}));
 assert.notEqual(get()?.source,get({group_id:'654321'})?.source);
 assert.equal(get({group_id:'555555'}),undefined);
 assert.equal(get({user_id:'30003',sender:{nickname:'老大',role:'owner'}}),undefined);
 assert.equal(get({sender:{user_id:'30003'}}),undefined);
 assert.equal(get({message:[words]}),undefined);
 assert.equal(get({message:[ping,{type:'reply',data:{id:'999'}},words]}),undefined);
 assert.equal(get({message:[ping,{type:'forward',data:{id:'forwarded'}},words]}),undefined);
 assert.ok(get({message_type:'private',message:[words]}));
});

test('an owner group turn reports invalid source ranges and permits omitting a lone source number',async()=>{
 const f=fixture({qqTransport:'onebot',groups:[group],names:policy.names,privateUsers:[owner]});
 const transport=new MockTransport();let turns=0;
 const provider:Model={kind:'fixture',async complete(messages,_max,options){
  turns++;
  assert.ok(options?.tools?.some(t=>t.function.name==='request_development'));
  assert.ok(!options?.tools?.some(t=>t.function.name==='development_status'));
  if(turns===2){
   const failure=messages.find(message=>message.role==='tool'&&message.tool_call_id==='handoff-1');
   assert.ok(failure);
   assert.deepEqual(JSON.parse(String(failure.content)),{error:'DEV_SOURCE_INVALID',stage:'request_development',
    field:'messageNumber',reason:'本轮只有 messageNumber 1 可选，请改用合法序号。'});
  }
  return {text:'',usage:{input:5,output:3},tool_calls:[{id:'handoff-'+turns,type:'function',function:{name:'request_development',
   arguments:JSON.stringify({...(turns===1?{messageNumber:2}:{}),brief:'聊聊这个问题。',reply:'我去问 GPT 小姐。'})}}]};
 }};
 const bot=new Bot(f.root,f.cfg,f.store,f.ledger,new BudgetedModel(provider,f.ledger,f.cfg),
  new Tasks(f.root,f.store,f.ledger,f.cfg,new MockTaskRunner()),new SearchService(new MockSearchProvider(),f.ledger,f.cfg),new MockImageProvider(),transport);
 try{
  fs.mkdirSync(path.join(f.root,'config'),{recursive:true});
  fs.writeFileSync(path.join(f.root,'config/development-owner'),owner);
  const inbound=normalizeOneBot(event({message:[ping,neonWords]}),self)!,source=developmentSource(inbound,owner,f.cfg());assert.ok(source);
  const inbox=path.join(f.root,'runtime/data/development-inbox');fs.mkdirSync(inbox);
  fs.writeFileSync(path.join(inbox,source.source),'recorded');
  await bot.receive(inbound);await bot.flush();
  assert.equal(turns,2);
  assert.equal(JSON.parse(fs.readFileSync(path.join(inbox,source.source+'.request'),'utf8')).brief,'聊聊这个问题。');
  assert.equal(transport.sent[0]?.group,group);
 }finally{await bot.stop();f.cleanup();}
});

for(const needsDiscussion of [true,false])test(needsDiscussion?
 'the start tool saves the chain before handing over the discussion':'the start tool queues an owner plan without a development inbox',async()=>{
 const f=fixture({qqTransport:'onebot',groups:[group],names:policy.names,privateUsers:[owner]});
 const transport=new MockTransport();
 const nextStep='用结论补充测试帖的 16 楼。';
 const provider:Model={kind:'fixture',async complete(messages,_max,options){
  const offered=options?.tools??[];
  const plain=offered.find(tool=>tool.function.name==='request_development');
  const start=offered.find(tool=>tool.function.name==='activity_chain_start');assert.ok(start);
  assert.equal(Object.hasOwn(start.function.parameters.properties as object,'discussion'),needsDiscussion);
  if(needsDiscussion){assert.ok(plain);assert.ok(!Object.hasOwn(plain.function.parameters.properties as object,'followUp'));}
  else{
   assert.equal(plain,undefined);assert.ok(!offered.some(tool=>tool.function.name==='development_status'));
   assert.doesNotMatch(JSON.stringify(offered),/request_development|developmentMessages|Neon小猫/);
   assert.doesNotMatch(messages.filter(message=>message.role==='system').map(message=>String(message.content)).join('\n'),/request_development|developmentMessages|Neon小猫/);
   assert.ok(messages.some(message=>message.role==='system'&&String(message.content).includes('ownerMessages')));
   assert.equal(options?.maxOutputTokens,undefined);
  }
  assertPersonaLayout(f.root,messages);
  return {text:'',usage:{input:5,output:3},tool_calls:[{id:'start',type:'function',function:{name:'activity_chain_start',
   arguments:JSON.stringify({messageNumber:1,reply:'我开一条任务链。',...(needsDiscussion?
    {discussion:'问怎么检索记忆。',nextStep}:{steps:[nextStep,'画一张图。']})})}}]};
 }};
 const model=new BudgetedModel(provider,f.ledger,f.cfg);
 const bot=new Bot(f.root,f.cfg,f.store,f.ledger,model,new Tasks(f.root,f.store,f.ledger,f.cfg,new MockTaskRunner()),
  new SearchService(new MockSearchProvider(),f.ledger,f.cfg),new MockImageProvider(),transport);
 bot.activityChains=new ActivityChains(f.root,f.store,model,id=>id===owner,async()=>{throw Error('unexpected publication');});
 let chainId='';
 const send=transport.send.bind(transport);
 transport.send=async(message,text)=>{
  const result=activityChainStatus(f.store,owner,{});
  assert.ok('chains' in result);assert.equal(result.chains.length,1);
  assert.equal(result.chains[0].nextStep,nextStep);assert.equal(result.chains[0].followUp,'tools');
  assert.equal(result.chains[0].state,needsDiscussion?'waiting_discussion':'queued');
  chainId=result.chains[0].chainId;
  await send(message,text);
 };
 try{
  fs.mkdirSync(path.join(f.root,'config'),{recursive:true});fs.writeFileSync(path.join(f.root,'config/development-owner'),owner);
  const inbound=normalizeOneBot(event({message:[ping,needsDiscussion?neonWords:{type:'text',data:{text:'先查帖子，再画张图。'}}]}),self)!;
  const source=developmentSource(inbound,owner,f.cfg());assert.ok(source);
  const inbox=path.join(f.root,'runtime/data/development-inbox');
  if(needsDiscussion){
   fs.mkdirSync(inbox);
   fs.writeFileSync(path.join(inbox,source.source),'recorded');
  }
  await bot.receive(inbound);await bot.flush();
  assert.ok(chainId);assert.equal(transport.sent.length,1);
  const detail=await new (await import('../src/web/activity.js')).ActivityHistory(f.root,f.store,f.store).detail('chain:'+chainId);
  if(needsDiscussion){
   const plan=JSON.parse(fs.readFileSync(path.join(inbox,source.source+'.request'),'utf8'));
   assert.match(plan.brief,/^\[activity-chain:[a-f0-9-]+\]/);assert.match(plan.brief,/问怎么检索记忆/);
   assert.ok(detail.events.some(step=>step.name==='已将讨论交给 Neon小猫'));
  }else{
   assert.equal(fs.existsSync(inbox),false);
   assert.equal(detail.events.find(step=>step.name==='已排好任务步骤')?.result.text,`1. ${nextStep}\n2. 画一张图。`);
  }
 }finally{await bot.stop();f.cleanup();}
});


test('owner QQ turn offers unique tool names with attachments and all optional tool groups enabled',async t=>{
 const f=fixture({qqTransport:'onebot',privateUsers:[owner],search:true,images:true});
 t.mock.method(TiebaAccountClient.prototype,'moderatorAuthorized',async()=>true);
 const transport=Object.assign(new MockTransport(),{
  identity:async()=>({userId:self}),
  async meme(){throw Error('unexpected meme send');},
 });
 const wire=new OneBotTransport(f.root,'ws://127.0.0.1:1','fixture-token',f.store,async()=>{},()=>true,
  ()=>{throw Error('unexpected OneBot connection');});
 const media=new QQMedia(f.root,f.store);
 const requests:string[][]=[];
 const provider:Model={kind:'fixture',async complete(_messages,_max,options){
  requests.push((options?.tools??[]).map(tool=>tool.function.name));
  return {text:'收到。',usage:{input:5,output:3}};
 }};
 const model=new BudgetedModel(provider,f.ledger,f.cfg);
 const bot=new Bot(f.root,f.cfg,f.store,f.ledger,model,new Tasks(f.root,f.store,f.ledger,f.cfg,new MockTaskRunner()),
  new SearchService(new MockSearchProvider(),f.ledger,f.cfg),new MockImageProvider(),transport,
  new PersonMemory(f.root,f.store,wire,f.cfg),new QQImageClient(f.root),new QzoneMemory(f.root,f.store,wire,f.cfg),
  media,new ForwardRecords(f.store,wire,()=>true,media),new QQAttachments(f.root,f.store,wire,()=>true));
 bot.activityChains=new ActivityChains(f.root,f.store,model,id=>id===owner,async()=>{throw Error('unexpected publication');});
 try{
  fs.mkdirSync(path.join(f.root,'config'),{recursive:true});
  fs.writeFileSync(path.join(f.root,'config/development-owner'),owner);
  const inbound=normalizeOneBot(event({message_type:'private',message:[neonWords]}),self);
  assert.ok(inbound);
  await bot.receive(inbound);
  await bot.flush();
  assert.equal(requests.length,1);
  const [names]=requests,unique=new Set(names);
  for(const name of ['list_qq_attachments','download_qq_attachment','view_qq_attachment','read_forward',
   'search_web','fetch_page','browse_page','download_image','publish_tieba','apply_tieba_moderator',
   'get_person','get_qzone','generate_image','send_image','collect_meme','list_files','send_file','generate_video',
   'activity_chain_start','activity_chain_status','activity_chain_cancel','request_development','development_status']){
   assert.ok(unique.has(name),'missing enabled tool '+name);
  }
  assert.equal(unique.size,names.length,'duplicate tools: '+names.filter((name,index)=>names.indexOf(name)!==index).join(', '));
  assert.equal(transport.sent[0]?.text,'收到。');
 }finally{
  await bot.stop();
  wire.stop();
  f.cleanup();
 }
});

test('Bot keyword selection filters authorized owner sources without changing the intake contract',()=>{
 const f=fixture({qqTransport:'onebot',groups:policy.groups,names:policy.names,privateUsers:[owner]});
 try{
  bindOwner(f.root);
  const source=(text:string,privateChat=false)=>normalizeOneBot(event({message_type:privateChat?'private':'group',message:privateChat?[{type:'text',data:{text}}]:[ping,{type:'text',data:{text}}]}),self)!;
  const selected=(batch:Message[])=>developmentMessages(f.root,batch,f.cfg()).filter(value=>hasDevelopmentKeyword(value.text));
  for(const privateChat of [false,true]){
   const plain=source('今天只是聊聊天。',privateChat);
   assert.ok(developmentSource(plain,owner,f.cfg()));assert.equal(developmentMessages(f.root,[plain],f.cfg()).length,1);assert.deepEqual(selected([plain]),[]);
   for(const word of ['neon','Neon','NEON','nEoN']){
    assert.equal(hasDevelopmentKeyword('请 '+word+' 看看。'),true);
    const message=source('请 '+word+' 看看。',privateChat);assert.ok(developmentSource(message,owner,f.cfg()));
    assert.equal(developmentMessages(f.root,[plain,message],f.cfg()).length,2);assert.equal(selected([plain,message]).length,1);
   }
   const direct=source('neon 帮忙看看。',privateChat);
   for(const rejected of [{...direct,user:'30003'},{...direct,oneBotDirect:undefined},
    {...direct,at:Date.now()-241000},{...direct,at:Date.now()+241000},
    {...direct,oneBotDirect:{self,text:'/fish neon'}}] satisfies Message[]){
    assert.equal(developmentSource(rejected,owner,f.cfg()),undefined);assert.deepEqual(selected([rejected]),[]);
   }
   assert.deepEqual(selected([{...plain,text:'neon'}]),[],'formatted text is not direct authority');
  }
  assert.equal(developmentSource(source('neon'),owner,{...policy,groups:[]}),undefined);
  assert.equal(developmentSource({...source('neon'),mentioned:false},owner,policy),undefined);
  assert.ok(developmentSource({...source('肥鱼 NEON'),mentioned:false},owner,policy));
 }finally{f.cleanup();}
});

test('ordinary owner chat hides development tools and guidance even when an older failure is pending',async()=>{
 const f=fixture({qqTransport:'onebot',privateUsers:[owner],search:false}),transport=new MockTransport();let calls=0;
 const provider:Model={kind:'ordinary-owner',async complete(messages,_max,options){
  calls++;assertNoDevelopment(f.root,messages,options?.tools);assert.equal(options?.maxOutputTokens,undefined);
  assert.ok(!options?.tools?.some(tool=>tool.function.name==='activity_chain_start'));
  return {text:'',usage:{input:5,output:3},tool_calls:[{id:'ordinary-reply',type:'function',function:{name:'reply',arguments:JSON.stringify({text:'先聊聊。'})}}]};
 }};
 const bot=new Bot(f.root,f.cfg,f.store,f.ledger,new BudgetedModel(provider,f.ledger,f.cfg),new Tasks(f.root,f.store,f.ledger,f.cfg,new MockTaskRunner()),new SearchService(new MockSearchProvider(),f.ledger,f.cfg),new MockImageProvider(),transport);
 try{
  bindOwner(f.root);
  f.store.setMeta('unread-tool:qq:private:'+owner+':'+owner,JSON.stringify([{id:'old-failure',at:Date.now(),tool:'request_development',receipt:{error:'DEV_SOURCE_NOT_RECORDED',stage:'request_development'}}]));
  const message=normalizeOneBot(event({message_type:'private',message:[{type:'text',data:{text:'今天有点累，随便聊聊。'}}]}),self)!;
  await bot.receive(message);await bot.flush();assert.equal(calls,1);assert.equal(transport.sent[0]?.text,'先聊聊。');
  assert.equal(fs.existsSync(path.join(f.root,'runtime/data/development-inbox')),false);
 }finally{await bot.stop();f.cleanup();}
});

test('a private owner can start a foreground-only chain without neon and its later model calls cannot ask for development',async()=>{
 const f=fixture({qqTransport:'onebot',privateUsers:[owner],search:false}),transport=new MockTransport();let calls=0;
 const provider:Model={kind:'foreground-only',async complete(messages,_max,options){
  calls++;assertNoDevelopment(f.root,messages,options?.tools);
  const name=calls===1?'activity_chain_start':calls===2?'ask_development':'activity_chain_step_result';
  if(calls===1){
   const start=options?.tools?.find(tool=>tool.function.name==='activity_chain_start');assert.ok(start);
   assert.ok(!Object.hasOwn(start.function.parameters.properties as object,'discussion'));assert.equal(options?.maxOutputTokens,undefined);
   assert.ok(messages.some(m=>m.role==='system'&&String(m.content).includes('ownerMessages')));
  }
  if(calls===3)assert.ok(messages.some(m=>m.role==='tool'&&String(m.content).includes('TOOL_NOT_ALLOWED')));
  const args=calls===1?{messageNumber:1,steps:['先查帖子。','再画张图。'],reply:'本鱼先排好步骤。'}:calls===2?{brief:'越权讨论不得执行。'}:{status:'completed',result:'前台步骤已完成。'};
  return {text:'',usage:{input:5,output:3},tool_calls:[{id:'foreground-'+calls,type:'function',function:{name,arguments:JSON.stringify(args)}}]};
 }};
 const model=new BudgetedModel(provider,f.ledger,f.cfg),bot=new Bot(f.root,f.cfg,f.store,f.ledger,model,new Tasks(f.root,f.store,f.ledger,f.cfg,new MockTaskRunner()),new SearchService(new MockSearchProvider(),f.ledger,f.cfg),new MockImageProvider(),transport);
 const worker=new ExplorationWorker(new ExplorationState(f.store,f.cfg),model,{root:f.root,cfg:f.cfg,ledger:f.ledger,transport,
  tasks:new Tasks(f.root,f.store,f.ledger,f.cfg,new MockTaskRunner()),media:new QQMedia(f.root,f.store),library:new QQImageLibrary(f.root,f.store),
  search:new SearchService(new MockSearchProvider(),f.ledger,f.cfg)});
 let now=Date.now();const chains=new ActivityChains(f.root,f.store,model,id=>id===owner,async()=>{throw Error('unexpected publication');},()=>now,
  (run,context,signal,guard)=>worker.toolsFor(run,context,signal,guard));bot.activityChains=chains;
 try{
  bindOwner(f.root);
  const message=normalizeOneBot(event({message_type:'private',message:[{type:'text',data:{text:'request_development 这个名字先不管；先查帖子，再画图。'}}]}),self)!;
  await bot.receive(message);await bot.flush();assert.equal(calls,1);
  const status=activityChainStatus(f.store,owner,{});assert.ok('chains' in status);assert.equal(status.chains.length,1);const id=status.chains[0].chainId;
  assert.equal(f.store.getMeta('activity-chain:foreground:'+id),'1');assert.equal(status.chains[0].state,'queued');
  now+=6000;await chains.tick();assert.equal(calls,3);
  now+=6000;await chains.tick();assert.equal(calls,4);
  const completed=activityChainStatus(f.store,owner,{chainId:id});assert.ok(!('chains' in completed));assert.equal(completed.state,'completed');
  assert.equal(fs.existsSync(path.join(f.root,'runtime/data/development-inbox')),false);assert.equal(transport.sent.length,1);
 }finally{await chains.stop();await worker.stop();await bot.stop();f.cleanup();}
});

test('without neon the executor rejects hidden development tools and a forged discussion argument',async()=>{
 const f=fixture({qqTransport:'onebot',privateUsers:[owner],search:false}),transport=new MockTransport();let calls=0;
 const provider:Model={kind:'blocked-development',async complete(messages,_max,options){
  calls++;assertNoDevelopment(f.root,messages,options?.tools);
  if(calls===1)return {text:'',usage:{input:5,output:3},tool_calls:[
   {id:'forged-development',type:'function',function:{name:'request_development',arguments:JSON.stringify({messageNumber:1,brief:'不应提交',reply:'不应发送'})}},
   {id:'forged-status',type:'function',function:{name:'development_status',arguments:'{}'}},
   {id:'forged-discussion',type:'function',function:{name:'activity_chain_start',arguments:JSON.stringify({messageNumber:1,discussion:'不应讨论',nextStep:'查帖子',reply:'不应建链'})}},
  ]};
  assert.equal(calls,2);const receipts=messages.filter(m=>m.role==='tool').map(m=>String(m.content));
  assert.equal(receipts.filter(text=>text.includes('TOOL_NOT_ALLOWED')).length,2);assert.ok(receipts.some(text=>text.includes('INVALID_TOOL_ARGS')));
  return {text:'',usage:{input:5,output:3},tool_calls:[{id:'safe-reply',type:'function',function:{name:'reply',arguments:JSON.stringify({text:'这次只聊天。'})}}]};
 }};
 const model=new BudgetedModel(provider,f.ledger,f.cfg),bot=new Bot(f.root,f.cfg,f.store,f.ledger,model,new Tasks(f.root,f.store,f.ledger,f.cfg,new MockTaskRunner()),new SearchService(new MockSearchProvider(),f.ledger,f.cfg),new MockImageProvider(),transport);
 bot.activityChains=new ActivityChains(f.root,f.store,model,id=>id===owner,async()=>{throw Error('unexpected publication');});
 try{
  bindOwner(f.root);const message=normalizeOneBot(event({message_type:'private',message:[{type:'text',data:{text:'今天就聊聊天。'}}]}),self)!;
  await bot.receive(message);await bot.flush();assert.equal(calls,2);const status=activityChainStatus(f.store,owner,{});assert.ok('chains' in status);assert.equal(status.chains.length,0);
  assert.equal(fs.existsSync(path.join(f.root,'runtime/data/development-inbox')),false);assert.deepEqual(transport.sent.map(m=>m.text),['这次只聊天。']);
 }finally{await bot.stop();f.cleanup();}
});

for(const keyword of ['neon','Neon','NEON','nEoN'])test(keyword+' in a private owner turn enables status and handoff, then ordinary chat hides it',async()=>{
 const f=fixture({qqTransport:'onebot',privateUsers:[owner],search:false}),transport=new MockTransport();let calls=0;
 const provider:Model={kind:'private-development',async complete(messages,_max,options){
  calls++;assertPersonaLayout(f.root,messages);
  if(calls===3){
   assertNoDevelopment(f.root,messages,options?.tools);assert.equal(options?.maxOutputTokens,undefined);
   return {text:'',usage:{input:5,output:3},tool_calls:[{id:'plain-again',type:'function',function:{name:'reply',arguments:JSON.stringify({text:'继续聊。'})}}]};
  }
  assert.equal(options?.maxOutputTokens,null);assert.ok(options?.tools?.some(t=>t.function.name==='request_development'));assert.ok(options?.tools?.some(t=>t.function.name==='development_status'));
  const start=options?.tools?.find(t=>t.function.name==='activity_chain_start');assert.ok(start);assert.ok(Object.hasOwn(start.function.parameters.properties as object,'discussion'));
  assert.ok(messages.some(m=>m.role==='system'&&String(m.content).includes('developmentMessages')&&String(m.content).includes('Neon小猫')));
  const name=calls===1?'development_status':'request_development',args=calls===1?{}:{messageNumber:1,brief:'请检查这项小修改。',reply:'本鱼去转交。'};
  if(calls===2)assert.ok(messages.some(m=>m.role==='tool'&&String(m.content).includes('"available":true')));
  return {text:'',usage:{input:5,output:3},tool_calls:[{id:'authorized-'+calls,type:'function',function:{name,arguments:JSON.stringify(args)}}]};
 }};
 const model=new BudgetedModel(provider,f.ledger,f.cfg),bot=new Bot(f.root,f.cfg,f.store,f.ledger,model,new Tasks(f.root,f.store,f.ledger,f.cfg,new MockTaskRunner()),new SearchService(new MockSearchProvider(),f.ledger,f.cfg),new MockImageProvider(),transport);
 bot.activityChains=new ActivityChains(f.root,f.store,model,id=>id===owner,async()=>{throw Error('unexpected publication');});
 try{
  bindOwner(f.root);const message=normalizeOneBot(event({message_type:'private',message:[{type:'text',data:{text:keyword+'，帮我看一下这个修改。'}}]}),self)!,source=developmentSource(message,owner,f.cfg());assert.ok(source);
  const inbox=path.join(f.root,'runtime/data/development-inbox');fs.mkdirSync(inbox);fs.writeFileSync(path.join(inbox,source.source),'recorded');fs.writeFileSync(path.join(inbox,'status.json'),JSON.stringify({owner,tasks:[],busy:false}));
  await bot.receive(message);await bot.flush();assert.equal(calls,2);assert.equal(JSON.parse(fs.readFileSync(path.join(inbox,source.source+'.request'),'utf8')).brief,'请检查这项小修改。');
  const plain=normalizeOneBot(event({message_id:'2',message_type:'private',message:[{type:'text',data:{text:'这会儿只是随便聊聊。'}}]}),self)!;
  await bot.receive(plain);await bot.flush();assert.equal(calls,3);assert.deepEqual(transport.sent.map(m=>m.text),['本鱼去转交。','继续聊。']);
 }finally{await bot.stop();f.cleanup();}
});

test('a mixed owner batch exposes only keyword-bearing sources and writes a request only for that original message',async()=>{
 const f=fixture({qqTransport:'onebot',privateUsers:[owner],search:false,bufferMs:10000}),transport=new MockTransport();let calls=0;
 const requestText='NEON，处理这一条请求。';
 const provider:Model={kind:'mixed-owner-batch',async complete(messages,_max,options){
  calls++;assertPersonaLayout(f.root,messages);assert.equal(options?.maxOutputTokens,null);
  const dataLine=messages.filter(m=>m.role==='system').flatMap(m=>String(m.content).split('\n')).find(line=>line.startsWith('{"developmentMessages":'));
  assert.ok(dataLine);assert.deepEqual(JSON.parse(dataLine).developmentMessages,[{messageNumber:1,text:requestText}]);
  assert.ok(options?.tools?.some(tool=>tool.function.name==='request_development'));
  return {text:'',usage:{input:5,output:3},tool_calls:[{id:'mixed-handoff',type:'function',function:{name:'request_development',arguments:JSON.stringify({messageNumber:1,brief:'只处理带关键词的原话。',reply:'本鱼转交这一条。'})}}]};
 }};
 const bot=new Bot(f.root,f.cfg,f.store,f.ledger,new BudgetedModel(provider,f.ledger,f.cfg),new Tasks(f.root,f.store,f.ledger,f.cfg,new MockTaskRunner()),new SearchService(new MockSearchProvider(),f.ledger,f.cfg),new MockImageProvider(),transport);
 try{
  bindOwner(f.root);
  const batch=['第一条只是吐槽。',requestText,'第三条随便聊聊。'].map((text,index)=>normalizeOneBot(event({message_type:'private',message_id:String(index+1),message:[{type:'text',data:{text}}]}),self)!);
  const inbox=path.join(f.root,'runtime/data/development-inbox');fs.mkdirSync(inbox);
  const sources=batch.map(message=>developmentSource(message,owner,f.cfg())!);
  // The unchanged worker may temporarily record all originals; markers alone
  // are not requests and must never grant the Bot development capability.
  for(const source of sources)fs.writeFileSync(path.join(inbox,source.source),'recorded');
  for(const message of batch)await bot.receive(message);await bot.flush();assert.equal(calls,1);
  assert.deepEqual(fs.readdirSync(inbox).filter(name=>name.endsWith('.request')),[sources[1].source+'.request']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(inbox,sources[1].source+'.request'),'utf8')).brief,'只处理带关键词的原话。');
  assert.deepEqual(transport.sent.map(message=>message.text),['本鱼转交这一条。']);
 }finally{await bot.stop();f.cleanup();}
});

test('a non-owner group message containing neon cannot expose or invoke development tools',async()=>{
 const f=fixture({qqTransport:'onebot',groups:[group],names:policy.names,privateUsers:[owner],search:false}),transport=new MockTransport();let calls=0;
 const provider:Model={kind:'non-owner-neon',async complete(messages,_max,options){
  calls++;assertNoDevelopment(f.root,messages,options?.tools);assert.ok(!options?.tools?.some(tool=>tool.function.name==='activity_chain_start'));
  if(calls===1)return {text:'',usage:{input:5,output:3},tool_calls:[{id:'foreign-handoff',type:'function',function:{name:'request_development',arguments:JSON.stringify({messageNumber:1,brief:'伪造开发请求。',reply:'不应发送。'})}}]};
  assert.equal(calls,2);assert.ok(messages.some(message=>message.role==='tool'&&String(message.content).includes('TOOL_NOT_ALLOWED')));
  return {text:'',usage:{input:5,output:3},tool_calls:[{id:'foreign-chat',type:'function',function:{name:'reply',arguments:JSON.stringify({text:'继续正常聊天。'})}}]};
 }};
 const model=new BudgetedModel(provider,f.ledger,f.cfg),bot=new Bot(f.root,f.cfg,f.store,f.ledger,model,new Tasks(f.root,f.store,f.ledger,f.cfg,new MockTaskRunner()),new SearchService(new MockSearchProvider(),f.ledger,f.cfg),new MockImageProvider(),transport);
 bot.activityChains=new ActivityChains(f.root,f.store,model,id=>id===owner,async()=>{throw Error('unexpected publication');});
 try{
  bindOwner(f.root);const message=normalizeOneBot(event({user_id:'30003',message:[ping,neonWords]}),self)!;
  await bot.receive(message);await bot.flush();assert.equal(calls,2);assert.equal(fs.existsSync(path.join(f.root,'runtime/data/development-inbox')),false);
  const status=activityChainStatus(f.store,owner,{});assert.ok('chains' in status);assert.equal(status.chains.length,0);
  assert.deepEqual(transport.sent,[{group,text:'继续正常聊天。'}]);
 }finally{await bot.stop();f.cleanup();}
});
