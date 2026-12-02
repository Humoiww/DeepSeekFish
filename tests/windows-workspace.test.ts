import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import fs from 'node:fs';
import {type Server} from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';
import {test} from 'node:test';
import {BilibiliVideoService} from '../src/bilibili/video-service.js';
import {BilibiliVideoStore,watchPack} from '../src/bilibili/video-store.js';
import {bilibiliVideoTools,isBilibiliVideoTool} from '../src/bilibili/video-tools.js';
import {prepareDefaults} from '../src/windows-workspace/video-protocol.js';
import {Bot} from '../src/agent/bot.js';
import {TurnContext} from '../src/agent/context.js';
import {BudgetedModel} from '../src/agent/model.js';
import {SharedTools} from '../src/agent/shared-tools.js';
import {actionState} from '../src/agent/tool-feedback.js';
import {MockTaskRunner} from '../src/codex/runner.js';
import {Tasks} from '../src/codex/tasks.js';
import {ExplorationState} from '../src/exploration/state.js';
import {ExplorationTools} from '../src/exploration/tools.js';
import {ExplorationWorker} from '../src/exploration/worker.js';
import {MockImageProvider} from '../src/image/provider.js';
import {MemoryJournal} from '../src/memory/journal.js';
import {MockTransport} from '../src/qq/adapter.js';
import {QQImageLibrary} from '../src/qq/image-library.js';
import {QQMedia} from '../src/qq/media.js';
import {MockSearchProvider,SearchService} from '../src/search/provider.js';
import type {Model,ModelResult,ModelTool} from '../src/types.js';
import {WindowsWorkspaceClient,type WorkspaceClient} from '../src/windows-workspace/client.js';
import {workspaceCompletionLimit,workspaceReadLimit} from '../src/windows-workspace/protocol.js';
import {WorkspaceQueue} from '../src/windows-workspace/queue.js';
import {workspaceBridge} from '../src/windows-workspace/server.js';
import {executeWorkspaceTool,workspaceDefinitions,workspaceTools} from '../src/windows-workspace/tools.js';
import {assertPersonaLayout,fixture,message} from './helpers.js';

const owner='12345',other='23456',token='workspace-fixture-only';
const tempBase=os.tmpdir();
const readTool='win_workspace_read';
const names=(tools:ModelTool[]|undefined)=>tools?.map(tool=>tool.function.name).filter(name=>name.startsWith('win_workspace_'))??[];
const expected=workspaceTools.map(tool=>tool.function.name);

function close(server:Server){
 return new Promise<void>(resolve=>{
  server.close(()=>resolve());
  server.closeAllConnections();
 });
}

async function bridgeFixture(waits?:{shortWaitMs:number;interactiveVideoWaitMs:number}){
 const dir=fs.mkdtempSync(path.join(tempBase,'fish-win-')),socket=path.join(dir,'bridge.sock');
 let at=1_800_000_000_000;
 const file=path.join(dir,'queue.sqlite');
 const queue=new WorkspaceQueue(file,()=>at);
 const {remote,local}=workspaceBridge(queue,{peer:'127.0.0.1',token,now:()=>at,...waits});
 try{
  await Promise.all([once(remote.listen(0,'127.0.0.1'),'listening'),once(local.listen(socket),'listening')]);
 }catch(error){
  await Promise.all([close(remote),close(local)]);
  queue.close();
  fs.rmSync(dir,{recursive:true,force:true});
  throw error;
 }
 const address=remote.address();
 assert.ok(address&&typeof address!=='string');
 const base='http://127.0.0.1:'+address.port;
 const req=(route:string,method:string,body?:string,auth=token)=>fetch(base+route,{
  method,headers:{authorization:'Bearer '+auth,...(body===undefined?{}:{'content-type':'application/json'})},body,
 });
 const claim=(capabilities?:string[])=>req('/v1/jobs/claim','POST',capabilities===undefined?undefined:JSON.stringify({capabilities}));
 const complete=(job:{jobId:string;leaseToken:string},result:unknown)=>req('/v1/jobs/'+job.jobId+'/completion','PUT',JSON.stringify({leaseToken:job.leaseToken,result}));
 return {queue,file,client:new WindowsWorkspaceClient(socket),req,claim,complete,advance:(delta:number)=>{at+=delta;},
  close:async()=>{await Promise.all([close(remote),close(local)]);queue.close();fs.rmSync(dir,{recursive:true,force:true});}};
}

test('Windows broker preserves the old echo envelope and only dispatches advertised functions',async()=>{
 const f=await bridgeFixture(),signal=new AbortController().signal;
 try{
  assert.equal((await f.req('/v1/health','GET',undefined,'wrong')).status,401);
  assert.equal((await (await f.req('/v1/health','GET')).json()).protocolVersion,1);
  const payload={args:{op:'info',path:'.'} as const};
  const pending=await f.client.submit(owner,'qq:first',payload,signal);
  assert.equal(pending.deliveryStatus,'queued');
  assert.equal(pending.workerOnline,false);
  assert.equal(pending.ok,false);
  assert.equal(pending.isError,false);
  assert.equal((await f.client.submit(owner,'qq:first',payload,signal)).jobId,pending.jobId);
  const echo=f.queue.submit(owner,'echo','demo.echo',{message:'肥鱼'});
  const legacy=await (await f.claim()).json();
  assert.equal(legacy.function,'demo.echo');
  assert.equal(legacy.jobId,echo);
  const echoed=await (await f.complete(legacy,{message:'肥鱼'})).json();
  assert.equal(echoed.status,'succeeded');
  assert.deepEqual(echoed.result,{message:'肥鱼'});
  assert.equal((await f.claim()).status,204);
  assert.equal((await f.claim(['some.other.function'])).status,204);
  const job=await (await f.claim(['workspace.fs'])).json();
  assert.equal(job.jobId,pending.jobId);
  assert.equal(job.function,'workspace.fs');
  assert.equal((await f.client.status(owner,job.jobId,signal)).workerOnline,true);
  await assert.rejects(f.client.status(other,job.jobId,signal),/WINDOWS_WORKSPACE_JOB_NOT_FOUND/);
  assert.equal((await f.complete(job,{ok:true,name:'InkFishWorkspace'})).status,200);

  const fast=f.client.submit(owner,'qq:online',{args:{op:'stat',path:'README.txt'}},signal);
  let next;
  for(let i=0;i<15;i++){
   const response=await f.claim(['workspace.fs']);
   if(response.status===200){next=await response.json();break;}
   await pause(10);
  }
  assert.ok(next);
  assert.equal((await f.complete(next,{ok:true,kind:'file'})).status,200);
  assert.deepEqual(await fast,{ok:true,isError:false,jobId:next.jobId,op:'stat',path:'README.txt',workerOnline:true,kind:'file'});
 }finally{await f.close();}
});

test('expired writes stay unknown across restart until the original lease supplies a real receipt',async()=>{
 const f=await bridgeFixture(),signal=new AbortController().signal;
 try{
  const changes=[
   {op:'write_text',path:'notes.txt',mode:'append',content:'本鱼来啦'},
   {op:'move',path:'notes.txt',destination:'other.txt'},
   {op:'delete',path:'other.txt'},
   {op:'mkdir',path:'drafts'},
  ];
  for(const args of changes){
   const id=f.queue.submit(owner,args.op,'workspace.fs',args);
   const job=await (await f.claim(['workspace.fs'])).json();
   assert.equal(job.jobId,id);
   const leased=await f.client.status(owner,id,signal);
   assert.equal(leased.deliveryStatus,'leased');
   assert.equal(actionState(leased),'running');
   f.advance(60_001);
   const unknown=await f.client.status(owner,id,signal);
   assert.equal(unknown.deliveryStatus,'unknown');
   assert.equal(unknown.isError,false);
   assert.equal(actionState(unknown),'unconfirmed');
   const reopened=new WorkspaceQueue(f.file);
   try{assert.equal(reopened.claim(['workspace.fs']),null);}finally{reopened.close();}
   assert.equal((await f.claim(['workspace.fs'])).status,204);
   const result=args.op==='mkdir'?{ok:false,error:{code:'already_exists',message:'目录存在'}}:{ok:true};
   const response=await f.complete(job,result);
   assert.equal(response.status,200);
   const ack=await response.json();
   assert.equal(ack.status,'succeeded');
   const receipt=await f.client.status(owner,id,signal);
   if(result.ok)assert.equal(receipt.ok,true);
   else{
    assert.deepEqual(receipt,{ok:false,isError:true,jobId:id,op:'mkdir',path:'drafts',workerOnline:true,error:'already_exists',message:'目录存在'});
    assert.equal(actionState(receipt),'failed');
   }
   assert.deepEqual(await (await f.complete(job,result)).json(),ack);
   assert.equal((await f.complete(job,{ok:!result.ok,error:{code:'contradiction',message:'now different'}})).status,409);
  }
 }finally{await f.close();}
});

test('expired reads can be reclaimed and reject a completion from the displaced lease',async()=>{
 const f=await bridgeFixture();
 try{
  const id=f.queue.submit(owner,'read','workspace.fs',{op:'read_text',path:'notes.txt'});
  const first=await (await f.claim(['workspace.fs'])).json();
  f.advance(60_001);
  const second=await (await f.claim(['workspace.fs'])).json();
  assert.equal(second.jobId,id);
  assert.notEqual(second.leaseToken,first.leaseToken);
  assert.equal((await f.complete(first,{ok:true,content:'first result'})).status,409);
  assert.equal((await f.complete(second,{ok:true,content:'real result'})).status,200);
 }finally{await f.close();}
});

test('2 MiB worker receipts are accepted and Unicode retrieval stays within a model page',async()=>{
 const f=await bridgeFixture(),signal=new AbortController().signal;
 try{
  const id=f.queue.submit(owner,'large','workspace.fs',{op:'read_text',path:'large.txt'},{offset:1,maxChars:7000});
  const job=await (await f.claim(['workspace.fs'])).json();
  const content='🐟墨'+String.fromCharCode(0).repeat(workspaceReadLimit-7);
  const envelope={leaseToken:job.leaseToken,result:{ok:true,data:{content},metadata:''}};
  envelope.result.metadata='x'.repeat(workspaceCompletionLimit-Buffer.byteLength(JSON.stringify(envelope)));
  const exact=JSON.stringify(envelope);
  const url='/v1/jobs/'+id+'/completion';
  assert.equal(Buffer.byteLength(exact),workspaceCompletionLimit);
  const oversized=await f.req(url,'PUT',exact+' ');
  assert.equal(oversized.status,413);
  await oversized.text();
  const response=await f.req(url,'PUT',exact);
  assert.equal(response.status,200);
  await response.arrayBuffer();
  const page=await f.client.status(owner,id,signal);
  assert.equal(page.ok,true);
  assert.equal(page.isError,false);
  assert.equal(page.content,'墨'+String.fromCharCode(0).repeat(6999));
  assert.equal(page.nextOffset,7001);
  assert.equal(page.totalCharacters,workspaceReadLimit-5);
  assert.equal(page.truncated,true);
  assert.ok(!Object.hasOwn(page,'data')&&!Object.hasOwn(page,'metadata'));
 }finally{await f.close();}
});

const reply=(id:string,name:string,args:object):ModelResult=>({
 text:'',usage:{input:15,output:5},tool_calls:[{id,type:'function',function:{name,arguments:JSON.stringify(args)}}],
});

test('workspace schemas stay fixed and execution is restricted to the owner and autonomous exploration',async()=>{
 const f=fixture({qqTransport:'onebot',privateUsers:[owner,other],search:false});
 const transport=new MockTransport(),search=new SearchService(new MockSearchProvider(),f.ledger,f.cfg);
 const tasks=new Tasks(f.root,f.store,f.ledger,f.cfg,new MockTaskRunner());
 const signal=new AbortController().signal;
 const requests:string[]=[];
 const client:WorkspaceClient={
  async submit(actor,_key,_args){
   assert.equal(actor,owner);
   requests.push(actor);
   return {ok:false,isError:false,deliveryStatus:'queued',pending:true,workerOnline:false};
  },
  async status(){throw new Error('unexpected status');},
 };
 const access={owner:()=>owner,client};
 const video=new BilibiliVideoService(new BilibiliVideoStore(f.store));
 const advertised=bilibiliVideoTools.map(tool=>tool.function.name);
 const videoNames=(tools?:ModelTool[])=>tools?.map(tool=>tool.function.name).filter(isBilibiliVideoTool)??[];
 let calls=0,offered:ModelTool[]|undefined;
 const provider:Model={kind:'fixture',async complete(messages,_max,options){
  assertPersonaLayout(f.root,messages);
  const round=++calls;
  if(round===1){
   assert.deepEqual(names(options?.tools),expected);
   assert.deepEqual(videoNames(options?.tools),advertised);
   offered=structuredClone(options?.tools);
   return reply('workspace',readTool,{path:'README.txt'});
  }
  if(round===2){
   assert.deepEqual(options?.tools,offered);
   return reply('final','reply',{text:'原任务已排队。'});
  }
  assert.deepEqual(names(options?.tools),[]);
  assert.deepEqual(videoNames(options?.tools),[]);
  return reply('outside','reply',{text:'普通对话。'});
 }};
 const bot=new Bot(f.root,f.cfg,f.store,f.ledger,new BudgetedModel(provider,f.ledger,f.cfg),tasks,search,new MockImageProvider(),transport);
 bot.windowsWorkspace=access;
 bot.bilibiliVideos=video;
 const state=new ExplorationState(f.store,f.cfg);state.save({owner});
 const media=new QQMedia(f.root,f.store),library=new QQImageLibrary(f.root,f.store);
 const services={root:f.root,state,cfg:f.cfg,ledger:f.ledger,search,transport,tasks,media,library,windowsWorkspace:access,bilibiliVideos:video,readRun:()=>({})};
 const run=state.manual().run;
 const chain=new ExplorationTools(services,{...run,trigger:'activity_chain'},new TurnContext(),signal,()=>{});
 const shared=(channel:'qq'|'activity_chain')=>new SharedTools({
  root:f.root,store:f.store,cfg:f.cfg,memory:new MemoryJournal(f.root,f.store),context:new TurnContext(),signal,
  workspace:{...access,channel},video:{service:video,workspace:{...access,channel}},search,searchEnabled:()=>false,searchActor:owner,library,identity:{speaker:owner},
  guard:()=>{},memoryOrigin:'test',view:()=>({images:[]}),listImages:()=>({}),listFiles:()=>({}),
 });
 const tool=workspaceTools.find(t=>t.function.name===readTool)!;
 let explorationCalls=0,explorationTools:ModelTool[]|undefined;
 const worker=new ExplorationWorker(state,{async complete(_group,_owner,messages,options){
  assertPersonaLayout(f.root,messages);
  assert.deepEqual(names(options?.tools),expected);
  assert.deepEqual(videoNames(options?.tools),advertised);
  if(++explorationCalls===1){
   explorationTools=structuredClone(options?.tools);
   return reply('explore-workspace','win_workspace_list',{op:'info'});
  }
  assert.deepEqual(options?.tools,explorationTools);
  return reply('rest','finish_exploration',{});
 }},services);
 try{
  await bot.receive(message('打开工作区资料',{group:'private:'+owner,user:owner}));
  await bot.flush();
  assert.equal(calls,2);
  assert.deepEqual(requests,[owner]);
  await bot.receive(message('群聊',{group:'g',user:owner}));
  await bot.flush();
  await bot.receive(message('其他私聊',{group:'private:'+other,user:other}));
  await bot.flush();
  assert.equal(calls,4);
  assert.deepEqual(requests,[owner]);

  // A forged invocation must still fail even when handed a valid definition.
  await assert.rejects(shared('qq').execute(tool,{path:'README.txt'},message('',{user:owner}),'c',()=> 'no'),/WINDOWS_WORKSPACE_NOT_ALLOWED/);
  await assert.rejects(shared('qq').execute(tool,{path:'README.txt'},message('',{user:other,group:'private:'+other}),'c',()=> 'no'),/WINDOWS_WORKSPACE_NOT_ALLOWED/);
  await assert.rejects(shared('activity_chain').execute(tool,{path:'README.txt'},message('',{user:owner,group:'private:'+owner}),'c',()=> 'no'),/WINDOWS_WORKSPACE_NOT_ALLOWED/);
  assert.deepEqual(names(chain.available()),[]);
  assert.deepEqual(videoNames(chain.available()),[]);
  const follow=bilibiliVideoTools.find(tool=>tool.function.name==='bilibili_follow')!;
  await assert.rejects(shared('activity_chain').execute(follow,{action:'list'},message('',{user:owner,group:'private:'+owner}),'c',()=> 'no'),/TOOL_NOT_ALLOWED/);
  video.data.save({enabled:false});
  const disabled=await shared('qq').execute(follow,{action:'list'},message('',{user:owner,group:'private:'+owner}),'c',()=> 'no');
  assert.equal(disabled?.result.error,'BILIBILI_VIDEO_DISABLED');
  await assert.rejects(chain.execute(readTool,{path:'README.txt'},'c'),/TOOL_NOT_ALLOWED/);
  assert.deepEqual(workspaceDefinitions.map(x=>x.annotations.readOnlyHint),[true,true,false,false,true]);
  await worker.tick();await worker.idle();
  assert.equal(state.get(run.id).state,'completed');
  assert.equal(explorationCalls,2);
  assert.deepEqual(requests,[owner,owner]);
 }finally{await worker.stop();await bot.stop();f.cleanup();}
});

test('QQ model context and activity trace carry Bilibili progress only in the bound owner’s enabled private chat',async()=>{
 const f=fixture({qqTransport:'onebot',privateUsers:[owner,other],search:false});
 const data=new BilibiliVideoStore(f.store),bvid='BV1xx411c7mD',title='正在看的测试视频',id=randomUUID();
 const ownerFile=path.join(f.root,'config/development-owner');
 fs.mkdirSync(path.dirname(ownerFile),{recursive:true});
 fs.writeFileSync(ownerFile,owner+'\n');
 data.addJob(id,owner,'video.prepare',{bvid,page:1},'fish');
 data.savePack(watchPack({video:{bvid,title},lines:[{startMs:0,endMs:1000,text:'一'},{startMs:1000,endMs:2000,text:'二'}]},bvid,1),
  'a'.repeat(64),data.job(owner,id)!);
 data.watchNext(owner,bvid,1,'line');
 // A separate exploration toggle must not hide progress from QQ.
 data.save({explorationEnabled:false});
 const prompts=new Map<string,{bilibili?:unknown;hasHint:boolean}>(),transport=new MockTransport();
 const provider:Model={kind:'fixture',async complete(messages){
  const context=JSON.parse(String(messages[1].content));
  prompts.set(context.currentTurn.messageId,{bilibili:context.bilibili,
   hasHint:messages.some(m=>m.role==='system'&&String(m.content).includes('video_prepare_status({})'))});
  return reply('finish','reply',{text:'好。'});
 }};
 const tasks=new Tasks(f.root,f.store,f.ledger,f.cfg,new MockTaskRunner());
 const search=new SearchService(new MockSearchProvider(),f.ledger,f.cfg);
 const bot=new Bot(f.root,f.cfg,f.store,f.ledger,new BudgetedModel(provider,f.ledger,f.cfg),tasks,search,new MockImageProvider(),transport);
 const unexpected=async()=>{throw new Error('Status overview must not talk to Windows');};
 bot.windowsWorkspace={owner:()=>owner,client:{submit:unexpected,status:unexpected}};
 bot.bilibiliVideos=new BilibiliVideoService(data);
 const ask=async(id:string,group='private:'+owner,user=owner)=>{
  await bot.receive(message('你正在看什么？',{id,group,user}));await bot.flush();
 };
 try{
  await ask('owner');
  await ask('group','g');
  await ask('other','private:'+other,other);
  fs.writeFileSync(ownerFile,other+'\n');
  await ask('different-owner');
  fs.unlinkSync(ownerFile);
  await ask('unbound');
  fs.writeFileSync(ownerFile,owner+'\n');
  data.save({enabled:false});
  await ask('disabled');
  const expectedOverview={watching:[{bvid,page:1,title,status:'watching',progressPercent:50}],preparing:[],failedPreparations:[],finished:[]};
  assert.deepEqual(prompts.get('owner'),{bilibili:expectedOverview,hasHint:true});
  for(const id of ['group','other','different-owner','unbound','disabled']){
   assert.deepEqual(prompts.get(id),{bilibili:undefined,hasHint:false});
  }
  const logDir=path.join(f.root,'runtime/logs/qq');
  const logs=Object.fromEntries(fs.readdirSync(logDir).map(file=>{
   const log=JSON.parse(fs.readFileSync(path.join(logDir,file),'utf8'));
   return [log.messageId,log.inputContext.context];
  }));
  assert.deepEqual(logs.owner.bilibili,expectedOverview);
  assert.equal(Object.hasOwn(logs.other,'bilibili'),false);
 }finally{await bot.stop();f.cleanup();}
});

test('workspace tool validation rejects escaping and invalid arguments before issuing an RPC',async()=>{
 const signal=new AbortController().signal;
 const client:WorkspaceClient={async submit(){throw new Error('unreachable');},async status(){throw new Error('unreachable');}};
 for(const [name,args,code] of [
  [readTool,{path:'images/../../outside.txt'},'WINDOWS_WORKSPACE_INVALID_PATH'],
  [readTool,{path:'C:/other.txt'},'WINDOWS_WORKSPACE_INVALID_PATH'],
  [readTool,{path:'AUX.txt'},'WINDOWS_WORKSPACE_INVALID_PATH'],
  [readTool,{path:'README.txt',maxChars:7001},'WINDOWS_WORKSPACE_INVALID_ARGS'],
  ['win_workspace_manage',{op:'delete',path:'.'},'WINDOWS_WORKSPACE_INVALID_PATH'],
  ['win_workspace_manage',{op:'mkdir',path:'foo',destination:'bar'},'WINDOWS_WORKSPACE_INVALID_ARGS'],
  ['win_workspace_write',{path:'foo',content:'text'},'WINDOWS_WORKSPACE_INVALID_ARGS'],
 ] as const){
  const result=await executeWorkspaceTool(client,owner,name,args,'req',signal);
  assert.equal(result.error,code);
  assert.equal(result.isError,true);
 }
});

test('Windows 视频任务的租约心跳、严格认证和重新领取',async()=>{
 const f=await bridgeFixture(),signal=new AbortController().signal,bvid='BV1xx411c7mD';
 try{
  const queued=await f.client.videoSubmit(owner,'prepare-1','video.prepare',{bvid,options:prepareDefaults},signal);
  const duplicate=await f.client.videoSubmit(owner,'prepare-2','video.prepare',{bvid,options:prepareDefaults,forceReprocess:true},signal);
  assert.equal(duplicate.jobId,queued.jobId);
  assert.equal((await f.claim(['video.pack_chunk'])).status,204);
  const job=await (await f.claim(['video.prepare','video.pack_chunk'])).json();
  assert.equal(job.jobId,queued.jobId);
  const route='/v1/jobs/'+job.jobId+'/heartbeat';
  const pulse=(leaseToken:string,progress?:unknown,auth?:string)=>f.req(route,'POST',JSON.stringify({leaseToken,progress}),auth);
  f.advance(59000);
  assert.equal((await pulse(job.leaseToken,{},'wrong')).status,401);
  assert.equal((await pulse(job.leaseToken,{extra:'a'.repeat(4096)})).status,400);
  const progress={stage:'vision',done:6,total:12};
  assert.equal((await pulse(job.leaseToken,progress)).status,200);
  f.advance(2000);
  const bridge=await f.client.bridgeStatus(signal);
  assert.equal(bridge.workerOnline,true);
  assert.deepEqual(bridge.capabilities,['video.prepare','video.pack_chunk']);
  assert.deepEqual(bridge.progress,{jobId:job.jobId,function:'video.prepare',progress});
  assert.deepEqual((await f.client.videoStatus(owner,job.jobId,signal)).progress,progress);
  f.advance(60001);
  assert.equal((await f.claim(['video.prepare'])).status,204);
  assert.equal((await f.client.videoStatus(owner,job.jobId,signal)).status,'unknown');
  assert.equal((await f.complete(job,{ok:true,packSha256:'a'.repeat(64)})).status,200);
  assert.equal((await pulse(job.leaseToken)).status,409);

  const chunk=await f.client.videoSubmit(owner,'chunk','video.pack_chunk',{bvid,byteOffset:0},signal);
  const first=await (await f.claim(['video.pack_chunk'])).json();
  assert.equal(first.jobId,chunk.jobId);
  f.advance(60001);
  const renewed=await (await f.claim(['video.pack_chunk'])).json();
  assert.equal(renewed.jobId,first.jobId);
  assert.notEqual(renewed.leaseToken,first.leaseToken);
  const stale=await f.req('/v1/jobs/'+first.jobId+'/heartbeat','POST',JSON.stringify({leaseToken:first.leaseToken}));
  assert.equal(stale.status,409);
  assert.equal((await f.complete(first,{ok:true})).status,409);
  const dataBase64=Buffer.alloc(65536,2).toString('base64');
  assert.equal((await f.complete(renewed,{ok:true,dataBase64,byteOffset:0,totalBytes:65536})).status,200);
  const result=(await f.client.videoStatus(owner,chunk.jobId as string,signal)).result as {dataBase64:string};
  assert.equal(result.dataBase64,dataBase64);
 }finally{await f.close();}
});

test('视频发现和精看同轮等到迟到回执，超过交互期限则返回原任务',async()=>{
 const shortWaitMs=60,interactiveVideoWaitMs=250;
 const f=await bridgeFixture({shortWaitMs,interactiveVideoWaitMs}),signal=new AbortController().signal,bvid='BV1xx411c7mD';
 const cases=[
  {name:'bilibili.discover',args:{mode:'popular'}},
  {name:'video.inspect_frame',args:{bvid,frameId:'f1'}},
 ] as const;
 try{
  for(const {name,args} of cases){
   assert.equal((await f.claim([name])).status,204);
   const submitted=f.client.videoSubmit(owner,'delayed:'+name,name,args,signal);
   const [receipt,jobId]=await Promise.all([submitted,(async():Promise<string>=>{
    let claimed:{jobId:string;leaseToken:string}|undefined;
    for(let i=0;i<30;i++){
     const response=await f.claim([name]);
     if(response.status===200){claimed=await response.json();break;}
     await pause(10);
    }
    assert.ok(claimed);
    await pause(shortWaitMs+30);
    assert.equal((await f.complete(claimed,{ok:true})).status,200);
    return claimed.jobId;
   })()]);
   assert.equal(receipt.jobId,jobId);
   assert.equal(receipt.status,'succeeded');
   assert.deepEqual(receipt.result,{ok:true});
  }
  assert.equal((await f.claim(['bilibili.discover'])).status,204);
  const started=performance.now();
  const receipt=await f.client.videoSubmit(owner,'unfinished','bilibili.discover',{mode:'popular'},signal);
  assert.ok(performance.now()-started>=interactiveVideoWaitMs-10);
  assert.equal(receipt.status,'queued');
  assert.equal((await f.client.videoStatus(owner,receipt.jobId as string,signal)).status,'queued');
 }finally{await f.close();}
});
