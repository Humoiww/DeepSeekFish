import assert from 'node:assert/strict';
import {test} from 'node:test';
import {TurnContext} from '../src/agent/context.js';
import {validateToolArguments} from '../src/agent/shared-tools.js';
import {sendFailure,toolFailure} from '../src/agent/tool-feedback.js';
import {developmentIntent} from '../src/development/intake.js';
import {ProviderError} from '../src/diagnostics.js';
import {writeCuriosity} from '../src/exploration/state.js';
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
      assert.match(info.hint,/currentVersion/);
      return true;
    });
  }finally{f.cleanup();}
});
