import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import fs from 'node:fs';
import {createServer as createHttpServer} from 'node:http';
import {createRequire} from 'node:module';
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
import {linuxExecutable,nativeDaemonSpec} from '../src/codex/platform.js';
import {astraProcess} from '../src/development/agy-codex.js';
import {bridgeText} from '../src/development/bridge-records.js';
import {Tasks} from '../src/codex/tasks.js';
import {createAgyBridge} from '../src/development/agy-bridge-server.js';
import {allowedBridgePath,allowedSitePath} from '../src/development/agy-bridge-types.js';
import {developmentIntent,namedDeveloper} from '../src/development/intake.js';
import {Jobs} from '../src/development/jobs.js';
import {reportDevelopmentNotices} from '../src/development/notices.js';
import {AgyClient,decodeAgyChanges} from '../src/development/agy-client.js';
import {developmentDashboard,developmentInbox,processNeonConfigTest,processNeonConfigUpdate,processNeonModels,
 requestNeonConfigTest,requestNeonConfigUpdate,requestNeonModels} from '../src/development/bridge-view.js';
import {BridgeSync} from '../src/development/bridge-sync.js';
import {files,revision,hash} from '../src/development/workspace.js';
import {MockImageProvider} from '../src/image/provider.js';
import {safePath} from '../src/paths.js';
import {MockTransport} from '../src/qq/adapter.js';
import {normalizeOneBot} from '../src/qq/onebot.js';
import {MockSearchProvider,SearchService} from '../src/search/provider.js';
import {SingingService} from '../src/singing/service.js';
import {singingTools} from '../src/singing/tools.js';
import {redact} from '../src/storage/db.js';
import type {ChatMessage,Model} from '../src/types.js';
import {CodexQuotaMonitor,AppServerQuotaReader} from '../src/codex/quota.js';
import {startQQImageBroker} from '../src/qq/image-broker.js';
import {QQMedia} from '../src/qq/media.js';
import {QQImageLibrary} from '../src/qq/image-library.js';
import {recentWorks,workMetadata} from '../src/qq/works.js';
import {beginWorkLookup,recordImageDelivery} from '../src/qq/work-lookup.js';
import {updateKnowledge,knowledgeSnapshot} from '../src/memory/knowledge.js';
import {codexVisionPrompt} from '../src/character.js';
import {saveVisionCache,visionPromptHash} from '../src/image/codex-vision.js';
import {QQImageClient} from '../src/qq/image-client.js';
import {devOwner,imageReadArgs} from '../src/windows-workspace/dev-protocol.js';
import {WorkspaceQueue} from '../src/windows-workspace/queue.js';
import {queueOutputAccess} from '../src/windows-workspace/output-access.js';
import {WindowsWorkspaceClient} from '../src/windows-workspace/client.js';
import {workspaceTools} from '../src/windows-workspace/tools.js';
import {fixture} from './helpers.js';
const geminiKey='AIza'+'Q'.repeat(35);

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
  assert.equal(redact(geminiKey),'[REDACTED]');

  assert.equal(safePath(f.root,'runtime/data/report.json'),path.join(f.root,'runtime/data/report.json'));
  for(const input of ['../other','runtime/../../other','/etc/passwd','C:/Users/test','a\\b','data:stream']){
    assert.throws(()=>safePath(f.root,input),{code:'PATH_TRAVERSAL'});
  }
  fs.symlinkSync(path.dirname(f.root),path.join(f.root,'link'),'dir');
  assert.throws(()=>safePath(f.root,'link/outside.txt'),{code:'PATH_LINK_REJECTED'});

  const secretMarker=randomUUID();
  const queue=new WorkspaceQueue(':memory:');
  try{
    const original=queue.submit(devOwner,randomUUID(),'dev.gpu_run',{program:'python',args:['-c',secretMarker]});
    const job=queue.claim(['dev.gpu_run'])!;
    const receipt=queue.complete(original,job.leaseToken,{ok:true,exitCode:0,tail:secretMarker});
    const checkId=queueOutputAccess(queue,receipt);
    assert.ok(checkId);
    assert.equal(queueOutputAccess(queue,receipt),checkId);
    const followUp=queue.claim(['dev.exec'])!;
    assert.equal(followUp.jobId,checkId);
    assert.ok(!JSON.stringify(followUp.args).includes(secretMarker));
    const checked=queue.complete(checkId,followUp.leaseToken,{ok:true,exitCode:0});
    assert.equal(queueOutputAccess(queue,checked),undefined);
    assert.equal(queueOutputAccess(queue,{...receipt,jobId:randomUUID(),result:{ok:false}}),undefined);
    assert.equal(queue.claim(['dev.exec']),null);
    const pendingKey=randomUUID();
    const queued=queue.submit(devOwner,pendingKey,'dev.exec',{program:'python',args:[]});
    assert.equal(queue.devJobId(devOwner,pendingKey),queued);
    assert.throws(()=>queue.devJobId('other',pendingKey));
    queue.submit(devOwner,randomUUID(),'dev.cancel',{targetJobId:queued});
    assert.equal(queue.devReceipt(devOwner,queued,true).result?.cancelled,true);
    assert.equal(queue.claim(['dev.exec']),null);
  }finally{queue.close();}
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
  const receive=(user:string,kind:'ordinary'|'mention'|'private',body='Neon，查看源码')=>{
    const text={type:'text',data:{text:body}};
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

  await receive(other,'mention','找 Astra 龙姐');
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
  await receive(owner,'private','确认一下astra龙姐在不在');
  await bot.flush();
  assert.ok(offered.includes('request_development'));
  assert.equal(namedDeveloper('Sol'),undefined);
  assert.equal(namedDeveloper('ASTRA 帮忙核查 Neon'), 'astra');
  assert.equal(namedDeveloper('龙姐在吗'),undefined);
  await receive(owner,'private','龙姐在吗');
  await bot.flush();
  assert.ok(!offered.includes('request_development'));
  assert.throws(()=>developmentIntent({target:'sol',brief:'query'}));

  assert.throws(()=>developmentIntent({target:'astra',brief:'test',access:'windows'},'Neon'));
  const jobs=new Jobs(f.root);
  try{
    const enqueue=(text:string,access='discuss')=>{
      const source=randomUUID(),at=Date.now();
      jobs.record({source,at,messageId:source,text});
      jobs.request(source,at,developmentIntent({brief:'query',target:'neon',access},text));
      return source;
    };
    const rejected=enqueue('Astra Windows','windows');
    assert.equal(jobs.pending(),undefined);
    jobs.db.prepare('DELETE FROM notices WHERE id=?').run('source:'+rejected);
    const astra=enqueue('Astra'),neon=enqueue('Neon'),edit=enqueue('Astra修复','implement');
    const job=jobs.createPending(owner,jobs.pending()!,'agy');
    assert.equal(job.target,'astra');
    assert.deepEqual(job.requests.map(r=>r.source),[astra]);
    assert.equal(jobs.pending('send',job),undefined);
    assert.equal(jobs.pending('send')?.source,neon);
    assert.throws(()=>jobs.acceptSteer(job,edit,randomUUID()));
    jobs.cancelMessages(Date.now(),'astra');
    assert.equal(jobs.pending('send')?.source,neon);
    jobs.finish(job,'done','','ok',j=>{j.codexText='fixture';});
    jobs.db.prepare('UPDATE notices SET spoken=? WHERE id=?').run('done','terminal:'+job.id);
    const sent:string[]=[];
    const delivery={db:jobs.db,shared:f.store,owner,privacy:()=>new PromptNumberGuard([],f.store),
      transport:{send:async(_m:unknown,text:string)=>{sent.push(text);return {messageId:String(sent.length)};},privateTextReceipt:async()=>false}};
    await reportDevelopmentNotices(delivery);
    await reportDevelopmentNotices(delivery);
    assert.equal(sent.length,2);
    assert.ok(sent[0].includes('fixture')&&!sent[0].includes('Neon'));
    assert.equal(sent[1],'done');
  }finally{jobs.db.close();}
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
  const authFile=path.join(checkout,'src/auth.json'),secretMarker='fixture AUTH protected';
  fs.writeFileSync(authFile,secretMarker);
  const tracked=path.join(checkout,'src/tracked.ts');
  fs.writeFileSync(tracked,'old value');
  if(!fs.existsSync('/usr/bin/rg')){
    const root=path.dirname(fs.realpathSync(path.join(process.cwd(),'node_modules')));
    const codex=linuxExecutable(root),rg=path.join(path.dirname(path.dirname(codex)),'codex-path','rg');
    for(const source of [codex,rg]){
      const target=path.join(checkout,path.relative(root,source));
      fs.mkdirSync(path.dirname(target),{recursive:true});
      if(source===rg)fs.copyFileSync(source,target);
      else fs.writeFileSync(target,'');
    }
  }
  const git=(...args:string[])=>execFileSync('/usr/bin/git',['-c','user.name=Fixture','-c','user.email=fixture@example.invalid',...args],
    {cwd:checkout,stdio:['ignore','pipe','pipe']});
  git('init','--template=');
  git('add','src');
  git('commit','--quiet','--no-gpg-sign','-m','fixture baseline');
  fs.writeFileSync(authFile,secretMarker+' changed');
  fs.writeFileSync(tracked,'permitted diff\n');
  fs.writeFileSync(path.join(checkout,'src/visible.ts'),'fixture source '+geminiKey);
  const previousKey=process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY=geminiKey;
  t.after(()=>{if(previousKey===undefined)delete process.env.GEMINI_API_KEY;else process.env.GEMINI_API_KEY=previousKey;});
  const socket=path.join(root,'codex.sock');
  const host=createHttpServer();
  const require=createRequire(import.meta.url);
  const {WebSocketServer}=require('ws');
  fs.mkdirSync(path.join(checkout,'node_modules'),{recursive:true});
  fs.symlinkSync(path.dirname(require.resolve('ws')),path.join(checkout,'node_modules/ws'),'dir');
  const rpc=new WebSocketServer({server:host});
  let threadId:string=randomUUID(),writer:'active'|'idle'|undefined;
  const opened:string[]=[],lastTurnId=randomUUID(),forkId=randomUUID();
  let previousSandbox='readOnly',verifications=0;
  const launch=astraProcess(checkout);
  assert.deepEqual(launch.args,['app-server','--listen','stdio://']);
  assert.equal(launch.env.GEMINI_API_KEY,undefined);
  assert.equal(bridgeText('whalechan-reference-a51ecb5d38c4eaa5.png'),'whalechan-reference-a51ecb5d38c4eaa5.png');
  const steps:{tool:string;args:object;fail?:boolean;foreign?:boolean;receipt?:'rejected'|'wrong'|'missing'|'recover'}[]=[];
  let stale=false,winCalls=0,windowsTurn=false,previewSeen=false,serial=0;
  let previewPaths:string[]=[],replaceFrame=false;
  const stats:string[]=[];
  let missedEnd='',missedAnswer:any,dropEnd=false,dropAnswer=false;
  let missingItem:any,readbacks=0,dropSubmit=false,dropStatus=false,submissions=0;
  let dropBridge:(()=>void)|undefined,releaseGpu:(()=>void)|undefined;
  const submittedKeys=new Map<string,string>();
  const runStep={tool:'windows_run',args:{program:'python',args:['-c','print(1)']}};
  const finishStep={tool:'',args:{}};
  let advance:(result?:any)=>void=()=>{};
  const receipts=new Map<string,any>();
  rpc.on('connection',(ws:import('node:events').EventEmitter&{send:(s:string)=>void})=>ws.on('message',(data:Buffer)=>{
    const {method,id,params,result}=JSON.parse(String(data));
    if(!method&&String(id).startsWith('tool-')){advance(result);return;}
    const ok=(result:unknown)=>ws.send(JSON.stringify({id,result}));
    if(method==='initialize')ok({});
    if(method==='account/read')ok({account:{type:'chatgpt'}});
    if(method==='thread/read'){
      assert.equal(params.threadId,threadId);
      assert.equal(params.includeTurns,false);
      ok({thread:{id:threadId,cwd:checkout,status:{type:writer}}});
    }
    if(method==='thread/items/read'){
      assert.equal(params.threadId,threadId);
      readbacks++;
      const found=missingItem&&params.turnId===missingItem.turnId&&params.itemIds[0]===missingItem.item.id;
      ok({data:found?[missingItem]:[]});
    }
    if(method==='thread/items/list'){
      assert.equal(params.threadId,threadId);
      assert.equal(params.turnId,missedAnswer.turnId);
      ok({data:[{...missedAnswer,turnId:randomUUID(),item:{...missedAnswer.item,text:'other turn'}},missedAnswer]});
    }
    if(method==='thread/turns/list'){
      assert.equal(params.itemsView,'notLoaded');
      ok({data:[{id:missedEnd||lastTurnId,status:'completed'}]});
    }
    if(method==='thread/resume'&&writer){
      ws.send(JSON.stringify({id,error:{code:-32000,message:'thread '+threadId+' already has an active writer'}}));
      return;
    }
    if(method==='thread/fork'){
      assert.equal(writer,'idle');
      assert.equal(params.lastTurnId,lastTurnId);
      assert.equal(params.threadId,threadId);
      assert.equal(params.deferGoalContinuation,true);
      const fork=forkId;
      ok({thread:{id:fork,forkedFromId:threadId,cwd:checkout,status:{type:'idle'}},model:params.model,
        sandbox:{type:'readOnly',networkAccess:false},approvalPolicy:params.approvalPolicy,approvalsReviewer:params.approvalsReviewer});
      // The shared daemon still owns the parent while the child is being verified.
      opened.push(method);
    }
    if(method==='thread/start'||method==='thread/resume'){
      assert.equal(params.model,'gpt-6.3-astra');
      assert.equal(params.sandbox,opened.length===1?'workspace-write':'read-only');
      assert.equal(params.approvalPolicy,'never');
      if(method==='thread/start'){
        assert.equal(params.ephemeral,false);
        assert.ok(params.dynamicTools.some((t:any)=>t.name==='windows_view_image'&&t.type==='function'));
      }
      else assert.equal(params.threadId,threadId);
      opened.push(method);
      ok({thread:{id:threadId,cwd:checkout},model:params.model,sandbox:{type:previousSandbox,networkAccess:false},
        approvalPolicy:params.approvalPolicy,approvalsReviewer:params.approvalsReviewer});
    }
    if(method==='turn/start'){
      if(writer==='idle')threadId=forkId;
      assert.equal(params.sandboxPolicy.type,opened.length===2?'workspaceWrite':'readOnly');
      previousSandbox=params.sandboxPolicy.type;
      if(previousSandbox==='workspaceWrite')fs.writeFileSync(path.join(checkout,'src/added.ts'),'export {};');
      assert.equal(params.sandboxPolicy.networkAccess,false);
      const allowed=windowsTurn;
      windowsTurn=false;
      assert.equal(Boolean(params.outputSchema),allowed);
      const context=params.additionalContext.deepseekfish;
      assert.equal(context.kind,'application');
      assert.equal(context.value.includes('InkFishWorkspace'),allowed);
      if(allowed)assert.ok(params.outputSchema.required.includes('previewPaths'));
      const text=allowed?JSON.stringify({status:'done',reply:'done',previewPaths}):'fixture answer';
      const turn={id:randomUUID(),status:'completed',items:[{type:'agentMessage',phase:'final_answer',text}]};
      ok({turn});
      let pending:typeof steps[number]|undefined;
      advance=result=>{
        if(pending){
          assert.equal(result.success,!pending.fail,JSON.stringify(result).slice(0,200));
          if(pending.tool==='windows_view_image'&&!pending.fail)previewSeen=result.contentItems.some((c:any)=>
            c.type==='inputImage'&&c.imageUrl.startsWith('data:image/jpeg;base64,'));
        }
        if(pending?.tool==='windows_view_image'&&result.success&&pending.receipt!=='missing'){
          const rejected=pending.receipt==='rejected';
          const contentItems=rejected?[{type:'inputText',text:'Unsupported dynamic tool namespace: null'}]:
            pending.receipt==='wrong'?[{type:'inputImage',imageUrl:'data:image/jpeg;base64,AAAA'}]:result.contentItems;
          const row={threadId,turnId:turn.id,item:{id:'tool-'+serial,type:'dynamicToolCall',status:rejected?'failed':'completed',
            success:!rejected,tool:pending.tool,contentItems}};
          if(pending.receipt==='recover')missingItem=row;
          else ws.send(JSON.stringify({method:'item/completed',params:row}));
          releaseGpu?.();
        }
        pending=steps.shift();
        if(!pending?.tool){
          if(dropEnd){
            missedEnd=turn.id;
            ws.send(JSON.stringify({method:'item/completed',params:{threadId,turnId:turn.id,item:turn.items[0]}}));
            return;
          }
          if(dropAnswer)missedAnswer={turnId:turn.id,item:turn.items.pop()};
          ws.send(JSON.stringify({method:'turn/completed',params:{threadId,turn}}));
          return;
        }
        const callId='tool-'+(++serial);
        ws.send(JSON.stringify({id:callId,method:'item/tool/call',params:{threadId,turnId:pending.foreign?randomUUID():turn.id,
          tool:pending.tool,arguments:pending.args,callId}}));
      };
      advance();
    }
  }));
  let agyQuota=false,geminiStage=0,commands=0;
  const temporaryKey='AIza'+'T'.repeat(35);
  const keys:string[]=[];
  const thinkingLevels:string[]=[];
  let wireEvidence:unknown,gitEvidence:unknown;
  const google=createHttpServer(async(req,res)=>{
    const bytes:Buffer[]=[];
    for await(const part of req)bytes.push(part);
    const key=String(req.headers['x-goog-api-key']);
    keys.push(key);
    if(req.method==='GET'&&req.url==='/v1beta/models?pageSize=100'){
      res.end(JSON.stringify({models:[
        {name:'models/gemini-4-neon',displayName:'Neon '+key,supportedGenerationMethods:['generateContent']},
        {name:'models/embedding',displayName:'Embedding',supportedGenerationMethods:['embedContent']},
      ]}));
      return;
    }
    const input=JSON.parse(Buffer.concat(bytes).toString());
    thinkingLevels.push(input.generationConfig.thinkingConfig?.thinkingLevel);
    const call=(name:string,args:object)=>({functionCall:{name,args}});
    const sent=Array.isArray(input.contents)?input.contents.at(-1):undefined;
    let parts:object[];
    if(req.url==='/v1beta/models/gemini-4-retired:generateContent'){
      res.statusCode=404;
      res.end(JSON.stringify({error:{message:'Model retired for '+key+' '+ 'z'.repeat(290)}}));
      return;
    }
    if(req.url!=='/v1beta/models/gemini-4-neon:generateContent'){res.statusCode=404;res.end();return;}
    if(input.generationConfig.maxOutputTokens===64)parts=[{text:temporaryKey}];
    else if(++geminiStage===1)parts=[
      call('read_file',{path:'src/auth.json'}),call('read_file',{path:'src/../outside.txt'}),
      call('run_command',{command:'cat src/example.ts; uname'}),
      call('run_command',{command:'cat src/example.ts'}),call('read_file',{path:'src/example.ts',startLine:1}),
      call('run_command',{command:'rg -ni -C 1 "fixture (source|AUTH)" src/'}),
    ];
    else if(geminiStage===2){
      wireEvidence=sent?.parts;
      parts=['git status -sb','git diff','git log -n 1','find src -maxdepth 2 -type f','ls -lt src','find src -delete']
        .map(command=>call('run_command',{command}));
    }else if(geminiStage===3){
      gitEvidence=sent?.parts;
      parts=[call('submit_triage',{decision:'approve',replyToFeiyu:'invalid'})];
    }else parts=[{text:'\x60\x60\x60json\n'+JSON.stringify({decision:'reply_only',replyToFeiyu:'OK '+geminiKey})+'\n\x60\x60\x60'}];
    res.end(JSON.stringify({candidates:[{content:{role:'model',parts}}]}));
  });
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
  const png=await require('sharp')({create:{width:16,height:32,channels:3,background:'white'}}).png().toBuffer();
  let lostKey:string|undefined,reads=0;
  const windows=createHttpServer(async(req,res)=>{
    const send=(value:unknown)=>res.end(JSON.stringify(value));
    if(req.url==='/v1/status'){send({ok:true,workerOnline:true});return;}
    const parts:Buffer[]=[];
    for await(const chunk of req)parts.push(chunk);
    const data=JSON.parse(Buffer.concat(parts).toString());
    if(req.url==='/v1/image-read'){
      const args=imageReadArgs(data.args);
      if(args.op==='read_chunk')reads++;
      if(!lostKey){lostKey=data.requestId;res.destroy();return;}
      if(lostKey!=='retried'){assert.equal(data.requestId,lostKey);lostKey='retried';}
      const result=args.op==='stat'?{ok:true,totalBytes:png.length,sha256:hash(png)}:
        {ok:true,byteOffset:0,dataBase64:(args.path==='bad.png'?Buffer.alloc(png.length):png).toString('base64')};
      send({workerOnline:true,status:'succeeded',result});return;
    }
    if(req.url==='/v1/dev/status'){
      const job=receipts.get(data.jobId??submittedKeys.get(data.requestId));
      if(dropStatus){dropStatus=false;res.destroy();return;}
      if(job.function==='dev.gpu_run'&&data.waitMs===8000)await new Promise<void>(resolve=>{releaseGpu=resolve;});
      if(job.function==='dev.exec')winCalls++;
      send(stale?{...job,createdAt:new Date(0).toISOString()}:job);
      return;
    }
    assert.equal(req.url,'/v1/dev/submit');
    assert.match(data.requestId,/^[a-f0-9]{64}$/);
    const jobId=randomUUID(),createdAt=new Date().toISOString();
    let result;
    if(data.function==='dev.exec'||data.function==='dev.gpu_run'){
      submissions++;
      winCalls++;
      dropBridge?.();dropBridge=undefined;
      assert.equal(data.args.program,'python');
      result={ok:true,exitCode:0,tail:'1'};
    }else if(data.function==='workspace.fs'){
      assert.equal(data.args.op,'write_text');
      assert.equal(data.args.path,'deliver.py');
      result={ok:true};
    }else{
      assert.equal(data.function,'dev.blob');
      assert.ok(['frame.png','eyes.png'].includes(data.args.path));
      if(data.args.op==='stat'){
        const changed=replaceFrame&&data.args.path==='frame.png'&&stats.includes('frame.png');
        stats.push(data.args.path);
        result={ok:true,totalBytes:png.length,sha256:hash(changed?'replaced':png)};
      }else result={ok:true,dataBase64:png.toString('base64')};
    }
    const job={ok:true,jobId,function:data.function,status:'succeeded',createdAt,finishedAt:createdAt,result};
    receipts.set(jobId,job);
    submittedKeys.set(data.requestId,jobId);
    if(data.function==='dev.gpu_run'){send({...job,status:'queued',finishedAt:undefined,result:undefined});return;}
    if(dropSubmit&&data.function==='dev.exec'){dropSubmit=false;res.destroy();return;}
    send(job);
  });
  const windowsSocket=path.join(root,'windows.sock');
  const bridge=createAgyBridge({appRoot:checkout,stateDir:path.join(root,'state'),agyBin:'/fixture/agy',codexSocket:socket,
    astraProcess:nativeDaemonSpec(checkout,socket),windowsDevSocket:windowsSocket,effort:'low',stageTimeout:5000,codexTimeout:5000,maxRetries:0},invocation=>{
    assert.equal(invocation.env.GEMINI_API_KEY,undefined);
    assert.ok(!JSON.stringify(invocation.env).includes(geminiKey));
    if(invocation.kind==='verify'){
      verifications++;
      return {...invocation,command:process.execPath,args:['-e','process.exit(0)']};
    }
    if(invocation.kind==='gemini_read'){
      commands++;
      assert.equal(invocation.command,'/usr/bin/bwrap');
      assert.ok(invocation.args.includes('--unshare-net'));
      return invocation;
    }
    assert.equal(invocation.kind,'agy');
    assert.equal(invocation.command,'/usr/bin/bwrap');
    const boundary=invocation.args.indexOf('--');
    assert.ok(boundary>0);
    const cli=invocation.args.slice(boundary+1);
    assert.ok(cli.includes('--settings'));
    assert.ok(!cli.includes('--dangerously-skip-permissions'));
    called.settings=JSON.parse(cli[cli.indexOf('--settings')+1]);
    const script=agyQuota?'console.error("RESOURCE_EXHAUSTED");process.exitCode=1':probe;
    return {...invocation,args:[...invocation.args.slice(0,boundary+1),process.execPath,'--input-type=module','-e',script,file,socket,output],
      env:{...invocation.env,SSH_AUTH_SOCK:socket}};
  });
  t.after(async()=>{
    await Promise.all([host,bridge,google,windows].filter(server=>server.listening)
      .map(server=>new Promise<void>(resolve=>server.close(()=>resolve()))));
    fs.rmSync(root,{recursive:true,force:true});
  });
  windows.listen(windowsSocket);
  host.listen(socket);
  const api=path.join(root,'agy.sock');
  bridge.listen(api);
  google.listen(0,'127.0.0.1');
  await Promise.all([once(windows,'listening'),once(host,'listening'),once(bridge,'listening'),once(google,'listening')]);
  assert.ok(fs.statSync(socket).isSocket());
  const client=new AgyClient(api);
  const turn=()=>client.turn({
    taskId:randomUUID(),mode:'development',brief:'Read fixture',ownerMessage:'Read fixture',
    installedRevision:revision(files(checkout)),
  },AbortSignal.timeout(8000));
  assert.equal((await turn()).outcome,'reply_only');
  const settings=called.settings;
  assert.ok(settings);
  assert.equal(settings.agentMode,'plan');
  assert.deepEqual(settings.permissions.allow,['command(*)','read_file(*)']);
  assert.deepEqual(settings.permissions.ask,[]);
  for(const name of [
    path.join(checkout,'config/local.json'),path.join(checkout,'runtime/data/webui-secrets.json'),
    path.join(checkout,'runtime/data/onebot-credentials.json'),path.join(os.homedir(),'.ssh'),'/proc',
  ])assert.ok(settings.permissions.deny.includes('read_file('+name+')'),name);

  const listen=google.address();
  assert.ok(listen&&typeof listen!=='string');
  const geminiBaseUrl='http://localhost:'+listen.port+'/v1beta';
  const sync=new BridgeSync(checkout,client);
  assert.equal((await client.status()).backend?.provider,'agy');
  assert.equal((await client.status()).backend?.geminiModel,'gemini-4-neon');
  await assert.rejects(client.updateNeonConfig({geminiBaseUrl:'https://10.0.0.2/v1beta'}),{code:'DEV_AGY_GEMINI_URL_INVALID'});
  const saved=requestNeonConfigUpdate(checkout,{geminiBaseUrl,apiKey:geminiKey,fallbackToApi:true});
  const inbox=path.join(checkout,developmentInbox);
  await processNeonConfigUpdate(checkout,value=>{
    assert.ok(!fs.readdirSync(inbox).some(name=>name.startsWith('web-neon-config.json')));
    return client.updateNeonConfig(value);
  });
  const tested=requestNeonConfigTest(checkout,{apiKey:temporaryKey});
  await processNeonConfigTest(checkout,value=>{
    assert.ok(!fs.readdirSync(inbox).some(name=>name.startsWith('web-neon-config-test.json')));
    return client.testNeonConfig(value);
  });
  await sync.refreshStatus();
  const dashboard=developmentDashboard(checkout,undefined);
  assert.equal(dashboard.neonConfigReceipt?.id,saved.requestId);
  assert.equal(dashboard.neonTestReceipt?.id,tested.requestId);
  assert.equal(dashboard.neonTestReceipt?.test?.ok,true);
  assert.equal(dashboard.bridge?.backend?.apiKeyConfigured,true);
  assert.ok(!JSON.stringify(dashboard).includes(geminiKey));
  assert.ok(!JSON.stringify(dashboard).includes(temporaryKey));
  assert.equal(fs.statSync(path.join(root,'state/neon-private/neon-backend.json')).mode&0o777,0o600);

  const failed=requestNeonConfigTest(checkout,{geminiModel:'gemini-4-retired',apiKey:temporaryKey});
  await processNeonConfigTest(checkout,value=>client.testNeonConfig(value));
  const rejection=developmentDashboard(checkout,undefined).neonTestReceipt;
  assert.equal(rejection?.id,failed.requestId);
  assert.equal(rejection?.test?.error,'DEV_AGY_GEMINI_HTTP_404');
  assert.ok(rejection?.test?.errorDetail?.startsWith('Model retired for [REDACTED]'));
  assert.equal(rejection?.test?.errorDetail?.length,240);
  assert.ok(!JSON.stringify(rejection).includes(temporaryKey));
  const listed=requestNeonModels(checkout,{apiKey:temporaryKey});
  await processNeonModels(checkout,value=>{
    assert.ok(!fs.readdirSync(inbox).some(name=>name.startsWith('web-neon-models.json')));
    return client.listNeonModels(value);
  });
  const models=developmentDashboard(checkout,undefined).neonModelsReceipt;
  assert.equal(models?.id,listed.requestId);
  assert.deepEqual(models?.models?.models,[{id:'gemini-4-neon',displayName:'Neon [REDACTED]'}]);

  agyQuota=true;
  const fallback=await turn();
  assert.equal(fallback.outcome,'reply_only');
  assert.ok(!fallback.replyToFeiyu.includes(geminiKey));
  assert.deepEqual(keys,[temporaryKey,temporaryKey,temporaryKey,...Array(4).fill(geminiKey)]);
  assert.deepEqual(thinkingLevels,['LOW','LOW',...Array(4).fill('HIGH')]);
  assert.equal(commands,7);
  const toolEvidence=JSON.stringify(wireEvidence);
  assert.equal((toolEvidence.match(/DEV_AGY_GEMINI_PATH_DENIED/g)??[]).length,2);
  assert.ok(toolEvidence.includes('fixture source'));
  assert.ok(toolEvidence.includes('visible.ts'));
  assert.ok(!toolEvidence.includes(geminiKey));
  assert.ok(!toolEvidence.includes(secretMarker));
  const inspected=JSON.stringify(gitEvidence);
  assert.ok(inspected.includes('fixture baseline'));
  assert.ok(inspected.includes('permitted diff'));
  const inspectionResults=(gitEvidence as {functionResponse:{response:{text?:string;error?:string}}}[]).map(part=>part.functionResponse.response);
  assert.ok(inspectionResults.slice(0,5).every(result=>typeof result.text==='string'));
  assert.ok(inspected.includes('DEV_AGY_GEMINI_COMMAND_DENIED'));
  assert.ok(!inspected.includes('auth.json')&&!inspected.includes(secretMarker));
  const status=await client.status();
  assert.equal(status.backend?.provider,'agy');
  assert.ok(!JSON.stringify(status).includes(geminiKey));
  const record=await client.record('agy',fallback.taskId);
  assert.ok(record.steps.some(step=>step.title==='read_file'));
  assert.ok(record.steps.some(step=>step.text==='DEV_AGY_QUOTA_EXHAUSTED'));
  assert.ok(!JSON.stringify(record).includes(geminiKey));
  await client.updateNeonConfig({provider:'gemini_api',apiKey:''});
  assert.equal((await client.status()).mainConversation?.conversationId,fallback.conversationId);
  assert.equal((await turn()).outcome,'reply_only');
  const askAstra=(access:'discuss'|'implement'|'windows'='discuss',ownerMessage='astra')=>{
    windowsTurn=access==='windows';
    return client.turn({target:'astra',access,mode:'development',taskId:randomUUID(),brief:'query',
      ownerMessage,installedRevision:revision(files(checkout))},AbortSignal.timeout(8000));
  };
  steps.push({...runStep,fail:true});
  assert.equal((await askAstra()).outcome,'reply_only');
  assert.equal(verifications,0);
  const implemented=await askAstra('implement');
  assert.equal(implemented.codexSessionId,threadId);
  assert.equal(implemented.outcome,'approved');
  assert.deepEqual(implemented.changes.map(c=>c.name),['src/added.ts']);
  assert.equal(verifications,2);
  assert.equal((await askAstra()).codexSessionId,threadId);
  assert.equal(verifications,2);
  assert.deepEqual(opened,['thread/start','thread/resume','thread/resume']);
  assert.equal((await client.status()).astraThreadId,threadId);
  const previousNeon=(await client.status()).mainConversation;
  steps.push(finishStep);
  assert.equal((await askAstra('windows')).outcome,'escalated');
  steps.push({...runStep,foreign:true,fail:true},{tool:'windows_job',args:{jobId:randomUUID(),action:'cancel'},fail:true},
    {tool:'windows_view_image',args:{path:'../a.png'},fail:true},{...runStep,args:{...runStep.args,program:'cmd.exe'},fail:true});
  assert.equal((await askAstra('windows')).outcome,'escalated');
  assert.equal(winCalls,0);
  for(let i=0;i<13;i++)steps.push({...runStep,args:{...runStep.args,args:['-c','print('+i+')']}});
  steps.push(runStep,{tool:'windows_checkpoint',args:{note:'finished test'}},finishStep);
  const verified=await askAstra('windows');
  assert.equal(verified.codexSessionId,threadId);
  assert.equal(verified.outcome,'approved');
  assert.equal(verified.summary.windowsVerified,true);
  assert.deepEqual(decodeAgyChanges(verified,verified.taskId),[]);
  assert.throws(()=>decodeAgyChanges({...verified,changes:implemented.changes},verified.taskId));
  assert.equal(winCalls,26);
  stale=true;
  steps.push(runStep,finishStep);
  assert.equal((await askAstra('windows')).outcome,'escalated');
  assert.equal(winCalls,28);
  stale=false;
  const advisory=(result:Awaited<ReturnType<typeof askAstra>>)=>{
    assert.equal(result.outcome,'reply_only');
    assert.equal(result.summary.windowsVerified,false);
    assert.ok(result.replyToFeiyu.includes('done'));
    assert.deepEqual(decodeAgyChanges(result,result.taskId),[]);
    assert.throws(()=>decodeAgyChanges({...result,outcome:'approved'},result.taskId));
  };
  steps.push(runStep);
  advisory(await askAstra('windows','astra 渲染'));
  fs.mkdirSync(path.join(checkout,'assets/character'),{recursive:true});
  fs.copyFileSync('assets/character/whalechan-reference.png',path.join(checkout,'assets/character/whalechan-reference.png'));
  steps.push(runStep,{tool:'windows_view_image',args:{path:'frame.png'}});
  assert.equal((await askAstra('windows','astra 继续渲染')).outcome,'approved');
  assert.equal(previewSeen,true);
  const lastRunCalls=winCalls;
  for(const receipt of ['rejected','missing','wrong'] as const){
    steps.push({tool:'windows_view_image',args:{path:'frame.png'},receipt},{tool:'windows_checkpoint',args:{note:'probe'}});
    advisory(await askAstra('windows','astra 查看渲染图'));
    assert.equal((await client.status()).recentEvents?.some(e=>e.title==='Codex 已收到画面'),false);
  }
  assert.ok(!(JSON.stringify((await client.status()).recentEvents)).includes('base64'));
  assert.equal(verifications,2);
  assert.equal((await askAstra()).outcome,'reply_only');
  const parent=threadId,checkpoint=(id:string)=>path.join(root,'state','astra-windows-'+id+'.json');
  const original=fs.readFileSync(checkpoint(parent),'utf8');
  writer='active';
  assert.equal((await askAstra('windows')).outcome,'escalated');
  assert.equal((await client.status()).astraThreadId,parent);
  assert.ok(!opened.includes('thread/fork'));
  writer='idle';
  const next=await askAstra();
  assert.equal(next.outcome,'reply_only');
  assert.notEqual(next.codexSessionId,parent);
  threadId=next.codexSessionId!;
  assert.deepEqual(JSON.parse(fs.readFileSync(checkpoint(threadId),'utf8')),{...JSON.parse(original),threadId});
  assert.equal(fs.readFileSync(checkpoint(parent),'utf8'),original);
  writer=undefined;
  assert.equal((await askAstra()).codexSessionId,threadId);
  assert.equal(opened.filter(m=>m==='thread/fork').length,1);
  assert.equal(winCalls,lastRunCalls);
  // Review two frames, then package the Blender project. Recheck both pictures,
  // including the first one, after the script and the job have completed.
  const view=(path:string)=>({tool:'windows_view_image',args:{path}});
  const pack=[
    runStep,view('frame.png'),view('eyes.png'),
    {tool:'windows_file',args:{op:'write_text',path:'deliver.py',content:'print(1)'}},
    {tool:'windows_run',args:{program:'python',args:['deliver.py']}},
    {tool:'windows_checkpoint',args:{note:'packed'}}
  ];
  previewPaths=['frame.png','eyes.png'];
  stats.length=0;
  steps.push(...pack);
  const packed=await askAstra('windows','astra 检查渲染图并交付工程');
  assert.equal(packed.outcome,'approved');
  assert.equal(packed.summary.windowsVerified,true);
  assert.deepEqual(packed.windowsImages,previewPaths.map(path=>({path,sha256:hash(png)})));
  assert.throws(()=>decodeAgyChanges({...packed,windowsImages:[{path:'../bad.png',sha256:hash(png)}]},packed.taskId));
  for(const path of ['../escape.png','.dev-jobs/frame.png','credentials/key.png','out.blend','C:/frame.png'])
    assert.throws(()=>imageReadArgs({op:'stat',path}));
  assert.throws(()=>imageReadArgs({op:'write_start',path:'out.png',mode:'create',totalBytes:1,expectedSha256:hash(png)}));
  assert.throws(()=>imageReadArgs({op:'read_chunk',path:'out.png',byteOffset:0}));
  const gallery=fixture(),owner='20002',other='30003',priorSocket=process.env.FISH_WINDOWS_WORKSPACE_SOCKET;
  gallery.store.setMeta('settings',JSON.stringify({qqTransport:'onebot',admins:[owner],privateUsers:[owner,other],groups:['123456']}));
  gallery.store.setMeta('exploration:settings',JSON.stringify({owner}));
  const quota=new CodexQuotaMonitor(gallery.store,true,new AppServerQuotaReader(gallery.root));
  process.env.FISH_WINDOWS_WORKSPACE_SOCKET=windowsSocket;
  const broker=await startQQImageBroker(gallery.root,gallery.store,quota,true);
  try{
    const library=new QQImageClient(gallery.root),signal=AbortSignal.timeout(10000);
    const privateChat={user:owner,group:'private:'+owner,at:Date.now(),id:'1',text:'',mentioned:false,event:'ordinary' as const};
    await assert.rejects(library.importWorkspace(other,'frame.png',signal));
    await assert.rejects(library.importWorkspace(owner,'frame.png',signal,hash('changed')));
    await assert.rejects(library.importWorkspace(owner,'bad.png',signal));
    const [a,b]=await Promise.all(packed.windowsImages!.map(i=>library.importWorkspace(owner,i.path,signal,i.sha256)));
    assert.equal(a.ref,b.ref);
    assert.match(a.ref,/^M\d+$/);
    const transferred=reads;
    assert.equal((await library.importWorkspace(owner,'eyes.png',signal)).alreadyInLibrary,true);
    assert.equal(reads,transferred);
    gallery.store.db.prepare('UPDATE qq_media SET observed=0 WHERE id=?').run(a.id);
    assert.equal((await library.list(privateChat,'workspace')).total,1);
    assert.equal((await library.list({...privateChat,group:'123456'},'workspace')).total,0);
    await assert.rejects(library.view({...privateChat,user:other,group:'private:'+other},[a.ref]));
    assert.equal((await library.view(privateChat,[a.ref])).images[0].data,png.toString('base64'));
    assert.equal((await library.resolveFile(privateChat,a.ref)).id,a.id);
    const media=new QQMedia(gallery.root,gallery.store),catalog=new QQImageLibrary(gallery.root,gallery.store);
    const different=await require('sharp')({create:{width:12,height:12,channels:3,background:'blue'}}).png().toBuffer();
    const ref=await media.fromWorkspace(owner,different,'whalechan-reference.png');
    saveVisionCache(gallery.store,[{sha256:hash(png),description:'三维角色向镜头挥手。',cached:false}],visionPromptHash(codexVisionPrompt(gallery.root)));
    const query='把龙姐做的挥手图翻出来';
    const results=await library.list(privateChat,'workspace',0,signal,query);
    assert.deepEqual(results.images.map((r:any)=>r.ref),[a.ref]);
    assert.equal(results.images[0].work.creator,'Astra');
    assert.ok(!JSON.stringify(results).includes('三维角色'));
    assert.equal((await library.list(privateChat,'all',0,signal,'3D挥手')).images[0].ref,a.ref);
    assert.equal((await library.list({...privateChat,group:'123456'},'all',0,signal,query)).total,0);
    const recentWork=recentWorks(gallery.store.db,privateChat.group,gallery.root).find(item=>item.ref===a.ref);
    assert.ok(recentWork?.tags.includes('挥手')&&recentWork.tags.includes('3D'));
    assert.ok(!JSON.stringify(recentWork).includes('三维角色'));
    assert.equal(workMetadata('video-studio/projects/clip/out/storyboard.png',hash(png),'studio').type,'storyboard');
    const lookup=beginWorkLookup(gallery.store,catalog,{...privateChat,text:'把龙姐做的3D挥手图发我'},[])!;
    assert.equal(lookup.preview?.ref,a.ref);
    recordImageDelivery(gallery.store,privateChat.group,a.id);
    const corrected=beginWorkLookup(gallery.store,catalog,{...privateChat,text:'不是这张'},[])!;
    assert.deepEqual(corrected.context.previouslyDeclined,[a.ref]);
    assert.equal(corrected.preview,undefined);
    assert.equal((await library.resolveFile(privateChat,a.ref)).id,a.id);
    assert.equal((await library.resolveFile(privateChat,ref.ref)).id,ref.id);
    for(const text of ['不是这张，换个表情包','来个开心表情包','换一张','给我发个挥手表情','龙姐的挥手图真好看哈哈']){
      assert.equal(beginWorkLookup(gallery.store,catalog,{...privateChat,text},[]),undefined);
    }
    const collect=async(color:string,description:string)=>{
      const bytes=await require('sharp')({create:{width:12,height:12,channels:3,background:color}}).png().toBuffer();
      return media.collect(privateChat.group,'test-'+color,bytes,description,[]);
    };
    const both=await collect('red','开心又得意'),one=await collect('yellow','开心'),two=await collect('green','得意');
    const matches=media.browse(privateChat.group,'开心，得意 开心');
    assert.equal(matches.memes[0].id,both.id);
    assert.deepEqual(new Set(matches.memes.map(m=>m.id)),new Set([one.id,two.id,both.id]));
    assert.equal(media.browse(privateChat.group,'开心 得意',0,{excludeIds:[both.id]}).total,2);
    assert.equal(media.browse('123456','开心 得意').total,0);
    assert.equal(updateKnowledge(gallery.root,{version:0,changes:[{action:'add',text:'龙姐的图就是'+ref.ref}]}).ok,false);
    assert.equal(knowledgeSnapshot(gallery.root).version,0);
  }finally{
    if(priorSocket===undefined)delete process.env.FISH_WINDOWS_WORKSPACE_SOCKET;else process.env.FISH_WINDOWS_WORKSPACE_SOCKET=priorSocket;
    await broker.close();gallery.cleanup();
  }
  assert.deepEqual(stats,[...previewPaths,...previewPaths]);
  stats.length=0;
  replaceFrame=true;
  steps.push(...pack);
  const replaced=await askAstra('windows','astra 检查渲染图并交付工程');
  advisory(replaced);
  assert.deepEqual(replaced.windowsImages,[{path:'eyes.png',sha256:hash(png)}]);
  assert.ok(replaced.replyToFeiyu.includes('frame.png'));
  assert.deepEqual(stats,[...previewPaths,...previewPaths]);
  replaceFrame=false;
  stats.length=0;
  steps.push(view('eyes.png'));
  advisory(await askAstra('windows','astra 查看渲染图'));
  assert.deepEqual(stats,['eyes.png','eyes.png']);
  previewPaths=[];
  steps.push(view('frame.png'),runStep);
  advisory(await askAstra('windows','astra 再渲染一版'));

  // An unrelated GPU job is still rendering when the first picture is seen.
  // Lose its event, recover the exact item from the same turn and rehash both files.
  previewPaths=['frame.png','eyes.png'];
  stats.length=0;
  const beforeReads=readbacks;
  steps.push({tool:'windows_run',args:{...runStep.args,gpu:true,background:true}},runStep,
    {...view('frame.png'),receipt:'recover'},view('eyes.png'));
  const parallel=await askAstra('windows','astra 看图');
  assert.equal(parallel.outcome,'approved');
  assert.equal(parallel.summary.windowsVerified,true);
  assert.equal(readbacks,beforeReads+1);
  assert.deepEqual(stats,[...previewPaths,...previewPaths]);

  // Disconnect all three HTTP responses. The queue has already accepted the command.
  // A second connection must receive the same result without rerunning that command.
  const request={taskId:randomUUID(),target:'astra',access:'windows',mode:'development',ownerMessage:'astra',brief:'probe',
    installedRevision:revision(files(checkout))} as const;
  const beforeSubmits=submissions;
  previewPaths=[];
  windowsTurn=true;
  steps.push(runStep);
  dropSubmit=dropStatus=true;
  bridge.prependOnceListener('request',(_req,res)=>{dropBridge=()=>res.destroy();});
  const reconnect=()=>client.turn(request,AbortSignal.timeout(8000));
  const recovered=await reconnect();
  assert.equal(recovered.outcome,'approved');
  assert.equal(fs.statSync(path.join(root,'state','windows-results',request.taskId+'.json')).mode&0o777,0o600);
  assert.ok(!dropSubmit&&!dropStatus&&!dropBridge);
  assert.deepEqual(await reconnect(),recovered);
  await assert.rejects(client.turn({...request,brief:'changed'},AbortSignal.timeout(5000)),{code:'DEV_AGY_REQUEST_CONFLICT'});
  assert.equal(submissions,beforeSubmits+1);
  dropAnswer=true;
  steps.push(runStep);
  assert.equal((await askAstra('windows')).replyToFeiyu,'done');
  dropAnswer=false;
  dropEnd=true;
  steps.push(runStep);
  const stopping=new AbortController(),restartRequest={...request,taskId:randomUUID()};
  dropBridge=()=>stopping.abort(Object.assign(new Error('shutdown'),{code:'DEV_AGY_CLIENT_STOPPING'}));
  windowsTurn=true;
  await assert.rejects(client.turn(restartRequest,stopping.signal),{code:'DEV_AGY_CLIENT_STOPPING'});
  const resumed=await new AgyClient(api).turn(restartRequest,AbortSignal.timeout(8000));
  assert.equal(resumed.outcome,'approved');
  assert.equal(submissions,beforeSubmits+3);
  dropEnd=false;
  await client.resetConversation('astra');
  assert.equal((await client.status()).astraThreadId,undefined);
  assert.deepEqual((await client.status()).mainConversation,previousNeon);
  await client.resetConversation();
  assert.equal((await client.status()).mainConversation,undefined);
  assert.equal((await client.updateNeonConfig({clearApiKey:true})).backend.apiKeyConfigured,false);
});
