import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recentDialogue,recentDrawingContext,dialogueMessages,assistantDialogueNotes,dialogueTime,TurnContext,contextMetrics } from '../src/agent/context.js';
import { MemoryJournal,dayStart } from '../src/memory/journal.js';
import { BudgetedModel,ModelResponseError } from '../src/agent/model.js';
import { Bot } from '../src/agent/bot.js';
import { Tasks } from '../src/codex/tasks.js';
import { MockTaskRunner } from '../src/codex/runner.js';
import { MockTransport } from '../src/qq/adapter.js';
import { MockSearchProvider,SearchService } from '../src/search/provider.js';
import { MockImageProvider } from '../src/image/provider.js';
import { fixture,message,assertPersonaLayout } from './helpers.js';
import { PromptNumberGuard } from '../src/agent/prompt-numbers.js';
import type { ChatMessage,Model } from '../src/types.js';
import { knowledgeTokens } from '../src/memory/knowledge.js';
import fs from 'node:fs';

test('default dialogue is six recent messages including the current question; long past text cannot fill the prompt',()=>{
  const history=Array.from({length:20},(_,i)=>message('message '+i,{id:String(i),at:i}));
  assert.deepEqual(recentDialogue(history,[history[19]]).map(m=>m.id),['14','15','16','17','18','19']);
  assert.deepEqual(recentDialogue(history,[history[18],history[19]]).map(m=>m.id),['14','15','16','17','18','19']);
  const huge=message('长'.repeat(10000),{at:18}),current=message('当前问题',{at:19});
  assert.deepEqual(recentDialogue([huge,current],[current]),[current]);
  assert.deepEqual(recentDialogue(history,[history[10]]).map(m=>m.id),['5','6','7','8','9','10'],'queued future questions must not leak into this answer');
  const first=message('早',{id:'first',at:1}),news=message('今早新闻',{id:'news',user:'DeepSeekFish',at:2}),last=message('辛苦了',{id:'last',at:3});
  assert.deepEqual(recentDialogue([first,news,last],[first,last]).map(m=>m.id),['first','news','last'],'a buffered batch must not reorder a real intervening assistant message');
});

test('drawing context keeps recent related dialogue scoped and redacted, without carrying it into a fresh request',()=>{
 const group='123456',user='20002';
 const past=message('画兜帽卫衣，保留蓝发。token=private-example-credential QQ 123456789',{id:'past',group,user,at:1});
 const other=message('画黑女仆装给我。',{id:'other',group,user:'30003',at:2});
 const otherReply=message('画露肩围裙。',{id:'other-reply',group,user:'DeepSeekFish',replyTo:'30003',at:3});
 const reply=message('上一张是兜帽版。衣服可换，蓝发留着。',{id:'reply',group,user:'DeepSeekFish',replyTo:user,at:4});
 const news=message('今天新闻也有绘画。',{id:'daily-news:today',group,user:'DeepSeekFish',replyTo:user,at:5});
 const current=message('你卫衣呢？',{id:'current',group,user,at:6});
 const history=[past,other,otherReply,reply,news,current];
 const context=recentDrawingContext(history,current)!;
 assert.match(context,/对方：画兜帽卫衣/);
 assert.match(context,/肥鱼：上一张是兜帽版/);
 assert.doesNotMatch(context,/女仆装|露肩围裙|新闻|private-example|123456789|你卫衣呢/);
 assert.ok(context.length<=600);
 assert.equal(recentDrawingContext(history,{...current,text:'给我画只企鹅。'}),undefined);
});

test('assistant dialogue keeps only speech while user labels and structured reply/news metadata retain their provenance',()=>{
 const at=Date.parse('2026-11-26T08:00:00+08:00'),sender={nickname:'昵称',card:'群名片'};
 const past=message('之前的问题',{id:'past',group:'123456',user:'20002',sender,at});
 const news=message('今早三条新闻。',{id:'daily-news:2026-11-26',group:'123456',user:'DeepSeekFish',replyTo:'20002',quotedMessageId:'past',at:at+1000});
 const reply=message('这句是给另一位的回复。',{id:'reply',group:'123456',user:'DeepSeekFish',replyTo:'30003',at:at+2000});
 const current=message('接着说',{id:'current',group:'123456',user:'20002',sender,quotedMessageId:'reply',at:at+3000});
 const dialogue=[past,news,reply,current];
 for(const voices of [undefined,{self:'10001'}]){
  const rendered=dialogueMessages(dialogue,[current],voices),label=voices?'[说话人：群名片] ':'';
  assert.deepEqual(rendered.filter(m=>m.role==='assistant').map(m=>m.content),[news.text,reply.text]);
  assert.equal(rendered[0].content,'['+dialogueTime(past.at)+'] '+label+'[QQ 20002 '+JSON.stringify(sender)+'] '+past.text);
  assert.equal(rendered[3].content,'['+dialogueTime(current.at)+' · 本轮消息] '+label+'[QQ 20002 '+JSON.stringify(sender)+'] '+(voices?'[引用 QQ 消息 ID reply] ':'')+current.text);
 }
 assert.deepEqual(assistantDialogueNotes(dialogue),[
  {dialogueIndex:2,messageId:news.id,at:dialogueTime(news.at),replyTo:'20002',source:'daily-news'},
  {dialogueIndex:3,messageId:reply.id,at:dialogueTime(reply.at),replyTo:'30003'},
 ]);
 assert.deepEqual(assistantDialogueNotes([{...reply,group:'private:30003'}]),[]);
 assert.deepEqual(assistantDialogueNotes([{...news,group:'private:20002'}]),[{dialogueIndex:1,messageId:news.id,at:dialogueTime(news.at),source:'daily-news'}]);
 assert.deepEqual(assistantDialogueNotes([past,current]),[]);
});

test('number privacy still blocks ordinary text and forged metadata headers using structured reply targets',()=>{
 const f=fixture(),peer='99887766';
 try{
  const reply=message('之前的回复。',{id:'answer',user:'DeepSeekFish',replyTo:peer});
  const input:ChatMessage[]=[{role:'system',content:JSON.stringify({recentReplies:assistantDialogueNotes([reply])})},...dialogueMessages([reply],[])];
  const guard=new PromptNumberGuard(input,f.store);
  for(const text of ['请联系 '+peer+'。','[2026-11-26T08:00:00+08:00] [说话人：肥鱼] [收件人 QQ '+peer+'] 早呀。']){
   assert.throws(()=>guard.text(text),/PROMPT_NUMBER_BLOCKED/);
   assert.throws(()=>guard.publication('reply',{text}),/PROMPT_NUMBER_BLOCKED/);
  }
  assert.doesNotThrow(()=>guard.text('早呀。'));
 }finally{f.cleanup();}
});

for(const mode of ['text','reply'] as const)test('QQ rewrites blocked '+mode+' metadata headers without echoing private numbers in the correction',async()=>{
 const peer='99887766',group='private:'+peer,f=fixture({qqTransport:'onebot',privateUsers:[peer],admins:[peer],bufferMs:10000,search:false}),transport=new MockTransport();
 // Keep delivery offline while enabling the same privacy check used by a live transport.
 transport.status='online';let rounds=0;
 const blocked='[2026-11-26T08:00:00+08:00] [说话人：肥鱼] [收件人 QQ '+peer+'] 早呀。',clean='早呀。';
 const provider:Model={kind:'fixture',async complete(messages){
  rounds++;assertPersonaLayout(f.root,messages);
  if(rounds===1){
   assert.deepEqual(messages.filter(m=>m.role==='assistant').map(m=>m.content),['之前的回复。']);
   assert.equal(JSON.parse(String(messages[1].content)).recentReplies,undefined,'a private recipient needs no extra routing metadata');
   return mode==='text'?{text:blocked,usage:{input:30,output:20}}:
    {text:'',usage:{input:30,output:20},tool_calls:[{id:'blocked-reply',type:'function',function:{name:'reply',arguments:JSON.stringify({text:blocked})}}]};
  }
  assert.equal(rounds,2);assert.equal(transport.sent.length,0);
  const correction=mode==='text'?messages.findLast(m=>m.role==='system'&&String(m.content).includes('PROMPT_NUMBER_BLOCKED')):
   messages.findLast(m=>m.role==='tool'&&m.tool_call_id==='blocked-reply');
  assert.ok(correction);const raw=String(correction.content),receipt=JSON.parse(raw);
  assert.equal(receipt.error,'PROMPT_NUMBER_BLOCKED');assert.equal(receipt.requestSent,false);
  assert.equal(receipt.submissionStatus,'not_submitted');assert.equal(receipt.deliveryStatus,'failed');
  assert.match(receipt.reason,/不要输出历史记录中的.*\[时间\].*\[说话人：\.\.\.\].*\[收件人 QQ \.\.\.\].*元数据前缀，只输出自然回复正文/);
  assert.ok(!raw.includes(peer),'the correction must never echo the blocked number');
  if(mode==='reply')assert.equal(messages.find(m=>m.tool_calls?.some(c=>c.id==='blocked-reply'))?.tool_calls?.[0].function.arguments,JSON.stringify({text:blocked}),'preserve the native call/result pair');
  return {text:'',usage:{input:30,output:10},tool_calls:[{id:'clean-reply',type:'function',function:{name:'reply',arguments:JSON.stringify({text:clean})}}]};
 }};
 const bot=new Bot(f.root,f.cfg,f.store,f.ledger,new BudgetedModel(provider,f.ledger,f.cfg),new Tasks(f.root,f.store,f.ledger,f.cfg,new MockTaskRunner()),new SearchService(new MockSearchProvider(),f.ledger,f.cfg),new MockImageProvider(),transport);
 try{
  f.store.observe(message('之前的回复。',{id:'previous-answer',group,user:'DeepSeekFish',replyTo:peer,at:Date.now()-1000}),24,20);
  await bot.receive(message('早安',{group,user:peer}));await bot.flush();
  assert.equal(rounds,2);assert.deepEqual(transport.sent,[{group,text:clean}]);
  assert.ok(bot.memory.read(group,{}).events.some(e=>e.role==='assistant'&&e.text===clean));
  assert.ok(!bot.memory.read(group,{}).events.some(e=>e.text===blocked));
  const log=JSON.parse(fs.readFileSync(f.root+'/runtime/logs/qq/'+fs.readdirSync(f.root+'/runtime/logs/qq')[0],'utf8'));
  assert.equal(log.state,'completed');assert.ok(log.trace.some((e:any)=>e.result?.error==='PROMPT_NUMBER_BLOCKED'));
 }finally{await bot.stop();f.cleanup();}
});

test('explicit recall pages dates and keywords within the conversation, with full long messages still recoverable',()=>{
  const f=fixture(),j=new MemoryJournal(f.root,f.store),now=Date.now();
  try{
    for(let i=0;i<9;i++)j.record({id:'recent-'+i,conversation:'g',actor:'u',role:'user',text:'今天 '+i,at:now+i});
    const long='海边露营'+'长'.repeat(6000),old=dayStart(now)-3*86400000;
    j.record({id:'old',conversation:'g',actor:'u',role:'user',text:long,at:old});
    j.record({id:'private',conversation:'g2',actor:'u',role:'user',text:'海边露营的秘密',at:old});
    const page=j.read('g',{},now);assert.equal(page.events.length,6);assert.equal(page.nextOffset,6);
    assert.deepEqual(j.read('g',{offset:6},now).events.map(e=>e.id),['recent-0','recent-1','recent-2']);
    const match=j.read('g',{query:'海边露营'},now);assert.deepEqual(match.events.map(e=>e.id),['old']);assert.equal((match.events[0] as any).nextTextOffset,1500);
    let restored='',offset=0;
    do{const part=j.read('g',{messageId:'old',textOffset:offset},now);restored+=part.events[0].text;offset=part.nextTextOffset!;}while(offset!==null);
    assert.equal(restored,long);
    assert.throws(()=>j.read('g',{messageId:'private'}),/MEMORY_NOT_FOUND/);
    assert.throws(()=>j.read('g',{conversation:'g2'}),/INVALID_TOOL_ARGS/);
    assert.throws(()=>j.read('g',{date:'2026-02-31'}),/INVALID_TOOL_ARGS/);
    const date=new Date(old+8*3600000).toISOString().slice(0,10);assert.equal(j.read('g',{date},now).events[0].id,'old');
  }finally{f.cleanup();}
});

test('old web results and images shrink without losing native pairs, exact full reads or delivery receipts',()=>{
  const ctx=new TurnContext(),raw={posts:Array.from({length:13},(_,i)=>({id:String(i),text:'网页正文'.repeat(300)}))};
  const call:ChatMessage={role:'assistant',content:'',tool_calls:[{id:'web',type:'function',function:{name:'browse_page',arguments:'{"url":"https://example.com"}'}}]};
  const result=ctx.result('browse_page','web',raw,0),picture=ctx.images({role:'user',content:[{type:'text',text:'{"imageId":"media-one"}'},{type:'image_url',image_url:{url:'data:image/png;base64,AAAA'}}]},0);
  const receipt={created:true,delivered:true,imageId:'done',references:['character'],description:'长'.repeat(2000)};
  const delivered=ctx.result('generate_image','delivery',receipt,0),messages=[call,result,picture,delivered];
  const initial=String(result.content);
  assert.ok(JSON.parse(initial).resultId);
  ctx.compact(4,messages);
  assert.equal(String(result.content),initial);
  assert.equal(contextMetrics(messages,[]).images,1);
  const longHistory:ChatMessage={role:'system',content:' x'.repeat(48_000)};
  ctx.compact(5,[longHistory,...messages]);
  assert.equal(contextMetrics(messages,[]).images,0);
  assert.ok(String(result.content).length<initial.length);
  assert.equal(result.tool_call_id,call.tool_calls![0].id);assert.equal(call.tool_calls![0].function.name,'browse_page');
  assert.deepEqual(JSON.parse(String(delivered.content)),receipt);
  assert.ok(JSON.stringify(picture).includes('media-one'));
  let restored='',offset=0;do{const p=ctx.read({resultId:'web',offset});restored+=p.content;offset=p.nextOffset!;}while(offset!==null);
  assert.deepEqual(JSON.parse(restored),raw);
  assert.throws(()=>new TurnContext().read({resultId:'web'}),/TOOL_RESULT_NOT_FOUND/);
});

test('tool history stays intact at 48,000 context tokens and compacts just above it',()=>{
 const ctx=new TurnContext(),padding:ChatMessage={role:'system',content:' x'};
 const result=ctx.result('browse_page','old-page',{title:'旧页面',text:'网页正文。'.repeat(2000)},0);
 const messages=[padding,result],original=result.content;
 const threshold=48_000,tokens=()=>contextMetrics(messages,[]).totalTextTokens;
 padding.content=' x'.repeat(threshold-tokens()+1);
 assert.equal(tokens(),threshold);
 assert.deepEqual(ctx.compact(5,messages),{abridgedResults:0,retiredImages:0});
 assert.equal(result.content,original);
 padding.content+=' x';
 assert.equal(tokens(),threshold+1);
 assert.deepEqual(ctx.compact(5,messages),{abridgedResults:1,retiredImages:0});
 assert.equal(result.tool_call_id,'old-page');
 assert.equal(JSON.parse(String(result.content)).readWith,'read_tool_result');
 assert.ok(tokens()<threshold);
});

test('QQ offers recall autonomously and only adds old chat after the native tool call',async()=>{
  const f=fixture({bufferMs:10000}),transport=new MockTransport();let rounds=0;
  const provider:Model={kind:'fixture',async complete(messages,_max,options){
    rounds++;assert.ok(options?.tools?.some(t=>t.function.name==='recall_chat'));assert.equal(options?.toolChoice,undefined);
    if(rounds===1){assert.ok(!JSON.stringify(messages).includes('海边露营'));assert.equal(messages.filter(message=>message.role==='user').length,6);
      return {text:'',tool_calls:[{id:'recall',type:'function',function:{name:'recall_chat',arguments:'{"query":"海边露营"}'}}],usage:{input:100,output:20}};
    }
    const result=JSON.parse(String(messages.findLast(message=>message.role==='tool')!.content));assert.equal(result.events[0].text,'海边露营');
    return {text:'想起来了。',usage:{input:100,output:20}};
  }};
  const bot=new Bot(f.root,f.cfg,f.store,f.ledger,new BudgetedModel(provider,f.ledger,f.cfg),new Tasks(f.root,f.store,f.ledger,f.cfg,new MockTaskRunner()),new SearchService(new MockSearchProvider(),f.ledger,f.cfg),new MockImageProvider(),transport);
  try{
    bot.memory.record({id:'old',conversation:'g',actor:'u',role:'user',text:'海边露营',at:Date.now()-5*86400000});
    for(let i=0;i<20;i++)f.store.observe(message('聊点 '+i,{at:Date.now()-20000+i}),48,20);
    await bot.receive(message('我们上次去哪玩了'));await bot.flush();
    assert.equal(rounds,2);assert.equal(transport.sent[0].text,'想起来了。');
  }finally{await bot.stop();f.cleanup();}
});

test('two read pages keep their exact story text across rounds while bulky metadata stays retrievable by section',()=>{
 const ctx=new TurnContext(),pages=Array.from({length:2},(_,page)=>({url:'https://tieba.baidu.com/p/123?pn='+(page+1),title:'故事',status:'content',text:('第'+page+'章：角色醒来，看到了新世界。\n').repeat(45),
  posts:Array.from({length:10},(_,i)=>({id:String(i),floor:i+1,author:{name:'作者'},commentsUrl:'https://tieba.baidu.com/p/comment?tid=123&pid='+i})),
  images:Array.from({length:23},(_,i)=>({url:'https://example.com/'+('very-long-image-address-'.repeat(12))+i+'.jpg',label:'配图'+i})),links:[{url:'https://tieba.baidu.com/p/123?pn='+(page+2),label:'下一页'}],nextPage:'https://tieba.baidu.com/p/123?pn='+(page+2)}));
 const messages=pages.map((p,i)=>ctx.result('browse_page','page'+i,p,i));
 const original=knowledgeTokens(JSON.stringify(pages));
 ctx.compact(2);
 assert.deepEqual(messages.map(m=>JSON.parse(String(m.content)).text),pages.map(p=>p.text),'reading page two must not erase page one');
 assert.ok(contextMetrics(messages,[]).textTokens<original*.55);
 ctx.compact(12);assert.deepEqual(messages.map(m=>JSON.parse(String(m.content)).text),pages.map(p=>p.text));
 assert.deepEqual(ctx.read({resultId:'page0'}).content,pages[0].text,'default recovery is readable body, not an escaped JSON envelope');
 const images=ctx.read({resultId:'page0',section:'images',offset:10});assert.deepEqual(images.items,pages[0].images.slice(10,20));assert.equal(images.nextOffset,20);
 assert.deepEqual(ctx.read({resultId:'page0',section:'posts'}).items,pages[0].posts);
 let full='',offset=0;do{const chunk=ctx.read({resultId:'page0',section:'raw',offset});full+=chunk.content;offset=chunk.nextOffset!;}while(offset!==null);
 assert.deepEqual(JSON.parse(full),pages[0]);assert.throws(()=>ctx.read({resultId:'page0',section:'private'}),/INVALID_TOOL_ARGS/);
 const slice=ctx.result('read_tool_result','slice',ctx.read({resultId:'page0',section:'raw'}),3);ctx.compact(5);
 assert.equal(JSON.parse(String(slice.content)).resultId,'page0');assert.equal(JSON.parse(String(slice.content)).section,'raw');
 assert.equal(JSON.parse(String(slice.content)).previouslyRead,undefined);
});

test('each page is clipped on arrival, with exact omitted text and provider pagination recoverable',()=>{
 const ctx=new TurnContext(),pages=Array.from({length:4},(_,i)=>({url:'https://example.com/'+i,content:('长篇叙述第'+i+'节。').repeat(1800),source:'DeepSeek Fetch',offset:0,nextOffset:6000,totalCharacters:19000,truncated:true}));
 const messages=pages.map((p,i)=>ctx.result('fetch_page','p'+i,p,i));
 const prefix=messages.map(message=>message.content);
 ctx.compact(4,messages);
 assert.deepEqual(messages.map(message=>message.content),prefix);
 const views=messages.map(m=>JSON.parse(String(m.content)));assert.ok(views.every(v=>knowledgeTokens(v.content)<=4000));assert.equal(views[3].source,'DeepSeek Fetch');
 assert.ok(views[0].retainedText);assert.equal(views[3].nextOffset,6000);assert.equal(views[3].truncated,true);
 let text='',offset=0;do{const r=ctx.read({resultId:'p0',offset});text+=r.content;offset=r.nextOffset!;}while(offset!==null);
 assert.equal(text,pages[0].content);
 const structured={text:'正文见 posts',posts:[{content:'真正的B站动态',author:{name:'作者'}}]};
 assert.deepEqual(JSON.parse(String(ctx.result('browse_page','feed',structured,5).content)),structured);
 const empty=ctx.result('browse_page','empty',{text:'',textOffset:7000,nextTextOffset:null,posts:[{id:1}],images:Array.from({length:20},()=>({url:'https://example.com/a.png'}))},6);
 ctx.compact(7);const view=JSON.parse(String(empty.content));assert.equal(view.text,'');assert.equal(view.textOffset,7000);assert.equal(view.nextTextOffset,null);assert.equal(view.images.length,2);assert.equal(view.details.images.count,20);
});

test('QQ ends a long tool turn through native reply even if the closing response first emits textual protocol',async()=>{
 const f=fixture({bufferMs:10000}),transport=new MockTransport();let rounds=0,closingCalls=0;
 const provider:Model={kind:'fixture',async complete(_messages,_max,options){
  rounds++;assert.equal(options?.final,undefined);
  if(rounds<=23){assert.equal(options?.toolChoice,undefined);return {text:'',tool_calls:[{id:'recall-'+rounds,type:'function',function:{name:'recall_chat',arguments:'{}'}}],usage:{input:100,output:20}};}
  closingCalls++;assert.deepEqual(options?.tools?.map(t=>t.function.name),['reply']);assert.equal(options?.toolChoice,'reply');
  if(closingCalls===1)return {text:'<｜｜DSML｜｜ invoke name="read_tool_result">not a native call',usage:{input:100,output:20}};
  return {text:'',tool_calls:[{id:'done',type:'function',function:{name:'reply',arguments:JSON.stringify({text:'先聊聊已经读到的这段。'})}}],usage:{input:100,output:20}};
 }};
 const bot=new Bot(f.root,f.cfg,f.store,f.ledger,new BudgetedModel(provider,f.ledger,f.cfg),new Tasks(f.root,f.store,f.ledger,f.cfg,new MockTaskRunner()),new SearchService(new MockSearchProvider(),f.ledger,f.cfg),new MockImageProvider(),transport);
 try{await bot.receive(message('从头讲一部分'));await bot.flush();assert.equal(rounds,25);assert.equal(closingCalls,2);assert.deepEqual(transport.sent.map(x=>x.text),['先聊聊已经读到的这段。']);}
 finally{await bot.stop();f.cleanup();}
});

test('overnight history remains native dialogue alongside the morning news and current question',()=>{
 const now=Date.parse('2026-11-03T08:01:00+08:00');
 const yesterday=message('昨天的小说问题',{id:'old',at:now-10*3600000});
 const news=message('今天的新闻',{id:'daily-news:2026-11-03',user:'DeepSeekFish',at:now-60000});
 const greeting=message('早，辛苦了',{id:'current',at:now});
 assert.deepEqual(recentDialogue([yesterday,news,greeting],[greeting]).map(m=>m.id),[yesterday.id,news.id,greeting.id]);
 const reply=message('早呀',{id:'answer',user:'DeepSeekFish',at:now+1000}),question=message('？',{id:'question',at:now+2000});
 assert.deepEqual(recentDialogue([yesterday,news,greeting,reply,question],[question]).map(m=>m.id),[yesterday.id,news.id,greeting.id,reply.id,question.id]);
 // Midnight itself does not break an active exchange.
 const midnight=message('接着聊',{id:'midnight',at:now-8*3600000});
 const before=message('刚才的话',{id:'before',at:midnight.at-60000});
 assert.deepEqual(recentDialogue([before,midnight],[midnight]).map(m=>m.id),['before','midnight']);
});

test('QQ preserves overnight speaker roles and current question without creating a user turn for runtime state',async()=>{
 const {ForwardRecords}=await import('../src/qq/forward.js'),{QQMedia}=await import('../src/qq/media.js');
 const fs=await import('node:fs');
 const f=fixture({qqTransport:'onebot',privateUsers:['20002'],bufferMs:10000}),transport=new MockTransport();let reads=0,rounds=0;
 const forwards=new ForwardRecords(f.store,{async readForward(){reads++;return []; }},()=>true),media=new QQMedia(f.root,f.store);
 const group='private:20002',now=Date.now(),old=now-10*3600000;
 const past=message('昨天的小说问题',{id:'old-question',group,user:'20002',at:old});
 forwards.observe({...past,forwards:[{id:'yesterday-forward'}]});
 const provider:Model={kind:'fixture',async complete(messages,_max,options){
  rounds++;assert.ok(options?.tools?.some(t=>t.function.name==='read_forward'));assert.ok(options?.tools?.some(t=>t.function.name==='recall_chat'));
  assert.equal(messages[1].role,'system');
  const context=JSON.parse(String(messages[1].content));assert.equal(context.forwardedChats.length,1);assert.deepEqual(context.recentImages,[]);
  assert.deepEqual(context.recentReplies,[{dialogueIndex:3,messageId:'daily-news:today',at:dialogueTime(now-60000),source:'daily-news'}]);
  assert.equal(context.currentTurn.messageId,rounds===1?'greeting':'question');
  assert.match(String(messages[2].content),/昨天的小说问题/);assert.equal(messages[2].role,'user');
  assert.equal(messages[3].role,'assistant');assert.equal(messages[3].content,'昨天的回复');
  assert.equal(messages[4].role,'assistant');assert.equal(messages[4].content,'今日新闻');
  assertPersonaLayout(f.root,messages);
  assert.match(String(messages.findLast(m=>m.role==='user')!.content),rounds===1?/本轮消息.*早，辛苦了/:/本轮消息.*？/);
  return {text:rounds===1?'早呀。':'怎么啦？',usage:{input:100,output:20}};
 }};
 const bot=new Bot(f.root,f.cfg,f.store,f.ledger,new BudgetedModel(provider,f.ledger,f.cfg),new Tasks(f.root,f.store,f.ledger,f.cfg,new MockTaskRunner()),new SearchService(new MockSearchProvider(),f.ledger,f.cfg),new MockImageProvider(),transport,undefined,undefined,undefined,media,forwards);
 try{
  await new MockImageProvider().generate('fixture',f.root+'/runtime/outputs');const saved=await media.fromWeb(group,fs.readFileSync(f.root+'/runtime/outputs/mock.png'),'https://example.com/old.png');
  f.store.db.prepare('UPDATE qq_media SET observed=?,description=? WHERE id=?').run(now-30000,'刚从昨天的转发中读取的旧图片',saved.id);
  f.store.observe(past,24,20);bot.memory.record({id:past.id,conversation:group,actor:past.user,role:'user',text:past.text,at:old});
  f.store.observe(message('昨天的回复',{id:'old-reply',group,user:'DeepSeekFish',at:old+1000}),24,20);
  f.store.observe(message('今日新闻',{id:'daily-news:today',group,user:'DeepSeekFish',at:now-60000}),24,20);
  await bot.receive(message('早，辛苦了',{id:'greeting',group,user:'20002'}));await bot.flush();
  await bot.receive(message('？',{id:'question',group,user:'20002'}));await bot.flush();
  assert.equal(reads,0);assert.equal(rounds,2);
  assert.equal(forwards.recent(group).length,1);assert.equal(media.context(group).recentImages.length,1);
  assert.equal(bot.memory.read(group,{messageId:past.id}).events[0].text,past.text);
  const log=JSON.parse(fs.readFileSync(f.root+'/runtime/logs/qq/'+fs.readdirSync(f.root+'/runtime/logs/qq')[0],'utf8'));
  assert.ok(log.inputContext.context.currentTurn.messageId);assert.ok(log.inputContext.dialogue.length>=2);
  assert.match(String(dialogueMessages([past],[past])[0].content),/2026|202[0-9]/);
 }finally{await bot.stop();f.cleanup();}
});

test('tool images retain their own call IDs through text compaction and image retirement',()=>{
 const ctx=new TurnContext();
 const make=(id:string)=>ctx.result('read_forward',id,{text:'旧转发'.repeat(600)},0,[{type:'text',text:'转发图片 '+id},{type:'image_url',image_url:{url:'data:image/png;base64,AA=='}}]);
 const one=make('forward-one'),two=make('forward-two');
 for(const round of [0,4,5]){
  const highWater:ChatMessage={role:'system',content:' x'.repeat(48_000)};
  ctx.compact(round,[highWater,one,two]);
  for(const [m,id] of [[one,'forward-one'],[two,'forward-two']] as const){
   assert.equal(m.role,'tool');assert.equal(m.tool_call_id,id);assert.ok(Array.isArray(m.content));
   assert.ok(m.content.some(p=>p.type==='text'&&p.text.includes('转发图片 '+id)));
   assert.equal(m.content.filter(p=>p.type==='image_url').length,round<=4?1:0);
   const data=JSON.parse((m.content[0] as {text:string}).text);assert.ok(round<=4?data.text:data.resultId===id);
  }
 }
});

test('QQ retains cache usage after a protocol repair fails without charging earlier calls twice',async()=>{
 const f=fixture({bufferMs:10000}),transport=new MockTransport();let calls=0;
 const provider:Model={kind:'fixture',async complete(){
  if(++calls===1)return {text:'<｜｜DSML｜｜ invoke name="reply">',usage:{input:30,output:5,cachedInput:10,uncachedInput:20}};
  throw new ModelResponseError('DEEPSEEK_INVALID_TOOL_CALL',{input:40,output:10,cachedInput:20,uncachedInput:20},{issues:['bad JSON']});
 }};
 const bot=new Bot(f.root,f.cfg,f.store,f.ledger,new BudgetedModel(provider,f.ledger,f.cfg),new Tasks(f.root,f.store,f.ledger,f.cfg,new MockTaskRunner()),new SearchService(new MockSearchProvider(),f.ledger,f.cfg),new MockImageProvider(),transport);
 try{
  await bot.receive(message('你好'));await bot.flush();assert.equal(calls,2);assert.equal(f.ledger.value('tokens'),85);
  const filename=fs.readdirSync(f.root+'/runtime/logs/qq')[0],log=JSON.parse(fs.readFileSync(f.root+'/runtime/logs/qq/'+filename,'utf8'));
  assert.equal(log.state,'failed');const usage=log.trace.filter((e:any)=>e.usage).map((e:any)=>e.usage);assert.equal(usage.length,2);assert.equal(usage[1].cachedInput,20);
 }finally{await bot.stop();f.cleanup();}
});
