import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fixture,message } from './helpers.js';
import { MemoryJournal,memoryDay,recallScope,syncMemoryFromMessages,type MemoryEvent } from '../src/memory/journal.js';
import { inputBound,BudgetedModel } from '../src/agent/model.js';
import { requestsQzone,parseQzone } from '../src/memory/people.js';
import {Bot} from '../src/agent/bot.js';
import {Tasks} from '../src/codex/tasks.js';
import {MockTaskRunner} from '../src/codex/runner.js';
import {MockTransport} from '../src/qq/adapter.js';
import {MockSearchProvider,SearchService} from '../src/search/provider.js';
import {MockImageProvider} from '../src/image/provider.js';

function archive(root:string,at:number):MemoryEvent[]{
  const folder=root+'/runtime/memory/days/'+memoryDay(at);
  return fs.readdirSync(folder).flatMap(file=>fs.readFileSync(folder+'/'+file,'utf8').trim().split('\n').map(line=>JSON.parse(line)));
}

test('every journal query imports later window-only messages and preserves their metadata and scope exactly once',()=>{
  for(const query of ['read','recall','around','quotedMessage'] as const){
    const f=fixture(),journal=new MemoryJournal(f.root,f.store),now=Date.parse('2026-11-27T12:00:00+08:00'),conversation='private:20002';
    try{
      journal.record({id:'anchor',conversation,actor:'20002',role:'user',text:'原来的问题',at:now-2000});
      const insert=f.store.db.prepare('INSERT INTO messages(id,grp,usr,text,at,mentioned,event,sender,reply_to,quoted_message_id) VALUES (?,?,?,?,?,0,\'ordinary\',?,?,?)');
      // Equal times retain SQLite row order; an earlier row inserted later still comes first.
      insert.run('later',conversation,'DeepSeekFish','桥接通知甲',now,JSON.stringify({nickname:'肥鱼'}),'20002','anchor');
      insert.run('same-time',conversation,'DeepSeekFish','桥接通知乙',now,null,'20002',null);
      insert.run('earlier',conversation,'20002','提前写入的原话',now-1000,JSON.stringify({nickname:'昵称',card:'名片'}),null,null);
      insert.run('later','private:30003','DeepSeekFish','另一个私聊的秘密',now,null,'30003',null);
      assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM memory_events').get()?.n,1);
      if(query==='read')assert.equal(journal.read(conversation,{messageId:'later'}).events[0].text,'桥接通知甲');
      else if(query==='recall')assert.deepEqual(journal.recall(conversation,'回忆一下“桥接通知甲”').events.map(e=>e.id),['later']);
      else if(query==='around')assert.deepEqual(journal.around(conversation,'anchor').after.map(e=>e.id),['earlier','later','same-time']);
      else assert.equal(journal.quotedMessage(conversation,'later')?.replyTo,'20002');
      const rows=f.store.db.prepare('SELECT event_id,role,sender,reply_to,quoted_message_id,source FROM memory_events WHERE conversation=? ORDER BY seq').all(conversation);
      assert.deepEqual(rows.map(row=>row.event_id),['anchor','earlier','later','same-time']);
      assert.equal(rows[1].role,'user');assert.deepEqual(JSON.parse(String(rows[1].sender)),{nickname:'昵称',card:'名片'});
      assert.equal(rows[2].role,'assistant');assert.equal(rows[2].reply_to,'20002');assert.equal(rows[2].quoted_message_id,'anchor');
      assert.equal(rows[2].source,'existing-chat-window');
      assert.equal(journal.syncMessages(),0);assert.equal(syncMemoryFromMessages(f.store),0);journal.backfill();
      assert.deepEqual(journal.read(conversation,{query:'秘密'}).events,[]);
      const saved=archive(f.root,now);assert.equal(saved.length,5);
      const notification=saved.filter(e=>e.id==='later'&&e.conversation===conversation);assert.equal(notification.length,1);
      assert.equal(notification[0].text,'桥接通知甲');assert.equal(notification[0].quotedMessageId,'anchor');assert.equal(notification[0].replyTo,'20002');
    }finally{f.cleanup();}
  }
});

test('sync helper skips absent tables and a current window performs only reads without schema or archive writes',t=>{
  const f=fixture();
  try{
    assert.equal(f.store.root,f.root);assert.equal(syncMemoryFromMessages(f.store),0);
    assert.equal(f.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='memory_events'").get(),undefined);
    const journal=new MemoryJournal(f.root,f.store);
    const at=Date.now();journal.record({id:'saved',conversation:'g',actor:'u',role:'user',text:'完整原文',at});
    f.store.db.prepare('INSERT INTO messages(id,grp,usr,text,at) VALUES (?,?,?,?,?)').run('saved','g','u','截短副本',at);
    const prepare=f.store.db.prepare.bind(f.store.db);
    t.mock.method(f.store.db,'prepare',(sql:string)=>{assert.match(sql,/^\s*SELECT\b/i);return prepare(sql);});
    t.mock.method(f.store.db,'exec',()=>assert.fail('sync must not migrate or begin a write transaction'));
    for(const name of ['mkdirSync','openSync','writeSync','writeFileSync','appendFileSync'] as const)t.mock.method(fs,name,()=>assert.fail('empty sync must not write the archive'));
    assert.equal(syncMemoryFromMessages(f.store),0);assert.equal(journal.syncMessages(),0);journal.backfill();
    assert.equal(journal.read('g',{messageId:'saved'}).events[0].text,'完整原文');
    assert.equal(journal.recall('g','回忆一下“完整原文”').events[0].id,'saved');
    assert.equal(journal.quotedMessage('g','saved')?.text,'完整原文');assert.deepEqual(journal.around('g','saved'),{before:[],after:[]});
    t.mock.restoreAll();
    f.store.db.exec('DROP TABLE messages');assert.equal(syncMemoryFromMessages(f.store),0);
  }finally{t.mock.restoreAll();f.cleanup();}
});

test('sync-before-prune archives a pending window row and refuses file I/O inside a store transaction',()=>{
  const f=fixture(),journal=new MemoryJournal(f.root,f.store),now=Date.parse(memoryDay()+'T12:00:00+08:00');
  try{
    const insert=f.store.db.prepare('INSERT INTO messages(id,grp,usr,text,at) VALUES (?,?,?,?,?)');
    insert.run('expired','g','DeepSeekFish','过期窗口仍应归档',now-2*86400000);
    insert.run('worker','g','DeepSeekFish','窗口外通知',now-1000);insert.run('latest','g','u','最新消息',now);
    assert.throws(()=>f.store.transaction(()=>journal.syncMessages()),/MEMORY_SYNC_IN_TRANSACTION/);
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM memory_events').get()?.n,0);
    assert.equal(syncMemoryFromMessages(f.store),3);f.store.prune(24,1);
    assert.deepEqual(f.store.history('g',20).map(m=>m.id),['latest']);
    assert.equal(journal.read('g',{messageId:'worker'}).events[0].text,'窗口外通知');
    assert.equal(journal.read('g',{messageId:'expired'}).events[0].text,'过期窗口仍应归档');
    assert.equal(syncMemoryFromMessages(f.store),0);assert.equal(archive(f.root,now).length,2);
    assert.equal(archive(f.root,now-2*86400000).length,1);
  }finally{f.cleanup();}
});

test('QQ receive syncs before observe pruning without truncating full incoming text, and send saves newly arrived window rows',async()=>{
  const f=fixture({qqTransport:'onebot',privateUsers:['20002'],admins:['20002'],windowSize:1,bufferMs:10000}),transport=new MockTransport();
  const group='private:20002',insert=f.store.db.prepare('INSERT INTO messages(id,grp,usr,text,at,reply_to) VALUES (?,?,?,?,?,?)');let calls=0;
  const model=new BudgetedModel({kind:'fixture',async complete(){
    calls++;insert.run('during-send',group,'DeepSeekFish','模型调用期间到达的通知',Date.now()-500,'20002');
    return {text:'收到了。',usage:{input:20,output:5}};
  }},f.ledger,f.cfg);
  const bot=new Bot(f.root,f.cfg,f.store,f.ledger,model,new Tasks(f.root,f.store,f.ledger,f.cfg,new MockTaskRunner()),new SearchService(new MockSearchProvider(),f.ledger,f.cfg),new MockImageProvider(),transport);
  try{
    insert.run('before-receive',group,'DeepSeekFish','接收前到达的通知',Date.now()-1000,'20002');
    const full='长'.repeat(15999)+'终';
    await bot.receive(message(full,{id:'full-message',group,user:'20002'}));
    assert.deepEqual(f.store.history(group,20).map(m=>m.id),['full-message']);assert.equal(f.store.history(group,1)[0].text.length,2000);
    assert.equal(f.store.db.prepare('SELECT text FROM memory_events WHERE event_id=?').get('before-receive')?.text,'接收前到达的通知');
    assert.equal(f.store.db.prepare('SELECT text FROM memory_events WHERE event_id=?').get('full-message')?.text,full);
    await bot.flush();assert.equal(calls,1);assert.deepEqual(transport.sent.map(m=>m.text),['收到了。']);
    assert.equal(f.store.db.prepare('SELECT 1 FROM messages WHERE id=?').get('during-send'),undefined);
    assert.equal(bot.memory.read(group,{messageId:'during-send'}).events[0].text,'模型调用期间到达的通知');
    assert.equal(bot.memory.syncMessages(),0);bot.memory.backfill();
    const saved=fs.readdirSync(f.root+'/runtime/memory/days').flatMap(day=>archive(f.root,Date.parse(day+'T12:00:00+08:00'))),incoming=saved.filter(e=>e.id==='full-message');
    assert.equal(incoming.length,1);assert.equal(incoming[0].text,full);assert.equal(incoming[0].source,undefined);
    assert.equal(saved.filter(e=>e.id==='during-send').length,1);
  }finally{await bot.stop();f.cleanup();}
});

test('daily archive survives rolling-window pruning; default recall uses today/yesterday and scope isolation',()=>{
  const f=fixture(),journal=new MemoryJournal(f.root,f.store),now=Date.UTC(2026,9,29,4),day=86400000;
  try{
    for(const [id,at,text,conversation] of [['old',now-2*day,'旧项目海边露营','g'],['yesterday',now-day,'昨天的话题','g'],['today',now,'今天的话题','g'],['other',now,'其他群的秘密','g2']] as const)
      journal.record({id,conversation,actor:'u',role:'user',text,at});
    journal.record({id:'today',conversation:'g',actor:'u',role:'user',text:'duplicate',at:now});
    f.store.prune(1,1);
    assert.equal((f.store.db.prepare('SELECT count(*) AS n FROM memory_events').get() as any).n,4);
    const recent=journal.recall('g','你好',[],now);assert.deepEqual(recent.events.map(e=>e.id),['yesterday','today']);
    assert.deepEqual(journal.recall('g','2026-10-27说过什么',[],now).events.map(e=>e.id),['old']);
    assert.deepEqual(journal.recall('g','回忆一下“海边露营”',[],now).events.map(e=>e.id),['old']);
    assert.equal(journal.recall('g','还记得上次那件事吗',[],now).needsReference,true);
    const folder=f.root+'/runtime/memory/days/'+memoryDay(now);assert.equal(fs.readdirSync(folder).length,2);
    const lines=fs.readdirSync(folder).flatMap(file=>fs.readFileSync(folder+'/'+file,'utf8').trim().split('\n'));assert.equal(lines.length,2);
    assert.equal(memoryDay(Date.UTC(2026,9,28,16)),'2026-10-29');
    assert.equal(recallScope('昨天说的',now).until,Date.UTC(2026,9,28,16));
  }finally{f.cleanup();}
});
test('image transport base64 does not become fake text-token cost; latest-post routing rejects programming topics',()=>{
  const a=inputBound([{role:'user',content:[{type:'text',text:'看图'},{type:'image_url',image_url:{url:'data:image/png;base64,'+'A'.repeat(1000000)}}]}]);
  assert.ok(a>1024&&a<10000);
  assert.equal(requestsQzone('评判一下我最新动态'),true);assert.equal(requestsQzone('帮我看看这道动态规划题'),false);
  assert.equal(parseQzone('_preloadCallback({"code":0,"msglist":[]});').msglist.length,0);
  assert.throws(()=>parseQzone('{"code":-100,"message":"not visible"}'),/QZONE_ACCESS_UNAVAILABLE/);
});
