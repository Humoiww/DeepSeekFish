import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {Bot} from '../src/agent/bot.js';
import {BudgetedModel} from '../src/agent/model.js';
import {hasToolMarkup} from '../src/agent/tool-protocol.js';
import {actionState,sendFailure} from '../src/agent/tool-feedback.js';
import {Ledger} from '../src/budget/ledger.js';
import {MockTaskRunner} from '../src/codex/runner.js';
import {Tasks} from '../src/codex/tasks.js';
import {conversationAllowed} from '../src/config.js';
import {MockImageProvider} from '../src/image/provider.js';
import {writePrivate} from '../src/paths.js';
import {DailyNews} from '../src/qq/daily-news.js';
import {DailyQzone} from '../src/qq/daily-qzone.js';
import {OneBotTransport,normalizeOneBot} from '../src/qq/onebot.js';
import {MockSearchProvider,SearchService} from '../src/search/provider.js';
import {Store} from '../src/storage/db.js';
import {publishInput} from '../src/tieba/posting.js';
import {TiebaOperationQueue} from '../src/tieba/queue.js';
import {PROJECT_TIMEZONE} from '../src/time.js';
import {FishError,type Message,type Model} from '../src/types.js';
import {fixture} from './helpers.js';

test('model budget reserves, settles once, denies overbooking and retains crash-held money',t=>{
  const f=fixture({dailyCny:1});
  t.after(f.cleanup);
  const id=f.ledger.reserve('model','g','admin',1000,100);
  const held=f.ledger.receipt(id)!;
  assert.equal(held.status,'held');
  assert.ok(held.amountCny>0);
  assert.equal(f.ledger.costSummary().used,held.amountCny);
  f.set({dailyCny:held.amountCny});
  assert.throws(()=>f.ledger.reserve('model','g','admin',1000,100),{code:'CNY_BUDGET_EXHAUSTED'});
  assert.equal(f.ledger.costSummary().used,held.amountCny);

  const usage={input:100,output:10,cachedInput:0,uncachedInput:100};
  f.ledger.settle(id,usage);
  const billed=f.ledger.receipt(id)!;
  assert.deepEqual(billed.usage,usage);
  assert.ok(billed.amountCny>0&&billed.amountCny<held.amountCny);
  f.ledger.settle(id,{input:1,output:1});
  assert.deepEqual(f.ledger.receipt(id),billed);
  assert.equal(f.ledger.costSummary().used,billed.amountCny);

  f.set({dailyCny:1});
  const worker=`
    import {writeSync} from 'node:fs';
    import {Store} from ${JSON.stringify(new URL('../src/storage/db.js',import.meta.url).href)};
    import {Ledger} from ${JSON.stringify(new URL('../src/budget/ledger.js',import.meta.url).href)};
    const [root,config]=process.argv.slice(1);
    const ledger=new Ledger(new Store(root),()=>JSON.parse(config));
    writeSync(1,ledger.reserve('model','g','admin',1000,100));
    process.kill(process.pid,'SIGKILL');
  `;
  const workerRun=spawnSync(process.execPath,['--input-type=module','-e',worker,f.root,JSON.stringify(f.cfg())],
    {encoding:'utf8',timeout:5000,stdio:['ignore','pipe','pipe']});
  assert.ifError(workerRun.error);
  assert.equal(workerRun.signal,'SIGKILL',workerRun.stderr);
  const charged=f.ledger.costSummary().used;
  assert.ok(charged>billed.amountCny);
  const reopened=new Store(f.root);
  try{
    const ledger=new Ledger(reopened,f.cfg);
    assert.equal(ledger.receipt(workerRun.stdout)?.status,'held');
    assert.equal(ledger.costSummary().used,charged);
    f.set({dailyCny:charged});
    assert.throws(()=>ledger.reserve('model','g','admin',1000,100),{code:'CNY_BUDGET_EXHAUSTED'});
  }finally{reopened.close();}
});

test('uncertain outbound delivery is never replayed and concurrent Tieba drafts submit once',async t=>{
  const failure=new FishError('TEST_TRANSPORT_FAILURE');
  const before=sendFailure(failure,'send','before');
  const uncertain=sendFailure(failure,'send','dispatch');
  assert.equal(before.submissionStatus,'not_submitted');
  assert.equal(before.requestSent,false);
  assert.equal(actionState(before),'failed');
  assert.equal(uncertain.submissionStatus,'unknown');
  assert.equal(uncertain.requestSent,null);
  assert.equal(actionState(uncertain),'unconfirmed');
  assert.equal(uncertain.retryScheduled,false);

  const owner='20002',day='2026-11-03';
  const f=fixture({qqTransport:'onebot',privateUsers:[owner]});
  const queue=new TiebaOperationQueue(path.join(f.root,'tieba'),{describe:()=>({}),async cancel(){},restart(){}});
  let start!:()=>void,release!:()=>void,submissions=0;
  const started=new Promise<void>(resolve=>{start=resolve;});
  const hold=new Promise<void>(resolve=>{release=resolve;});
  t.after(async()=>{release();queue.stop();await queue.drained();queue.close();f.cleanup();});
  const unexpected=async()=>{assert.fail('unexpected outbound work');};
  const submit=(requestId:string,content:string,work:()=>Promise<unknown>)=>{
    const input=publishInput({action:'reply',forumId:'5',threadId:'123',content});
    return queue.enqueue('publish',{...input,requestId},work,
      {payload:{input,requestId},key:'publish:'+requestId,returnImmediatelyIfQueued:true});
  };
  const first=submit('first','fixture reply',async()=>{
    submissions++;start();await hold;return {submitted:true};
  });
  await started;
  const duplicates=await Promise.all([submit('first','fixture reply',unexpected),submit('second',' fixture reply ',unexpected)]);
  assert.ok(duplicates.every(receipt=>receipt.reused===true&&receipt.requestId==='first'));
  const later=await submit('later','another draft',async()=>{submissions++;return {submitted:true};});
  assert.equal(later.state,'queued');
  assert.deepEqual(queue.publicationQueue().counts,{running:1,queued:1});
  release();
  await first;
  assert.equal(submissions,1);
  assert.equal(queue.pendingPublication('later')?.state,'queued');
  assert.equal((await submit('first','fixture reply',unexpected)).reused,true);

  // Paging a filtered history must never enqueue, replay, or acknowledge a publication.
  const dir=path.join(f.root,'history'),history=new TiebaOperationQueue(dir,{describe:()=>({}),cancel:unexpected,restart:unexpected});
  const writer=new DatabaseSync(path.join(dir,'actions.sqlite'));
  try{
    writer.exec("CREATE TABLE tieba_actions(id TEXT PRIMARY KEY,created INTEGER,request TEXT,state TEXT,result TEXT)");
    const add=writer.prepare("INSERT INTO tieba_actions VALUES(?,?,?, ?,?)");
    for(let i=1;i<=45;i++)add.run('r'+i,i,'{"action":"reply"}',i%2?'rejected':'confirmed',
      i%2?'{"error":"fixture"}':'{"published":true}');
    const page=(offset:number,mode:'all'|'attention'|'dismissed')=>history.snapshot(offset,false,true,'r2',
      {mode,watermark:3,overrides:[['r1',false],['r41',true]]});
    const firstPage=page(0,'all'),nextPage=page(20,'all'),lastPage=page(40,'all');
    assert.deepEqual([firstPage,nextPage,lastPage].map(p=>p.completed.length),[20,20,3]);
    assert.equal(new Set([...firstPage.completed,...nextPage.completed,...lastPage.completed].map(i=>i.id)).size,43);
    assert.ok('selected' in firstPage);
    assert.equal(firstPage.selected?.id,'r2');
    assert.deepEqual(firstPage.issueCounts,{attention:21,dismissed:2});
    assert.deepEqual(page(0,'dismissed').completed.map(i=>i.id),['r41','r3']);
    assert.deepEqual(page(20,'attention').completed.map(i=>i.id),['r1']);
    writer.prepare("UPDATE tieba_actions SET result=?,state='confirmed' WHERE id='r1'").run('{"publicVerified":true}');
    assert.equal(page(0,'attention').hasMore,false);
    assert.equal(writer.prepare('SELECT count(*) AS n FROM tieba_operations').get()?.n,0);
  }finally{writer.close();history.close();}

  const settings=JSON.stringify({enabled:true,owner,startsOn:day,timezone:PROJECT_TIMEZONE});
  writePrivate(f.root,'runtime/data/daily-news.json',settings);
  writePrivate(f.root,'runtime/data/daily-qzone.json',settings);
  const morning=Date.parse(day+'T08:00:00+08:00'),midnight=Date.parse(day+'T00:00:00+08:00');
  const model={complete:unexpected};
  const news=new DailyNews(f.root,f.store,f.cfg,model,{search:unexpected,fetch:unexpected},
    {send:unexpected,identity:unexpected},()=>morning);
  f.store.db.prepare("INSERT INTO daily_news(day,owner,state,updated) VALUES (?,?,'sending',?)").run(day,owner,morning);
  assert.equal((await news.run()).state,'unknown');
  assert.equal((await news.run()).state,'unknown');
  f.store.db.prepare("UPDATE daily_news SET state='sent' WHERE day=?").run(day);
  assert.equal((await news.run()).state,'sent');

  let reconciliations=0;
  const qzone=new DailyQzone(f.root,f.store,f.cfg,model,{
    self:owner,upload:unexpected,publish:unexpected,
    async find(){return ++reconciliations===2?{id:'confirmed-post',url:'https://example.invalid/post'}:undefined;},
  },undefined,()=>midnight);
  f.store.db.prepare("INSERT INTO daily_qzone(day,self,state,draft,updated) VALUES (?,?,'publishing',?,?)")
    .run(day,owner,JSON.stringify({text:'fixture post'}),midnight);
  assert.equal((await qzone.run()).state,'unknown');
  assert.equal((await qzone.run()).state,'published');
  assert.equal((await qzone.run()).state,'published');
  assert.equal(reconciliations,2);
});

test('OneBot honors conversation allowlists and drops echoes and raw model tool markup',async t=>{
  const owner='20002',self='10001',group='123456';
  const f=fixture({qqTransport:'onebot',groups:[group],privateUsers:[owner],bufferMs:10000,search:false});
  const raw='<｜DSML｜tool_calls> <｜DSML｜invoke name="reply">';
  assert.ok(hasToolMarkup(raw));
  assert.ok(hasToolMarkup('<|tool_call_begin|>'));
  assert.equal(hasToolMarkup('Plain reply'),false);

  const plain={type:'text',data:{text:'fixture message'}};
  const mention={type:'at',data:{qq:self}};
  const wireEvent=(id:number,overrides:Record<string,unknown>={})=>({
    post_type:'message',message_type:'group',self_id:self,user_id:owner,group_id:group,
    message_id:id,time:Math.floor(Date.now()/1000),message:[mention,plain],...overrides,
  });
  const parsed=normalizeOneBot(wireEvent(1),self)!;
  assert.equal(parsed.group,group);
  assert.equal(parsed.text,plain.data.text);
  assert.equal(parsed.mentioned,true);
  assert.equal(normalizeOneBot(wireEvent(2,{message_type:'private',message:[plain]}),self)?.group,'private:'+owner);
  assert.equal(normalizeOneBot(wireEvent(3,{message:'[CQ:at,qq=10001]'}),self),undefined);

  const outbound:{action:string;params:Record<string,unknown>}[]=[];
  class Wire extends EventTarget {
    readyState=1;
    emit(value:unknown){this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(value)}));}
    send(payload:string){
      const {action,params,echo}=JSON.parse(payload);
      if(action!=='get_login_info')outbound.push({action,params});
      queueMicrotask(()=>this.emit({echo,status:'ok',retcode:0,
        data:action==='get_login_info'?{user_id:self}:{message_id:88}}));
    }
    close(){this.dispatchEvent(new Event('close'));}
  }
  const socket=new Wire(),inbound:Message[]=[];
  const transport=new OneBotTransport(f.root,'ws://127.0.0.1:1','fixture',f.store,
    async received=>{inbound.push(received);},target=>conversationAllowed(f.cfg(),target),
    ()=>{
      queueMicrotask(()=>socket.dispatchEvent(new Event('open')));
      return socket as unknown as WebSocket;
    },{refreshGroupNamesOnConnect:false});
  let calls=0;
  const usage={input:10,output:10};
  const provider:Model={kind:'fixture',async complete(){
    return ++calls===1?{text:raw,usage}:{text:'',usage,tool_calls:[
      {id:'repair',type:'function',function:{name:'reply',arguments:'{"text":"Plain reply"}'}},
    ]};
  }};
  const bot=new Bot(f.root,f.cfg,f.store,f.ledger,new BudgetedModel(provider,f.ledger,f.cfg),
    new Tasks(f.root,f.store,f.ledger,f.cfg,new MockTaskRunner()),
    new SearchService(new MockSearchProvider(),f.ledger,f.cfg),new MockImageProvider(),transport);
  t.after(async()=>{try{await bot.stop();}finally{transport.stop();f.cleanup();}});

  assert.equal((await transport.identity()).userId,self);
  for(const event of [
    wireEvent(1),wireEvent(2,{message_type:'private',message:[plain]}),
    wireEvent(3,{group_id:'654321'}),wireEvent(4,{message_type:'private',user_id:'30003'}),
    wireEvent(5,{user_id:self}),wireEvent(6,{post_type:'message_sent'}),
  ])socket.emit(event);
  assert.deepEqual(inbound.map(m=>m.id),['1','2']);
  for(const blocked of ['654321','private:30003']){
    await assert.rejects(transport.send({...parsed,group:blocked,user:'30003'},'blocked'),{code:'ONEBOT_GROUP_NOT_ALLOWED'});
  }

  await bot.receive(inbound[0]);
  await bot.flush();
  assert.equal(calls,2);
  assert.equal(outbound.length,1);
  assert.equal(outbound[0].action,'send_group_msg');
  assert.equal(outbound[0].params.group_id,group);
  assert.deepEqual(outbound[0].params.message,[{type:'text',data:{text:'Plain reply'}}]);
  assert.ok(!hasToolMarkup(JSON.stringify(outbound)));
});
