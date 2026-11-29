import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {BilibiliVideoService} from '../src/bilibili/video-service.js';
import {BilibiliVideoStore,videoDefaults,watchPack} from '../src/bilibili/video-store.js';
import {bilibiliVideoPanel} from '../src/web/bilibili-video.js';
import {functionPolicies,type JsonObject} from '../src/windows-workspace/protocol.js';
import {chunkLimit,prepareDefaults,type VideoFunction} from '../src/windows-workspace/video-protocol.js';
import type {WindowsVideoClient} from '../src/windows-workspace/client.js';
import type {PublicReader} from '../src/search/public-web.js';
import {fixture} from './helpers.js';

const actor='12345',bvid='BV1xx411c7mD',other='54321';
const signal=new AbortController().signal;
const payload={bvid,page:1,video:{bvid,title:'小鱼追剧',owner:{name:'小小',mid:10001},durationSeconds:45},
 models:{asr:'Qwen3-ASR-1.7B',vision:'fixture-vision'},stats:{originalFrames:8,uniqueFrames:3,cacheHits:1,elapsedSec:12.7},
 frames:{f1:{scene:'第一帧',screenText:'第一帧字幕'},f2:{scene:'次幕秘密'},f3:{scene:'片尾秘密'}},
 lines:[
  {startMs:0,endMs:6000,text:'第一句',frameId:'f1'},
  {startMs:6500,endMs:12000,text:'第二句',frameId:'f1',sameFrameAsPrev:true},
  {startMs:15000,endMs:18000,text:'第三句',frameId:'f2',sameFrameAsPrev:false},
  {startMs:18000,endMs:33000,frameId:'f2'},
  {startMs:34000,endMs:45000,text:'不剧透的尾句',frameId:'f3'},
 ]};
const largePack=()=>Buffer.from(JSON.stringify({...payload,extra:'鱼'.repeat(30000)}));
const hashed=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');

test('观影包兼容 Windows 帧数别名和毫秒耗时，同时优先使用秒字段',()=>{
 for(const stats of [
  {rawFrameCount:8,uniqueFrameCount:3,elapsedMs:12786},
  {raw_frame_count:8,unique_frame_count:3,elapsed_ms:12786},
 ]){
  assert.deepEqual(watchPack({...payload,stats},bvid,1).stats,{originalFrames:8,uniqueFrames:3,elapsedSec:12.79});
  assert.equal(watchPack({...payload,stats:{...stats,elapsedSec:0}},bvid,1).stats.elapsedSec,0);
 }
});

test('B 站 Worker 四种动作校验严格，只有备片不可自动重领',()=>{
 const mapping:Record<VideoFunction,JsonObject>={
  'bilibili.discover':{mode:'up_videos',uid:'123'},
  'video.prepare':{bvid,options:prepareDefaults,forceReprocess:true},
  'video.pack_chunk':{bvid,byteOffset:10,maxBytes:65536},
  'video.inspect_frame':{bvid,page:2,frameId:'frame-1',question:'有字幕吗'},
 };
 for(const [name,args] of Object.entries(mapping) as [VideoFunction,JsonObject][]){
  const policy=functionPolicies[name];
  assert.equal(policy.retryable(policy.args(args)),name!=='video.prepare');
  assert.throws(()=>policy.args({...args,executable:'x'}),/WINDOWS_WORKSPACE_INVALID_ARGS/);
  assert.throws(()=>policy.result(args,{ok:false}),/WINDOWS_WORKSPACE_INVALID_RESULT/);
 }
 assert.throws(()=>functionPolicies['bilibili.discover'].args({mode:'search'}),/INVALID_ARGS/);
 assert.throws(()=>functionPolicies['video.prepare'].args({bvid,options:{...prepareDefaults,visionConcurrency:5}}),/INVALID_ARGS/);
 assert.throws(()=>functionPolicies['video.pack_chunk'].args({bvid,byteOffset:0,maxBytes:65537}),/INVALID_ARGS/);
 assert.throws(()=>functionPolicies['video.inspect_frame'].args({bvid,frameId:'../escape'}),/INVALID_ARGS/);
});

test('B 站设置补齐旧值，发现记录保留出处，关注保留时间及来源',async()=>{
 const f=fixture();
 let now=1000;
 try{
  f.store.setMeta('bilibili-video-settings',JSON.stringify({maxSceneLines:2}));
  const data=new BilibiliVideoStore(f.store,()=>now), service=new BilibiliVideoService(data);
  assert.deepEqual(data.settings(),{...videoDefaults,maxSceneLines:2});
  for(const invalid of [{maxSceneLines:13},{enabled:'false'},{maxHeight:1080},{dedupHistCorr:0.79},{visionEffort:'high'},
   {visionPrompt:'鱼'.repeat(2001)},{explorationKeywords:Array(21).fill('鱼')},{unknown:true}])assert.throws(()=>data.save(invalid),/SETTINGS_INVALID/);
  data.save({explorationKeywords:[' 鱼 '],maxFollowedUps:1});
  data.discovered([payload.video],'search','水族馆','fish');
  now++;
  data.discovered([{bvid,title:'',cover:'javascript:alert(1)'}],'owner',null,'owner');
  const found=data.overview(actor,0).videos[0];
  assert.equal(found.title,'小鱼追剧');
  assert.equal(found.discoveredAt,1000);
  assert.equal(found.lastSeenAt,1001);
  assert.equal(found.sourceMode,'search');
  assert.equal(found.sourceQuery,'水族馆');
  const follow=(args:unknown,source:'fish'|'owner'='fish')=>service.execute('bilibili_follow',args,actor,source,false,'follow',signal);
  assert.equal((await follow({action:'follow',uid:'123'})).isError,true);
  assert.equal((await follow({action:'follow',uid:'123',name:'小小',reason:'好奇'})).ok,true);
  assert.equal((await follow({action:'follow',uid:'234',reason:'第二位'})).ok,false);
  assert.deepEqual(data.follows().map(({source,followedAt,unfollowedAt})=>({source,followedAt,unfollowedAt})),
   [{source:'fish',followedAt:1001,unfollowedAt:null}]);
  now++;
  await follow({action:'unfollow',uid:'123'});
  assert.equal(data.follows()[0].unfollowedAt,1002);
  assert.equal(data.follows()[0].active,0);
  now++;
  await follow({action:'follow',uid:'123'},'owner');
  assert.equal(data.follows()[0].source,'owner');
  assert.equal(data.follows()[0].followedAt,1003);
  data.save({allowAutoFollow:false,explorationEnabled:false});
  assert.equal((await follow({action:'unfollow',uid:'123'})).isError,true);
  assert.equal(data.exploration(actor),undefined);
  assert.equal((await service.execute('bilibili_follow',{action:'list'},actor,'fish',true,'k',signal)).isError,true);
 }finally{f.cleanup();}
});

function fakeWorker(bytes:Buffer,hash=hashed(bytes)){
 const id=randomUUID(),readIds=new Map<number,string>();
 const offsets:number[]=[];
 const submitted:Array<{name:VideoFunction;input:JsonObject}>=[];
 const bridge:WindowsVideoClient={
  async bridgeStatus(){return {workerOnline:true,capabilities:Object.keys(functionPolicies)};},
  async videoSubmit(_owner,_key,name,input){
   submitted.push({name,input});
   if(name==='video.prepare')return {jobId:id,function:name,status:'leased',workerOnline:true,progress:{stage:'asr',done:1,total:2}};
   if(name==='video.pack_chunk'){
    const offset=Number(input.byteOffset);
    offsets.push(offset);
    const part=bytes.subarray(offset,offset+chunkLimit);
    if(!readIds.has(offset))readIds.set(offset,randomUUID());
    return {jobId:readIds.get(offset),function:name,status:'succeeded',result:{ok:true,byteOffset:offset,
     totalBytes:bytes.length,nextByteOffset:offset+part.length,dataBase64:part.toString('base64'),packSha256:hash}};
   }
   if(name==='bilibili.discover')return {jobId:randomUUID(),function:name,status:'succeeded',result:{ok:true,videos:[payload.video]}};
   return {jobId:randomUUID(),function:name,status:'succeeded',result:{ok:true,description:'核对后看见鱼',screenText:'鱼'}};
  },
  async videoStatus(_owner,jobId){
   assert.equal(jobId,id);
   return {jobId:id,function:'video.prepare',status:'succeeded',result:{ok:true,packSha256:hash,packBytes:bytes.length}};
  },
 };
 return {bridge,id,offsets,submitted};
}

test('异步分片验证 UTF-8 与 SHA，随后 Windows 离线也可逐幕、逐句和断点续看',async()=>{
 const f=fixture(),bytes=largePack(),worker=fakeWorker(bytes);
 try{
  const data=new BilibiliVideoStore(f.store);
  data.save({...videoDefaults,visionBatchSize:3});
  const service=new BilibiliVideoService(data,worker.bridge);
  const prepare=await service.execute('video_prepare',{bvid},actor,'fish',false,'prepare',signal);
  assert.equal(prepare.ok,false);
  assert.equal(prepare.isError,false);
  assert.equal('jobId' in prepare&&prepare.jobId,'J1');
  assert.equal('waitInBackground' in prepare&&prepare.waitInBackground,true);
  assert.match(String('message' in prepare&&prepare.message),/转写台词.*30～90 秒.*本轮不必反复轮询.*下一轮/);
  assert.equal((worker.submitted[0].input.options as JsonObject).visionBatchSize,3);
  assert.equal(data.job(actor,worker.id)?.stage,'asr');
  await service.refreshPending(signal);
  assert.deepEqual(worker.offsets,[0,65536]);
  const ready=await service.status(actor,worker.id,signal);
  assert.ok('status' in ready);
  assert.equal(ready.status,'ready');
  assert.equal('jobId' in ready&&ready.jobId,'J1');
  assert.equal(data.catalog(actor,bvid,1)?.packSha256,hashed(bytes));
  assert.equal(data.overview(actor,0).videos[0].bvid,bvid);
  const offlineData=new BilibiliVideoStore(f.store),offline=new BilibiliVideoService(offlineData);
  const watch=(input:unknown,owner=actor)=>offline.execute('video_watch_next',input,owner,'fish',false,'watch',signal);
  const first=await watch({bvid});
  assert.ok(first.ok&&'lines' in first&&Array.isArray(first.lines));
  assert.deepEqual(first.lines.map(line=>line.text),['第一句','第二句']);
  assert.equal(first.scene,'第一帧');
  assert.doesNotMatch(JSON.stringify(first),/秘密|第三句|尾句/);
  assert.equal(offlineData.exploration(actor)?.watching[0].progressPercent,40);
  const second=await watch({bvid,mode:'line'});
  assert.ok(second.ok&&'lines' in second&&Array.isArray(second.lines));
  assert.deepEqual(second.lines.map(line=>line.text),['第三句']);
  assert.equal(second.watchedLines,3);
  assert.doesNotMatch(JSON.stringify(second),/片尾秘密/);
  const resume=await watch({bvid,mode:'line'});
  assert.ok(resume.ok&&'lines' in resume&&Array.isArray(resume.lines));
  assert.equal(resume.watchedLines,4);
  assert.equal(resume.sameFrameAsPrev,true);
  const fresh=await watch({bvid,mode:'line'},other);
  assert.ok(fresh.ok&&'lines' in fresh&&Array.isArray(fresh.lines));
  assert.equal(fresh.watchedLines,1);
  const jump=await watch({bvid,jumpToSec:39});
  assert.ok(jump.ok&&'lines' in jump&&Array.isArray(jump.lines));
  assert.equal(jump.finished,true);
  assert.equal(jump.lines[0].text,'不剧透的尾句');
  assert.equal(offlineData.exploration(actor)?.watching.length,0);
  assert.equal(offlineData.timeline(actor,bvid,1,0).models.asr,'Qwen3-ASR-1.7B');
  assert.equal(offlineData.timeline(actor,bvid,1,0).lines[1].screenText,'第一帧字幕');
  assert.equal((await offline.execute('video_prepare',{bvid},actor,'fish',false,'offline',signal)).ok,true);
 }finally{f.cleanup();}
});

test('探索仅带入当前主人的近期未完成备片，并区分短任务回执',async()=>{
 const f=fixture();
 try{
  let now=100;
  const data=new BilibiliVideoStore(f.store,()=>now);
  const service=new BilibiliVideoService(data);
  const bvidWithoutTitle='BV1xx411c7mE';
  const add=(status:string,stage:string,options:{owner?:string;name?:VideoFunction;bvid?:string;page?:number;progress?:JsonObject}={})=>{
   const id=randomUUID();
   now++;
   data.addJob(id,options.owner??actor,options.name??'video.prepare',{bvid:options.bvid??bvid,page:options.page??1},'fish');
   data.updateJob(id,status,stage,options.progress??null);
   return id;
  };
  data.discovered([payload.video],'video_info',bvid,'fish');
  const queued=add('queued','queued');
  const leased=add('leased','transcribing',{page:2,progress:{done:1,total:2}});
  const syncing=add('syncing','syncing',{page:3});
  const unknown=add('unknown','unknown',{page:4,bvid:bvidWithoutTitle});
  add('ready','ready');
  add('failed','failed');
  add('queued','queued',{owner:other});
  const short=add('leased','leased',{name:'video.inspect_frame'});

  for(const id of [queued,leased,syncing]){
   const reply=await service.status(actor,id,signal);
   assert.equal('waitInBackground' in reply&&reply.waitInBackground,true);
   assert.match(String('message' in reply&&reply.message),/后台处理.*先回复主人.*下一轮再用原 jobId/);
  }
  const shortReceipt=await service.status(actor,short,signal);
  assert.equal('waitInBackground' in shortReceipt,false);
  assert.match(String('message' in shortReceipt&&shortReceipt.message),/video_prepare_status/);
  assert.deepEqual(data.exploration(actor)?.preparing.map(job=>job.jobId),['J4','J3']);
  data.save({maxActiveWatchingInPrompt:5});
  const preparing=data.exploration(actor)?.preparing;
  assert.deepEqual(preparing?.map(job=>job.jobId),['J4','J3','J2','J1']);
  assert.equal(preparing?.[0].title,bvidWithoutTitle);
  assert.deepEqual(preparing?.[2],{bvid,page:2,title:payload.video.title,jobId:'J2',status:'leased',stage:'transcribing',progress:{done:1,total:2}});
  data.save({maxActiveWatchingInPrompt:0});
  assert.deepEqual(data.exploration(actor)?.preparing,[]);
 }finally{f.cleanup();}
});

test('错误哈希或不匹配的观影包不能进入本地目录；发现和核对回执可以用原 ID 查看',async()=>{
 const f=fixture(),bytes=largePack(),worker=fakeWorker(bytes,'f'.repeat(64));
 try{
  const data=new BilibiliVideoStore(f.store),service=new BilibiliVideoService(data,worker.bridge);
  await service.execute('video_prepare',{bvid},actor,'fish',false,'hash',signal);
  await service.refreshPending(signal);
  const result=await service.status(actor,worker.id,signal);
  assert.ok('error' in result);
  assert.equal(result.error,'BILIBILI_VIDEO_PACK_HASH_MISMATCH');
  assert.equal(data.catalog(actor,bvid,1),undefined);
  assert.throws(()=>watchPack({...payload,video:{bvid:'BV1xx411c7mE'}},bvid,1),/PACK_INVALID/);
  assert.throws(()=>watchPack({...payload,lines:[{frameId:'missing',startMs:0,endMs:100}]},bvid,1),/PACK_INVALID/);

  const found=await service.execute('bilibili_discover',{mode:'search',query:'小鱼'},actor,'fish',false,'find',signal);
  assert.ok(found.ok&&'videos' in found&&Array.isArray(found.videos)&&'jobId' in found&&typeof found.jobId==='string');
  assert.equal(found.jobId,'J2');
  assert.equal(found.videos[0].uid,'10001');
  const offline=new BilibiliVideoService(data);
  assert.deepEqual(await offline.status(actor,found.jobId,signal),found);
  await assert.rejects(offline.status(other,found.jobId,signal),/JOB_NOT_FOUND/);
  const inspect=await service.execute('video_inspect_frame',{bvid,frameId:'f1'},actor,'fish',false,'inspect',signal);
  assert.ok(inspect.ok&&'scene' in inspect&&typeof inspect.scene==='string'&&'jobId' in inspect);
  assert.equal(inspect.jobId,'J3');
  assert.match(inspect.scene,/鱼/);
 }finally{f.cleanup();}
});

test('任务短号和旧 UUID 统一查到同一回执，BV 可查最近备片或本地观影包',async()=>{
 const f=fixture();
 const id='ab85fe93-1111-4000-8000-012345678901';
 const collision='ab85fe93-2222-4000-8000-012345678901';
 const foreign='ab85fe93-3333-4000-8000-012345678901';
 const bvidCached='BV1xx411c7mE';
 try{
  const data=new BilibiliVideoStore(f.store,()=>100),service=new BilibiliVideoService(data);
  const query=(value:unknown)=>service.execute('video_prepare_status',value,actor,'fish',false,'status',signal);
  data.discovered([payload.video],'video_info',bvid,'fish');
  data.addJob(id,actor,'video.prepare',{bvid,page:1},'fish');
  data.addJob(foreign,other,'video.prepare',{bvid:bvidCached,page:2},'fish');
  for(const ref of ['J1','j1',id,id.toUpperCase(),id.slice(0,8),'AB85FE93-1111',bvid]){
   const receipt=await query({jobId:ref});
   assert.equal('jobId' in receipt&&receipt.jobId,'J1',ref);
  }
  assert.equal(data.resolveJobId(other,'J1'),undefined);
  assert.equal(data.resolveJobId(actor,'ab85fe9'),undefined);
  const missing=await query({});
  assert.ok('error' in missing&&'message' in missing);
  assert.equal(missing.error,'BILIBILI_VIDEO_JOB_NOT_FOUND');
  assert.match(String(missing.message),/video_watch_next\(\{bvid\}\).*video_prepare\(\{bvid\}\)/);

  data.addJob(collision,actor,'video.prepare',{bvid,page:1},'fish');
  const ambiguous=await query({jobId:'ab85fe93'});
  assert.ok('error' in ambiguous);
  assert.equal(ambiguous.error,'BILIBILI_VIDEO_JOB_AMBIGUOUS');
  const latest=await query({bvid});
  assert.equal('jobId' in latest&&latest.jobId,'J3');
  const pack=watchPack({...payload,video:{...payload.video,bvid:bvidCached},bvid:bvidCached,page:2},bvidCached,2);
  data.savePack(pack,'a'.repeat(64),data.job(other,foreign)!);
  const cached=await query({bvid:bvidCached});
  assert.ok('status' in cached&&'page' in cached);
  assert.equal(cached.status,'ready');
  assert.equal(cached.page,2);

  const oldResult=randomUUID();
  data.addJob(oldResult,actor,'bilibili.discover',{bvid,mode:'video_info'},'fish');
  data.resolveJob(oldResult,{ok:true,jobId:oldResult,videos:[]});
  const legacy=await query({jobId:oldResult});
  assert.equal('jobId' in legacy&&legacy.jobId,'J4');
  const ui=bilibiliVideoPanel(f.store,()=>actor,true,async()=>assert.fail('Unexpected HTTP read'));
  assert.deepEqual(await ui.status({jobId:'J3'}),await ui.status({jobId:collision}));
  assert.equal((await ui.overview(new URLSearchParams())).videos.find(video=>video.bvid===bvid)?.jobId,'J3');
 }finally{f.cleanup();}
});

test('逐幕越过短镜头并给出有序唯一画面，逐句仍只前进一行',()=>{
 const f=fixture();
 try{
  const data=new BilibiliVideoStore(f.store),id=randomUUID();
  const lines=[
   {startMs:14000,endMs:15700,text:'短镜头',frameId:'f1'},
   {startMs:15700,endMs:19000,text:'第二帧',frameId:'f2'},
   {startMs:19000,endMs:22500,text:'复用第二帧',frameId:'f2'},
   {startMs:22500,endMs:27500,text:'第三帧',frameId:'f3'},
   {startMs:27500,endMs:30000,text:'下一幕',frameId:'f4'},
   {startMs:30000,endMs:38000,text:'下一句',frameId:'f4'},
  ];
  const pack=watchPack({...payload,frames:{...payload.frames,f4:{scene:'未来场景',screenText:'以后再看'}},lines},bvid,1);
  data.addJob(id,actor,'video.prepare',{bvid,page:1},'fish');
  data.savePack(pack,'a'.repeat(64),data.job(actor,id)!);
  data.save({maxSceneLines:5});
  const scene=data.watchNext(actor,bvid,1,'scene');
  assert.deepEqual(scene.lines.map(line=>line.text),lines.slice(0,4).map(line=>line.text));
  assert.deepEqual(scene.frames?.map(({frameId,startSec})=>[frameId,startSec]),[['f1',14],['f2',15.7],['f3',22.5]]);
  assert.equal(scene.frames?.[0].screenText,'第一帧字幕');
  assert.equal(scene.endSec,27.5);
  assert.equal(scene.watchedLines,4);
  assert.match(String(scene.paceHint),/下次探索接着看/);
  assert.doesNotMatch(JSON.stringify(scene),/下一幕|下一句|未来场景/);
  const next=data.watchNext(actor,bvid,1,'line');
  assert.deepEqual(next.lines.map(line=>line.text),['下一幕']);
  assert.equal(next.watchedLines,5);
  assert.equal(next.frameId,'f4');
  assert.equal(next.scene,'未来场景');
  assert.equal(data.timeline(actor,bvid,1,0).watchedLines,5);
  data.save({maxSceneSec:5,maxSceneLines:5});
  assert.equal(data.watchNext(other,bvid,1,'scene').endSec,19);
  data.save({maxSceneLines:1});
  assert.equal(data.watchNext('98765',bvid,1,'scene').watchedLines,1);
 }finally{f.cleanup();}
});

test('离线时仅公开 video_info 可以回退读取，并记录真实公开来源',async()=>{
 const f=fixture();
 const reader:PublicReader=async url=>{
  assert.match(url,/api.bilibili.com\/x\/web-interface\/view/);
  return {url,type:'application/json',bytes:Buffer.from(JSON.stringify({code:0,data:{...payload.video,desc:'公开资料'}}))};
 };
 try{
  const data=new BilibiliVideoStore(f.store),service=new BilibiliVideoService(data,undefined,reader);
  const unavailable=await service.execute('bilibili_discover',{mode:'popular'},actor,'fish',false,'find',signal);
  assert.ok('error' in unavailable);
  assert.equal(unavailable.error,'BILIBILI_VIDEO_WORKER_OFFLINE');
  const found=await service.execute('bilibili_discover',{mode:'video_info',bvid},actor,'fish',false,'public',signal);
  assert.ok(found.ok&&'source' in found);
  assert.equal(found.source,'B 站公开资料');
  assert.equal(data.overview(actor,0).videos[0].sourceMode,'video_info');
 }finally{f.cleanup();}
});
