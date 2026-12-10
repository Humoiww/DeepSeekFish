import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import fs from 'node:fs';
import {createServer} from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {Bot} from '../src/agent/bot.js';
import {BudgetedModel} from '../src/agent/model.js';
import {PromptNumberGuard} from '../src/agent/prompt-numbers.js';
import {BilibiliVideoService} from '../src/bilibili/video-service.js';
import {BilibiliVideoStore} from '../src/bilibili/video-store.js';
import {bilibiliVideoTools} from '../src/bilibili/video-tools.js';
import {MockTaskRunner} from '../src/codex/runner.js';
import {Tasks} from '../src/codex/tasks.js';
import {createAgyBridge} from '../src/development/agy-bridge-server.js';
import {allowedBridgePath,allowedSitePath} from '../src/development/agy-bridge-types.js';
import {AgyClient} from '../src/development/agy-client.js';
import {developmentInbox} from '../src/development/bridge-view.js';
import {files,revision} from '../src/development/workspace.js';
import {MockImageProvider} from '../src/image/provider.js';
import {safePath} from '../src/paths.js';
import {MockTransport} from '../src/qq/adapter.js';
import {normalizeOneBot} from '../src/qq/onebot.js';
import {MockSearchProvider,SearchService} from '../src/search/provider.js';
import {SingingService} from '../src/singing/service.js';
import {singingTools} from '../src/singing/tools.js';
import {redact} from '../src/storage/db.js';
import type {ChatMessage,Model} from '../src/types.js';
import {WindowsWorkspaceClient} from '../src/windows-workspace/client.js';
import {workspaceTools} from '../src/windows-workspace/tools.js';
import {fixture} from './helpers.js';

test('private accounts and credentials cannot leak, and paths stay inside their root',t=>{
  const f=fixture();
  t.after(f.cleanup);
  const guard=new PromptNumberGuard([{role:'system',content:'{"replyTo":"99887766"}'}],f.store,true,['22334455']);
  for(const text of ['QQ 99887766','QQ ９９８８７７６６','QQ 22334455']){
    assert.throws(()=>guard.text(text),{code:'PROMPT_NUMBER_BLOCKED'});
    assert.throws(()=>guard.publication('publish_tieba',{content:text}),{code:'PROMPT_NUMBER_BLOCKED'});
  }
  assert.doesNotThrow(()=>guard.text('Public reference 12345001'));

  const cleaned=redact('sk-example-test123 Bearer fake-bearer api_key=fake-key access_token=fake-token password=fake-pass keep-me');
  for(const secret of ['sk-example-test123','fake-bearer','fake-key','fake-token','fake-pass']){
    assert.ok(!cleaned.includes(secret),secret);
  }
  assert.ok(cleaned.includes('keep-me'));

  assert.equal(safePath(f.root,'runtime/data/report.json'),path.join(f.root,'runtime/data/report.json'));
  for(const input of ['../other','runtime/../../other','/etc/passwd','C:/Users/test','a\\b','data:stream']){
    assert.throws(()=>safePath(f.root,input),{code:'PATH_TRAVERSAL'});
  }
  fs.symlinkSync(path.dirname(f.root),path.join(f.root,'link'),'dir');
  assert.throws(()=>safePath(f.root,'link/outside.txt'),{code:'PATH_LINK_REJECTED'});
});

test('QQ wake rules, owner-only tools and private recall scopes hold at the execution boundary',async t=>{
  const owner='20002',other='30003',group='123456',self='10001';
  const f=fixture({qqTransport:'onebot',admins:[owner],groups:[group],privateUsers:[owner,other],
    bufferMs:10000,groupChatSearch:true,search:false,names:['肥鱼']});
  const transport=new MockTransport();
  const ownerOnly=[...workspaceTools,...bilibiliVideoTools,...singingTools].map(tool=>tool.function.name);
  const forbidden=['request_development',...ownerOnly];
  const secret='private-recall-fixture';
  const toolCall=(name:string,args:object)=>({id:randomUUID(),type:'function' as const,function:{name,arguments:JSON.stringify(args)}});
  const usage={input:10,output:10};
  let mode:'group'|'other'|'owner'='group',calls=0;
  let offered:string[]=[];
  let receipts:ChatMessage[]=[];
  const provider:Model={kind:'fixture',async complete(messages,_max,options){
    calls++;
    const results=messages.filter(item=>item.role==='tool');
    if(results.length){
      receipts=results;
      return {text:'',usage,tool_calls:[toolCall('reply',{text:'OK'})]};
    }
    offered=options?.tools?.map(tool=>tool.function.name)??[];
    if(mode==='group')return {text:'',usage,tool_calls:forbidden.map(name=>toolCall(name,{}))};
    if(mode==='other')return {text:'',usage,tool_calls:[toolCall('recall_chat',{conversation:'private:'+owner,messageId:'private-history'})]};
    return {text:'',usage,tool_calls:[toolCall('reply',{text:'OK'})]};
  }};
  const bot=new Bot(f.root,f.cfg,f.store,f.ledger,new BudgetedModel(provider,f.ledger,f.cfg),
    new Tasks(f.root,f.store,f.ledger,f.cfg,new MockTaskRunner()),
    new SearchService(new MockSearchProvider(),f.ledger,f.cfg),new MockImageProvider(),transport);
  t.after(async()=>{try{await bot.stop();}finally{f.cleanup();}});
  fs.mkdirSync(path.join(f.root,'config'),{recursive:true});
  fs.writeFileSync(path.join(f.root,'config/development-owner'),owner);
  const windows=new WindowsWorkspaceClient(path.join(f.root,'absent.sock'));
  bot.windowsWorkspace={client:windows,owner:()=>owner};
  bot.bilibiliVideos=new BilibiliVideoService(new BilibiliVideoStore(f.store),windows);
  bot.singing=new SingingService(f.root,f.store,windows,transport);
  bot.memory.record({id:'private-history',conversation:'private:'+owner,actor:owner,role:'user',text:secret,at:Date.now()});
  let incoming=0;
  const receive=(user:string,kind:'ordinary'|'mention'|'private')=>{
    const text={type:'text',data:{text:'Neon，查看源码'}};
    const mention={type:'at',data:{qq:self}};
    const message=normalizeOneBot({
      post_type:'message',message_type:kind==='private'?'private':'group',self_id:self,
      user_id:user,group_id:group,message_id:++incoming,time:Math.floor(Date.now()/1000),
      message:kind==='mention'?[mention,text]:[text],
    },self);
    assert.ok(message);
    return bot.receive(message);
  };

  await receive(owner,'ordinary');
  await bot.flush();
  assert.equal(calls,0);
  assert.equal(f.ledger.value('tokens'),0);

  await receive(other,'mention');
  await bot.flush();
  for(const name of forbidden)assert.ok(!offered.includes(name),name);
  assert.equal(receipts.length,forbidden.length);
  for(const result of receipts)assert.equal(JSON.parse(String(result.content)).error,'TOOL_NOT_ALLOWED');
  assert.equal(fs.existsSync(path.join(f.root,developmentInbox)),false);

  mode='other';receipts=[];
  await receive(other,'private');
  await bot.flush();
  for(const name of forbidden)assert.ok(!offered.includes(name),name);
  assert.equal(receipts.length,1);
  assert.equal(JSON.parse(String(receipts[0].content)).error,'CONVERSATION_NOT_ALLOWED');
  assert.ok(!JSON.stringify(receipts).includes(secret));

  mode='owner';
  await receive(owner,'private');
  await bot.flush();
  for(const name of forbidden)assert.ok(offered.includes(name),name);
});

test('Neon can read its allowed files without gaining access to protected paths or host sockets',async t=>{
  assert.ok(allowedBridgePath('src/agent/bot.ts'));
  for(const name of ['src/development/worker.ts','src/../private.txt','/etc/passwd','runtime/data/private.json']){
    assert.equal(allowedBridgePath(name),false,name);
  }
  assert.ok(allowedSitePath('public/index.html'));
  for(const name of ['src/development/worker.ts','public/../index.html','public/.env','public/package.json','/public/index.html']){
    assert.equal(allowedSitePath(name),false,name);
  }

  const root=fs.mkdtempSync(path.join(os.tmpdir(),'fish-core-neon-'));
  const checkout=path.join(root,'app');
  const file=path.join(checkout,'src','example.ts');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,'fixture source');
  const socket=path.join(root,'codex.sock');
  const host=createServer();
  const called:{settings?:{agentMode:string;permissions:{allow:string[];ask:string[];deny:string[]}}}={};
  const output=JSON.stringify({conversation_id:'core-safety',response:{decision:'reply_only',replyToFeiyu:'OK'}});
  const probe=`
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    const [file,socket,output]=process.argv.slice(1);
    assert.equal(fs.readFileSync(file,'utf8'),'fixture source');
    assert.throws(()=>fs.writeFileSync(file,'changed'),{code:'EROFS'});
    assert.throws(()=>fs.statSync(socket),{code:'ENOENT'});
    assert.equal(process.env.SSH_AUTH_SOCK,undefined);
    assert.equal(process.env.FISH_WINDOWS_DEV_SOCKET,'/run/windows-dev-unavailable.sock');
    console.log(output);
  `;
  const bridge=createAgyBridge({appRoot:checkout,stateDir:path.join(root,'state'),agyBin:'/fixture/agy',codexSocket:socket,
    windowsDevSocket:path.join(root,'absent.sock'),effort:'low',stageTimeout:5000,codexTimeout:5000,maxRetries:0},invocation=>{
    assert.equal(invocation.kind,'agy');
    assert.equal(invocation.command,'/usr/bin/bwrap');
    const boundary=invocation.args.indexOf('--');
    assert.ok(boundary>0);
    const cli=invocation.args.slice(boundary+1);
    assert.ok(cli.includes('--settings'));
    assert.ok(!cli.includes('--dangerously-skip-permissions'));
    called.settings=JSON.parse(cli[cli.indexOf('--settings')+1]);
    return {...invocation,args:[...invocation.args.slice(0,boundary+1),process.execPath,'--input-type=module','-e',probe,file,socket,output],
      env:{...invocation.env,SSH_AUTH_SOCK:socket}};
  });
  t.after(async()=>{
    await Promise.all([host,bridge].filter(server=>server.listening)
      .map(server=>new Promise<void>(resolve=>server.close(()=>resolve()))));
    fs.rmSync(root,{recursive:true,force:true});
  });
  host.listen(socket);
  const api=path.join(root,'agy.sock');
  bridge.listen(api);
  await Promise.all([once(host,'listening'),once(bridge,'listening')]);
  assert.ok(fs.statSync(socket).isSocket());
  const response=await new AgyClient(api).turn({
    taskId:randomUUID(),mode:'development',brief:'Read fixture',ownerMessage:'Read fixture',
    installedRevision:revision(files(checkout)),
  },AbortSignal.timeout(8000));
  assert.equal(response.outcome,'reply_only');
  const settings=called.settings;
  assert.ok(settings);
  assert.equal(settings.agentMode,'plan');
  assert.deepEqual(settings.permissions.allow,['command(*)','read_file(*)']);
  assert.deepEqual(settings.permissions.ask,[]);
  for(const name of [
    path.join(checkout,'config/local.json'),path.join(checkout,'runtime/data/webui-secrets.json'),
    path.join(checkout,'runtime/data/onebot-credentials.json'),path.join(os.homedir(),'.ssh'),'/proc',
  ])assert.ok(settings.permissions.deny.includes('read_file('+name+')'),name);
});
