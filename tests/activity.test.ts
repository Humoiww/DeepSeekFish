import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {once} from 'node:events';
import {runInNewContext} from 'node:vm';
import {fixture} from './helpers.js';
import {createWebApp} from '../src/web/app.js';
import {webServer} from '../src/web/server.js';
import {activitySafe} from '../src/web/activity.js';
import {MockImageProvider} from '../src/image/provider.js';
const imageId='11111111-1111-4111-8111-111111111111',at=Date.parse('2026-11-03T08:00:00+08:00');
const call=(id:string,name:string,args:any)=>({id,type:'function',function:{name,arguments:JSON.stringify(args)}});
function log(root:string,folder:string,name:string,value:unknown){const dir=path.join(root,'runtime/logs',folder);fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,name+'.json'),JSON.stringify(value));}
test('activity shows the next real reasoning and original words under the viewed clips',()=>{
 const asset=fs.readFileSync(new URL('../../src/web/public/activity.js',import.meta.url),'utf8');
 type Element={tag:string;className:string;text:string;children:Element[]};
 const node=(tag:string,className='',text='')=>{
  const children:Element[]=[];
  return {tag,className,text,children,append:(...items:Element[])=>children.push(...items)};
 };
 const render=runInNewContext(asset.replace('  function stats(t){','  globalThis.render=activityTimeline;return;\n  function stats(t){')+'\nrender',
  {document:{addEventListener(){}},node}) as (record:unknown)=>Element;
 const watch=(callId:string,startSec:number)=>({type:'tool',name:'video_watch_next',callId,result:{
  ok:true,bvid:'BV18m1KzeEbi',page:1,startSec,endSec:startSec+8,watchedLines:8,totalLines:60,
 }});
 const reason='听到门外有动静。\n<img src=x onerror=alert(1)>';
 const text='刚才那幕好安静。';
 const timeline=render({kind:'exploration',reply:text,events:[
  {type:'model',round:0,result:{}},
  watch('one',10),{type:'tool',name:'browse_page',result:{}},watch('two',20),
  {type:'model',state:'failed',result:{phase:'video_reaction',error:'VIDEO_REACTION_MISSING'}},
  {type:'video-reactions',result:[{watchCallId:'one',text:'历史感想'},{watchCallId:'two',error:'VIDEO_REACTION_MISSING'}]},
  {type:'model',round:1,usage:{output:184},result:{text:'',reasoning:reason,toolCalls:['video_watch_next']}},
  watch('three',40),
  {type:'model',round:2,result:{reasoning:'想知道下一幕会发生什么。',text,toolCalls:['read_curiosity']}},
  {type:'tool',name:'read_curiosity',result:{}},
  {type:'tool',name:'video_watch_next',callId:'at-end',result:{ok:true,bvid:'BV18m1KzeEbi',page:1,finished:true}},
  {type:'model',round:3,result:{reasoning:'非观影轮思考',text:''}},
 ]});
 const descendants=(element:Element):Element[]=>[element,...element.children.flatMap(descendants)];
 const all=descendants(timeline),cards=all.filter(element=>element.tag==='li'&&
  element.children[0]?.children[0]?.text.startsWith('观看片段'));
 assert.equal(cards.length,3);
 for(const card of cards.slice(0,2)){
  const entries=descendants(card);
  assert.ok(entries.some(element=>element.className==='activity-flow-thought'&&element.text===reason));
  assert.ok(entries.some(element=>element.text.includes('输出 184 token · 接着调用 video_watch_next')));
  assert.ok(entries.some(element=>element.text.includes('对应 2 个观影片段')));
 }
 assert.ok(descendants(cards[0]).some(element=>element.text==='历史感想'));
 const recent=descendants(cards[2]);
 assert.ok(recent.some(element=>element.text.startsWith('看完后的思考')));
 assert.ok(recent.some(element=>element.text.startsWith('看完后的原话')));
 assert.ok(recent.some(element=>element.text===text));
 assert.equal(all.filter(element=>element.text===text).length,1);
 assert.equal(all.filter(element=>element.text===reason).length,2);
 assert.ok(!all.some(element=>element.tag==='img'||element.text.includes('VIDEO_REACTION_MISSING')||element.text==='非观影轮思考'));
});
function sample(){return {request:'下载参考图再画一张',conversation:'private:20002',startedAt:at,finishedAt:at+3000,state:'completed',trace:[
 {round:0,usage:{input:100,output:20,cachedInput:60,uncachedInput:40},toolCalls:[call('s','search_web',{query:'参考图'}),call('d','download_image',{url:'https://example.com/image.png?token=secret-download'})]},
 {tool:'search_web',result:{results:[]}}, {tool:'download_image',result:{images:[{error:'WEB_BODY_TOO_LARGE'},{saved:true}]}},
 {round:1,usage:{input:80,output:10,cachedInput:80,uncachedInput:0},toolCalls:[call('g','generate_image',{subject:'测试'})]},
 {tool:'generate_image',phase:'submitted'},{tool:'generate_image',phase:'generated',imageId}, {tool:'generate_image',result:{created:true,imageId}},
 {round:2,usage:{input:10,output:5},toolCalls:[call('send','send_image',{imageId:'generated-'+imageId}),call('r','reply',{text:'画好了。'})]},
 {tool:'send_image',result:{delivered:true}},{tool:'reply',result:{sent:true}}
 ]};}

test('idle curiosity traces appear as private memory activity with their real group name',async()=>{
 const f=fixture(),app=createWebApp(f.root,true);
 try{
  log(f.root,'daily-news','curiosity-idle',{kind:'curiosity-summary',conversation:'88776655',groupName:'鲸鱼研究会',startedAt:at,finishedAt:at+1000,state:'completed',trace:[
   {kind:'model',round:0,usage:{input:100,output:20},toolCalls:[call('skip','skip_curiosity_summary',{})]},
   {tool:'skip_curiosity_summary',callId:'skip',args:{},result:{ok:true,skipped:true}},
  ]});
  const list=await app.activity(new URLSearchParams({kind:'memory'}));assert.equal(list.items.length,1);assert.match(list.items[0].title,/鲸鱼研究会/);
  const detail=await app.activityDetail('memory:curiosity-idle');assert.equal(detail.state,'completed');assert.equal(detail.usage.total,120);assert.equal(detail.events.find(event=>event.name==='skip_curiosity_summary')?.state,'completed');
 }finally{await app.close();f.cleanup();}
});

test('activity preserves native call/result pairs, counts real usage once, and keeps old unknown usage distinct',async()=>{
 const f=fixture(),app=createWebApp(f.root,true);
 try{
  log(f.root,'qq','sample',sample());log(f.root,'qq','old-failure',{request:'旧请求',conversation:'private:30003',at:at-86400000,trace:[{error:'DEEPSEEK_HTTP_400'}]});
  log(f.root,'daily-news','research-today',{at,trace:[{round:0,usage:{input:50,output:10},tool_calls:[call('news','draft_news',{text:'今日新闻'})]},{draft:{text:'今日新闻',sources:[]}}]});
  const all=await app.activity(new URLSearchParams());assert.equal(all.totals.records,3);assert.equal(all.totals.tokens,285);assert.equal(all.totals.modelCalls,4);assert.equal(all.totals.unknownUsage,1);
  const filtered=await app.activity(new URLSearchParams({kind:'qq',from:'2026-11-03',to:'2026-11-03',conversation:'private:20002',q:'WEB_BODY_TOO_LARGE',state:'completed'}));assert.equal(filtered.items.length,1);
  const detail=await app.activityDetail('qq:sample');assert.equal(detail.usage.total,225);assert.equal(detail.durationMs,3000);assert.equal(detail.state,'completed');assert.equal(detail.reply,'画好了。');assert.equal(detail.counts.tools,5);assert.equal(detail.counts.search,1);assert.equal(detail.counts.downloads,1);assert.equal(detail.counts.images,1);assert.equal(detail.counts.sends,1);
  const image=detail.events.find(e=>e.name==='generate_image')!;assert.equal(image.phases?.length,2);assert.equal(image.callId,'g');assert.equal(image.state,'completed');assert.deepEqual(detail.related,['image:'+imageId]);
  assert.equal(detail.usage.cachedInput,140);assert.equal(detail.usage.uncachedInput,40);assert.equal(detail.usage.cacheUnknownInput,10);assert.equal(detail.usage.cacheKnownCalls,2);
  assert.equal(all.totals.cachedInput,140);assert.equal(all.totals.cacheUnknownInput,60);
  const search=detail.events.find(e=>e.name==='search_web')!,download=detail.events.find(e=>e.name==='download_image')!;
  assert.deepEqual(search.decision,download.decision);assert.deepEqual(search.decision?.actions,['search_web','download_image']);assert.equal(search.decision?.call,1);assert.equal(search.decision?.usage?.cachedInput,60);assert.equal(image.decision?.call,2);
  assert.ok(!JSON.stringify(detail).includes('secret-download'));assert.equal((await app.activityDetail('qq:old-failure')).usage.known,false);
  const news=await app.activityDetail('news:research-today');assert.equal(news.events.find(e=>e.name==='draft_news')!.state,'completed');
  await assert.rejects(app.activity(new URLSearchParams({from:'2026-02-31'})),/QUERY_INVALID/);await assert.rejects(app.activityDetail('qq:../../config/local.json'),/NOT_FOUND/);
  const s=app.createSession();await app.chat(s.id,'你好','chat',new AbortController().signal,()=>{});
  const web=await app.activity(new URLSearchParams({kind:'web'}));assert.equal(web.items.length,1);assert.equal(web.items[0].usage.known,true);assert.equal(web.items[0].usage.total,200);assert.equal(web.items[0].usage.calls,1);
 }finally{await app.close();f.cleanup();}
});

test('activity associates repairs by model call rather than round and leaves missing usage unknown',async()=>{
 const f=fixture(),app=createWebApp(f.root,true);try{
  log(f.root,'qq','repair',{request:'重试',trace:[
   {round:0,error:'DEEPSEEK_INVALID_TOOL_CALL',usage:{input:100,output:10,cachedInput:90,uncachedInput:10}},
   {round:0,repair:true,usage:{input:110,output:20,cachedInput:100,uncachedInput:10},toolCalls:[call('s','search_web',{}),call('b','browse_page',{})]},
   {tool:'search_web',result:{ok:true}},{tool:'browse_page',result:{ok:true}},
   {round:1,toolCalls:[call('r','reply',{text:'好了'})]},{tool:'reply',result:{sent:true}}
  ]});
  const d=await app.activityDetail('qq:repair');assert.equal(d.usage.total,240);assert.equal(d.usage.cachedInput,190);assert.equal(d.usage.calls,3);assert.equal(d.usage.unreportedCalls,1);
  assert.equal(d.events.find(e=>e.name==='search_web')?.decision?.call,2);assert.equal(d.events.find(e=>e.name==='search_web')?.decision?.usage?.input,110);
  assert.equal(d.events.find(e=>e.name==='reply')?.decision?.call,3);assert.equal(d.events.find(e=>e.name==='reply')?.decision?.usage,undefined);
 }finally{await app.close();f.cleanup();}
});

test('activity paginates all retained records, rejects symlinks, and reads only known image outputs',async()=>{
 const f=fixture(),app=createWebApp(f.root,true);
 try{
  for(let i=0;i<25;i++)log(f.root,'qq','turn-'+i,{request:'问 '+i,at:at+i,trace:[]});
  fs.writeFileSync(f.root+'/runtime/data/private-file','{"request":"private-do-not-read"}');fs.symlinkSync(f.root+'/runtime/data/private-file',f.root+'/runtime/logs/qq/link.json');
  log(f.root,'codex',imageId,{id:imageId,startedAt:at,finishedAt:at+1000,outcome:'returned',request:{prompt:'两张参考'},delivery:{ok:true},images:[]});
  const dir=f.root+'/runtime/outputs/'+imageId;fs.mkdirSync(dir);await new MockImageProvider().generate('',dir);fs.renameSync(dir+'/mock.png',dir+'/image.png');
  const first=await app.activity(new URLSearchParams({kind:'qq'}));assert.equal(first.totals.records,25);assert.equal(first.items.length,20);assert.equal(first.nextOffset,20);
  const second=await app.activity(new URLSearchParams({kind:'qq',offset:'20'}));assert.equal(second.items.length,5);assert.equal(second.nextOffset,null);
  assert.equal(new Set([...first.items,...second.items].map(i=>i.id)).size,25);await assert.rejects(app.activityDetail('qq:link'),/NOT_FOUND/);
  assert.equal((await app.activityImage('image:'+imageId)).subarray(1,4).toString(),'PNG');await assert.rejects(app.activityImage('qq:turn-0'),/NOT_FOUND/);
 }finally{await app.close();f.cleanup();}
});

test('activity endpoints use existing owner authentication and never reveal credential fields',async()=>{
 const f=fixture(),app=createWebApp(f.root,true),port=23000+Math.floor(Math.random()*20000),{server}=webServer(app,port);
 try{
  log(f.root,'qq','sample',sample());server.listen(port,'127.0.0.1');await once(server,'listening');const url='http://127.0.0.1:'+port;
  assert.equal((await fetch(url+'/api/activity')).status,401);assert.equal((await fetch(url+'/api/activity/detail?id=qq:sample')).status,401);
  const headers={authorization:'Bearer '+app.token};const result=await fetch(url+'/api/activity',{headers});assert.equal(result.status,200);assert.equal((await result.json() as any).items[0].id,'qq:sample');
  const detail=await fetch(url+'/api/activity/detail?id=qq:sample',{headers});assert.equal(detail.status,200);assert.ok(!(await detail.text()).includes('secret-download'));
  const safe=JSON.stringify(activitySafe({apiKey:'secret-key',nested:{cookie:'secret-cookie'},text:'{"password":"secret-password"}',url:'https://example.com/?rkey=secret-rkey',content:'data:image/png;base64,AAAA'}));
  for(const secret of ['secret-key','secret-cookie','secret-password','secret-rkey','base64,AAAA'])assert.ok(!safe.includes(secret));
 }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await app.close();f.cleanup();}
});

test('legacy internal failures say diagnostics were not recorded and repeated tools match by native ID',async()=>{
 const f=fixture(),app=createWebApp(f.root,true);try{
  log(f.root,'qq','legacy-error',{state:'failed',trace:[{round:0,toolCalls:[],error:'INTERNAL_ERROR',usageUnreported:true,reservation:{state:'unknown',retainedTokens:14514}}]});
  const old=await app.activityDetail('qq:legacy-error');assert.equal(old.usage.unconfirmedTokens,14514);assert.equal(old.events.find(e=>e.type==='model')?.diagnostic.missing,true);
  log(f.root,'qq','two-browse',{trace:[{round:0,usage:{input:12,output:3},toolCalls:[call('a','browse_page',{url:'https://a.example'}),call('b','browse_page',{url:'https://b.example'})]},
   {tool:'browse_page',callId:'b',result:{error:'INTERNAL_ERROR'},diagnostic:{name:'TypeError',message:'second failed'}}, {tool:'browse_page',callId:'a',result:{text:'first page'}}]});
  // A fresh reader avoids the intentional directory scan throttle.
  const {ActivityHistory}=await import('../src/web/activity.js');const two=await new ActivityHistory(f.root,f.store,f.store).detail('qq:two-browse');
  assert.equal(two.events.find(e=>e.callId==='a')?.state,'completed');assert.equal(two.events.find(e=>e.callId==='b')?.diagnostic.message,'second failed');assert.equal(two.counts.browse,2);assert.equal(two.usage.total,15);
 }finally{await app.close();f.cleanup();}
});

test('Neon endpoints read actual record snapshots and interrupt code and candidate through the worker mailbox',async()=>{
 const {randomUUID}=await import('node:crypto');
 const {Jobs}=await import('../src/development/jobs.js');
 const {bridgeViewDir,developmentInbox,consumeDevelopmentInterrupt,cancelWebDevelopment,webCancelReason,processConversationReset}=await import('../src/development/bridge-view.js');
 const {writePrivateAtomic}=await import('../src/paths.js');
 const f=fixture(),owner='20002',app=createWebApp(f.root,true),jobs=new Jobs(f.root);
 const port=23000+Math.floor(Math.random()*20000),{server}=webServer(app,port);
 const origin='http://127.0.0.1:'+port,headers={authorization:'Bearer '+app.token,'content-type':'application/json'};
 const read=(route:string)=>fetch(origin+'/api/'+route,{headers});
 const post=(route:string,body:object)=>fetch(origin+'/api/'+route,{method:'POST',headers,body:JSON.stringify(body)});
 try{
  fs.mkdirSync(path.join(f.root,'config'),{recursive:true});
  fs.writeFileSync(path.join(f.root,'config/development-owner'),owner);
  for(const dir of [bridgeViewDir,developmentInbox])fs.mkdirSync(path.join(f.root,dir),{recursive:true});
  const record={id:randomUUID(),kind:'codex',updatedAt:Date.now(),bytes:100};
  writePrivateAtomic(f.root,bridgeViewDir+'/index.json',JSON.stringify([record]));
  writePrivateAtomic(f.root,bridgeViewDir+'/codex-'+record.id+'.json',JSON.stringify({ok:true,record,steps:[{role:'tool',title:'执行命令',text:'npm run build'}]}));
  server.listen(port,'127.0.0.1');
  await once(server,'listening');
  assert.equal((await fetch(origin+'/api/neon')).status,401);
  assert.equal((await post('neon/interrupt',{taskId:'../status'})).status,400);
  assert.deepEqual((await (await read('neon')).json() as any).records,[record]);
  assert.equal((await (await read('neon/record?kind=codex&id='+record.id)).json() as any).steps[0].text,'npm run build');
  assert.equal((await read('neon/record?kind=codex&id=..%2Fstatus')).status,400);
  assert.equal((await read('neon/record?kind=unknown&id='+record.id)).status,400);
  for(const [phase,route] of [['code','neon/interrupt'],['candidate','activity/interrupt'],['code','activity/interrupt']] as const){
   const id=randomUUID(),created=Date.now(),controller=new AbortController();
   jobs.save({id,owner,phase,goal:'处理开发任务',criteria:[],created,modified:created,round:0,requests:[],trials:[],version:1,grant:'lease'});
   const queued=randomUUID();
   jobs.record({source:queued,messageId:queued,text:'积压追问',at:created});
   jobs.request(queued,created,{action:'send',brief:'积压追问',goal:'积压追问',criteria:[]});
   assert.equal(jobs.pending('send')?.source,queued);
   writePrivateAtomic(f.root,developmentInbox+'/status.json',JSON.stringify({owner,runningTaskId:id,tasks:jobs.status(owner)}));
   const active=await (await read('activity/active')).json() as any;
   assert.equal(active.development[0].id,id);
   assert.equal(active.development[0].interruptible,true);
   const reply=await post(route,route==='activity/interrupt'&&phase==='code'?{}:{taskId:id});
   assert.equal(reply.status,200);
   assert.deepEqual((await reply.json() as any).developmentRequested,[id]);
   consumeDevelopmentInterrupt(f.root,ids=>{
    assert.deepEqual(ids,[id]);
    assert.equal(cancelWebDevelopment(jobs,owner,id,new Map([[id,controller]])),true);
   });
   assert.equal(jobs.get(id)?.phase,'cancelled');
   assert.equal(jobs.get(id)?.reason,webCancelReason);
   assert.equal(jobs.pending('send'),undefined);
   assert.equal(controller.signal.reason.message,'DEV_GRANT_REVOKED');
  }
  assert.equal(fs.existsSync(path.join(f.root,developmentInbox,'web-cancel.json')),false);
  assert.equal((await post('neon/reset-conversation',{})).status,400);
  const mainConversation={conversationId:randomUUID(),updatedAt:Date.now()};
  writePrivateAtomic(f.root,bridgeViewDir+'/status.json',JSON.stringify({ok:true,busy:false,mainConversation,updatedAt:Date.now()}));
  assert.deepEqual((await (await read('neon')).json() as any).bridge.mainConversation,mainConversation);
  assert.equal((await post('neon/reset-conversation',{conversationId:'forged'})).status,400);
  const reset=await (await post('neon/reset-conversation',{})).json() as any;
  assert.deepEqual(await (await post('neon/reset-conversation',{})).json(),reset);
  let processed=0;
  await processConversationReset(f.root,async()=>{processed++;});
  await processConversationReset(f.root,async()=>{processed++;});
  assert.equal(processed,1);
  assert.equal((await (await read('neon')).json() as any).conversationReset.id,reset.requestId);
 }finally{
  jobs.db.close();
  server.closeAllConnections();
  await new Promise<void>(resolve=>server.close(()=>resolve()));
  await app.close();f.cleanup();
 }
});
