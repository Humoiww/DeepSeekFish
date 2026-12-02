import assert from 'node:assert/strict';
import {test} from 'node:test';
import {TurnContext} from '../src/agent/context.js';
import {validateToolArguments} from '../src/agent/shared-tools.js';
import {sendFailure,toolFailure} from '../src/agent/tool-feedback.js';
import {developmentIntent} from '../src/development/intake.js';
import {ProviderError} from '../src/diagnostics.js';
import {ExplorationState,readCuriosity,writeCuriosity} from '../src/exploration/state.js';
import {FishError,type ModelTool} from '../src/types.js';
import {fixture} from './helpers.js';

test('known bare tool errors get actionable hints and retain their original codes',()=>{
  const cases={
    DEV_SOURCE_INVALID:'messageNumber',DEV_BRIEF_REQUIRED:'brief',NURSERY_ARGS_INVALID:'action',
    CURIOSITY_VERSION_CHANGED:'currentVersion',CURIOSITY_NOT_FOUND:'read_curiosity',
    CODEX_NATIVE_GIF_NOT_ENABLED:'generate_video',TOOL_RESULT_NOT_FOUND:'resultId',
    QQ_MEDIA_NOT_AVAILABLE:'find_memes',IMAGE_REFERENCE_NOT_AVAILABLE:'list_images',INVALID_TOOL_ARGS:'必填项',
    TIEBA_THREAD_ID_REQUIRED:'/p/<数字>',WEB_HTTP_403:'HTTP 403',WEB_HTTP_404:'HTTP 404',
    BILIBILI_SUBMIT_NOT_OBSERVED:'blockedReason',
  };
  for(const [error,description] of Object.entries(cases)){
    const result=toolFailure(new FishError(error),'test');
    assert.equal(result.error,error);
    assert.equal(result.stage,'test');
    assert.ok(result.hint?.includes(description),error);
  }
  const missing=sendFailure(new FishError('QQ_MEDIA_NOT_AVAILABLE'),'send_meme','dispatch');
  assert.equal(missing.submissionStatus,'not_submitted');
  assert.equal(missing.deliveryStatus,'failed');
  assert.match(missing.hint,/find_memes/);
});

test('precise provider diagnostics take precedence over generic hints',()=>{
  const reason={field:'imageIds',reason:'请至少选一张图。'};
  const hint={field:'id',hint:'请从本轮 find_memes 的结果中选择。'};
  for(const detail of [reason,hint,{...reason,...hint}]){
    assert.deepEqual(toolFailure(new ProviderError('INVALID_TOOL_ARGS',detail),'test'),
      {error:'INVALID_TOOL_ARGS',stage:'test',...detail});
  }
  assert.throws(()=>developmentIntent({brief:'  '}),error=>{
    const receipt=toolFailure(error,'request_development');
    assert.equal(receipt.error,'DEV_BRIEF_REQUIRED');
    assert.equal(receipt.field,'brief');
    assert.match(receipt.reason,/非空 brief/);
    return true;
  });
});

test('model tool messages retain hints for structured failures and trimmed web results',()=>{
  const context=new TurnContext();
  const receipt={error:'BILIBILI_SUBMIT_NOT_OBSERVED',status:'failed',submitted:false,blockedReason:'payload_mismatch'};
  const publication=JSON.parse(String(context.result('publish_bilibili_dynamic','publish',receipt,0).content));
  assert.deepEqual(publication,{...receipt,hint:toolFailure(new FishError(receipt.error),'publish').hint});
  assert.ok(!Object.hasOwn(receipt,'hint'));
  const web=JSON.parse(String(context.result('browse_page','browse',{
    error:'WEB_HTTP_404',text:'',unavailable:[{error:'WEB_HTTP_403'}],
  },0).content));
  assert.match(web.hint,/HTTP 404/);
  assert.match(web.unavailable[0].hint,/HTTP 403/);
});

test('argument shape failures name the offending field and curiosity retains version numbers',()=>{
  const tool:ModelTool={type:'function',function:{name:'sample',description:'',parameters:{
    type:'object',properties:{text:{type:'string'}},required:['text'],additionalProperties:false,
  }}};
  for(const [args,field,reason] of [[{},'text',/必填/],[{extra:1},'extra',/没有定义/],[[],'arguments',/JSON/]] as const){
    assert.throws(()=>validateToolArguments(tool,args),error=>{
      const info=toolFailure(error,'sample');
      assert.equal(info.error,'INVALID_TOOL_ARGS');assert.equal(info.field,field);assert.match(info.reason,reason);
      return true;
    });
  }
  const f=fixture();
  try{
    const entry=writeCuriosity(f.store,'test',{title:'标题',content:'内容'});
    assert.throws(()=>writeCuriosity(f.store,'test',{id:entry.id,version:0,content:'过期修改'}),error=>{
      const info=toolFailure(error,'write_curiosity');
      assert.equal(info.error,'CURIOSITY_VERSION_CHANGED');
      assert.equal(info.field,'version');
      assert.equal(info.currentVersion,1);
      assert.equal(info.submittedVersion,0);
    assert.match(info.hint,/核对最新正文并合并改动/);
      return true;
    });
  }finally{f.cleanup();}
});

test('curiosity version feedback gives the exact current write argument without bypassing later edits',()=>{
  const f=fixture(),context=new TurnContext();
  try{
    let note=writeCuriosity(f.store,'test',{title:'观影笔记',content:'初稿'});
    for(let version=1;version<9;version++)note=writeCuriosity(f.store,'test',{id:note.id,version});
    assert.throws(()=>writeCuriosity(f.store,'test',{id:note.id,version:10,content:'片尾感想'}),error=>{
      const actual=toolFailure(error,'write_curiosity');
      const receipt=JSON.parse(String(context.result('write_curiosity','future-version',actual,0).content));
      assert.equal(receipt.currentVersion,9);
      assert.match(receipt.hint,/"version": 9/);
      assert.match(receipt.hint,/由系统递增/);
      return true;
    });
    assert.equal(readCuriosity(f.store,{id:note.id}).entry?.version,9);
    const saved=writeCuriosity(f.store,'test',{id:note.id,version:9,content:'片尾感想'});
    assert.equal(saved.version,10);
    assert.throws(()=>writeCuriosity(f.store,'test',{id:note.id,version:9,content:'旧底稿'}),error=>{
      const receipt=toolFailure(error,'write_curiosity');
      assert.equal(receipt.currentVersion,10);
      assert.match(receipt.hint,/核对最新正文并合并/);
      return true;
    });
    assert.equal(readCuriosity(f.store,{id:note.id}).entry?.content,'片尾感想');
  }finally{f.cleanup();}
});

test('curiosity receipts identify the invalid field and give a usable Bilibili source URL',()=>{
  const f=fixture();
  const bvid='BV1Poyaz8Ep4',url=`https://www.bilibili.com/video/${bvid}/`;
  const entry={title:'观影笔记',content:'断点记录',sources:[url]};
  try{
    const cases=[
      [{...entry,title:' '},'title',/非空标题/],
      [{...entry,title:'字'.repeat(201)},'title',/201 字符，超过 200/],
      [{...entry,content:123},'content',/正文文本/],
      [{...entry,content:'字'.repeat(32001)},'content',/32001 字符，超过 32000/],
      [{...entry,sources:url},'sources',/网址数组/],
      [{...entry,sources:Array(51).fill(url)},'sources',/51 条来源，超过 50/],
      [{...entry,sources:[url,bvid]},'sources[1]',/收到的是 B 站 BV 号/],
      [{...entry,sources:[false]},'sources[0]',/网址字符串/],
      [{...entry,sources:['x'.repeat(8193)]},'sources[0]',/8193 字符，超过 8192/],
      [{...entry,sources:['example.com']},'sources[0]',/完整网址/],
      [{...entry,sources:['ftp://example.com/']},'sources[0]',/协议不受支持/],
      [{...entry,sources:['https://example.com:8443/']},'sources[0]',/不支持的端口/],
      [{...entry,sources:['https://user:sample-secret@example.com/']},'sources[0]',/用户名或密码/],
      [{...entry,sources:['http://127.0.0.1/']},'sources[0]',/公开 HTTP 或 HTTPS 网址/],
    ] as const;
    for(const [args,field,reason] of cases)assert.throws(()=>writeCuriosity(f.store,'test',args),error=>{
      const info=toolFailure(error,'write_curiosity');
      const receipt=JSON.parse(String(new TurnContext().result('write_curiosity','journal',info,0).content));
      assert.equal(receipt.error,'CURIOSITY_ENTRY_INVALID');
      assert.equal(receipt.field,field);
      assert.match(receipt.reason,reason);
      assert.doesNotMatch(JSON.stringify(receipt),/sample-secret|127\.0\.0\.1/);
      if(field==='sources[1]')assert.ok(receipt.reason.includes(url));
      return true;
    });
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM curiosity_entries').get()?.n,0);
    assert.deepEqual(writeCuriosity(f.store,'test',entry).sources,[url]);
  }finally{f.cleanup();}
});

test('journal lookup and version errors explain the exact failure and keep it in the activity index',()=>{
  const f=fixture();
  const context=new TurnContext();
  try{
    const state=new ExplorationState(f.store,f.cfg);
    const note=writeCuriosity(f.store,'test',{title:'标题',content:'正文'});
    const cases=[
      ['read_curiosity',()=>readCuriosity(f.store,{id:'missing'}),'CURIOSITY_NOT_FOUND','id',/用 read_curiosity\(\{\}\) 列出条目/],
      ['read_curiosity',()=>readCuriosity(f.store,{offset:-1}),'INVALID_TOOL_ARGS','offset',/非负整数分页偏移/],
      ['read_curiosity',()=>readCuriosity(f.store,{query:'字'.repeat(201)}),'INVALID_TOOL_ARGS','query',/最多 200 字符/],
      ['write_curiosity',()=>writeCuriosity(f.store,'test',{id:'missing'}),'CURIOSITY_NOT_FOUND','id',/无法修改/],
      ['write_curiosity',()=>writeCuriosity(f.store,'test',{id:note.id}),'CURIOSITY_VERSION_CHANGED','version',/本次未提供/],
      ['write_curiosity',()=>writeCuriosity(f.store,'test',{id:note.id,version:'1'}),'CURIOSITY_VERSION_CHANGED','version',/必须是整数/],
      ['write_curiosity',()=>writeCuriosity(f.store,'test',{id:note.id,version:0}),'CURIOSITY_VERSION_CHANGED','version',/提交的版本是 0，条目当前版本是 1/],
      ['read_curiosity',()=>readCuriosity(f.store,{id:123}),'INVALID_TOOL_ARGS','id',/ID 字符串/],
      ['read_curiosity',()=>readCuriosity(f.store,{removed:'true'}),'INVALID_TOOL_ARGS','removed',/布尔值/],
      ['write_curiosity',()=>writeCuriosity(f.store,'test',{remove:'true'}),'INVALID_TOOL_ARGS','remove',/布尔值/],
    ] as const;
    for(const [step,[name,call,code,field,reason]] of cases.entries())assert.throws(call,error=>{
      const receipt=JSON.parse(String(context.result(name,'call'+step,toolFailure(error,name),0).content));
      assert.equal(receipt.error,code);
      assert.equal(receipt.field,field);
      assert.match(receipt.reason,reason);
      state.observation('audit',step,name,{},receipt);
      return true;
    });
    const receipts=state.observations('audit',0).observations.map(row=>row.result);
    assert.equal(receipts.length,cases.length);
    assert.equal(receipts[4].currentVersion,1);
    assert.equal(receipts[6].submittedVersion,0);
    assert.match(receipts[0].reason,/列出条目/);
    assert.match(toolFailure(new FishError('TOOL_NOT_ALLOWED'),'read_curiosity').reason,/没有开放/);
    assert.match(toolFailure(new FishError('CURIOSITY_SUMMARY_ALREADY_FINISHED'),'save_curiosity_summary').reason,/每轮只处理一次/);
    assert.match(toolFailure(new FishError('CURIOSITY_SUMMARY_NEW_SPEECH'),'save_curiosity_summary').reason,/更新的发言/);
    assert.match(toolFailure(new FishError('CURIOSITY_SUMMARY_LEASE_LOST'),'save_curiosity_summary').reason,/运行许可/);
    assert.match(toolFailure(new DOMException('timed out','TimeoutError'),'read_curiosity').reason,/超过等待时限/);
    assert.match(toolFailure(new Error('private path'),'write_curiosity').reason,/内部错误/);
  }finally{f.cleanup();}
});
