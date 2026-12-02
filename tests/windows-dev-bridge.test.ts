import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {existsSync} from 'node:fs';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {createServer,request,type Server} from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {devOwner,devPolicies} from '../src/windows-workspace/dev-protocol.js';
import {WorkspaceQueue} from '../src/windows-workspace/queue.js';
import {workspaceBridge,workspaceSocketFds} from '../src/windows-workspace/server.js';

const sha=(data:Buffer)=>createHash('sha256').update(data).digest('hex');
const key=(text:string)=>sha(Buffer.from(text));
const command=new URL('../../scripts/winws.mjs',import.meta.url);
const tempBase=tmpdir();
const cpu={program:'python',args:[]};
const peerToken='worker-fixture-token';

function unix(socketPath:string,route:string,body?:unknown):Promise<{status:number;body:any}>{
 const value=body===undefined?undefined:JSON.stringify(body);
 return new Promise((resolve,reject)=>{
  const req=request({socketPath,path:route,method:value===undefined?'GET':'POST',
   headers:value===undefined?undefined:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(value)}},res=>{
   const chunks:Buffer[]=[];
   res.on('data',chunk=>chunks.push(chunk));
   res.on('end',()=>resolve({status:res.statusCode!,body:JSON.parse(Buffer.concat(chunks).toString())}));
   res.on('error',reject);
  });
  req.on('error',reject);
  req.end(value);
 });
}

function close(server:Server){
 return new Promise<void>(resolve=>{
  server.close(()=>resolve());
  server.closeAllConnections();
 });
}

test('socket activation uses descriptor names and preserves a single legacy descriptor',()=>{
 assert.deepEqual(workspaceSocketFds(1),{qq:3});
 assert.deepEqual(workspaceSocketFds(1,'deepseekfish-windows-workspace.socket'),{qq:3});
 assert.deepEqual(workspaceSocketFds(2,'qq:dev'),{qq:3,dev:4});
 assert.deepEqual(workspaceSocketFds(2,'dev:qq'),{qq:4,dev:3});
 assert.throws(()=>workspaceSocketFds(2,'dev:dev'));
 assert.throws(()=>workspaceSocketFds(1,'dev'));
});

test('Unix channels isolate jobs, and busy GPU support is independent from the claim lane',async()=>{
 const folder=await mkdtemp(path.join(tempBase,'fish-dev-test-'));
 const qq=path.join(folder,'qq.sock'),devSocket=path.join(folder,'dev.sock');
 const queue=new WorkspaceQueue(':memory:');
 const {local,dev,remote}=workspaceBridge(queue,{peer:'127.0.0.1',token:peerToken});
 const submit=(name:string,args:unknown,extra={})=>
  unix(devSocket,'/v1/dev/submit',{requestId:key(name),function:name,args,waitMs:0,...extra});
 try{
  await Promise.all([once(local.listen(qq),'listening'),once(dev.listen(devSocket),'listening'),
   once(remote.listen(0,'127.0.0.1'),'listening')]);
  const address=remote.address();
  assert.ok(address&&typeof address!=='string');
  const worker=(route:string,body:unknown,method='POST')=>fetch('http://127.0.0.1:'+address.port+route,{
   method,headers:{authorization:'Bearer '+peerToken,'content-type':'application/json'},body:JSON.stringify(body),
  });
  const claim=(capabilities:string[],supportedCapabilities:string[])=>worker('/v1/jobs/claim',{
   capabilities,supportedCapabilities,workerInfo:{version:'unit-worker'},
  });
  assert.equal((await unix(qq,'/v1/dev/jobs',{})).status,404);
  assert.equal((await unix(devSocket,'/v1/submit',{owner:'1234',requestId:key('qq'),args:{op:'list'}})).status,404);
  assert.equal((await submit('dev.env',{}, {owner:'1234'})).status,400);
  assert.equal((await submit('dev.env',{}, {waitMs:10001})).status,400);
  assert.equal((await submit('video.prepare',{})).status,400);
  assert.equal((await unix(qq,'/v1/video-submit',{owner:'1234',requestId:key('qq'),function:'dev.exec',args:cpu})).status,400);
  assert.equal((await unix(qq,'/v1/submit',{owner:devOwner,requestId:key('qq'),args:{op:'list'}})).status,400);
  assert.equal((await unix(qq,'/v1/submit',{owner:'1234',requestId:key('qq'),function:'dev.exec',args:cpu})).status,400);
  assert.equal((await submit('workspace.fs',{op:'delete',path:'.dev-jobs'})).status,400);

  const qqJob=await unix(qq,'/v1/submit',{owner:'1234',requestId:key('qq'),args:{op:'list',path:'.'}});
  const gpu=await submit('dev.gpu_run',cpu);
  assert.equal(gpu.status,200);
  assert.equal(gpu.body.status,'queued');
  assert.equal(gpu.body.workerOnline,false);
  assert.equal((await unix(qq,'/v1/video-status',{owner:'1234',jobId:gpu.body.jobId})).status,404);
  assert.equal((await unix(qq,'/v1/status',{owner:devOwner,jobId:gpu.body.jobId})).status,400);
  assert.equal((await unix(devSocket,'/v1/dev/status',{jobId:qqJob.body.jobId})).status,404);
  assert.equal((await submit('dev.logs',{targetJobId:qqJob.body.jobId,byteOffset:0})).status,404);
  assert.equal((await submit('dev.cancel',{targetJobId:qqJob.body.jobId})).status,404);
  const supported=['workspace.fs','dev.exec','dev.gpu_run'];
  assert.equal((await claim(['dev.exec'],supported)).status,204);
  const status=(await unix(devSocket,'/v1/status')).body;
  assert.equal(status.protocolVersion,1);
  assert.deepEqual(status.capabilities,supported);
  assert.deepEqual(status.claimableCapabilities,['dev.exec']);
  assert.deepEqual(status.workerInfo,{version:'unit-worker'});
  assert.deepEqual((await unix(qq,'/v1/status')).body.capabilities,['workspace.fs']);
  const pending=(await unix(devSocket,'/v1/dev/status',{jobId:gpu.body.jobId})).body;
  assert.equal(pending.workerOnline,true);
  assert.equal(pending.status,'queued');
  assert.equal(typeof pending.createdAt,'string');
  for(const input of [{capabilities:['dev.exec',0]},{supportedCapabilities:Array(65).fill('dev.exec')},
   {capabilities:[],workerInfo:[]},{capabilities:[],workerInfo:{tag:'x'.repeat(4096)}}]){
   assert.equal((await worker('/v1/jobs/claim',input)).status,400);
  }
  assert.equal((await worker('/v1/jobs/claim',{supportedCapabilities:supported})).status,204);
  const active=await (await claim(['dev.gpu_run'],supported)).json();
  assert.equal(active.jobId,gpu.body.jobId);
  const heartbeat='/v1/jobs/'+active.jobId+'/heartbeat';
  const progress={stage:'running',privateDetails:'developer output'};
  assert.equal((await worker(heartbeat,{leaseToken:active.leaseToken,progress})).status,200);
  assert.equal((await unix(qq,'/v1/status')).body.progress,null);
  const info=(await unix(devSocket,'/v1/status')).body;
  assert.deepEqual(info.progress.progress,progress);
  assert.deepEqual(info.activeJobs.map((item:any)=>item.jobId),[active.jobId]);
  const completion='/v1/jobs/'+active.jobId+'/completion';
  assert.equal((await worker(completion,{leaseToken:active.leaseToken,result:{ok:false,error:{code:'too_long',message:'x'.repeat(4097)}}},'PUT')).status,400);
  const business={ok:true,exitCode:0};
  assert.equal((await worker(completion,{leaseToken:active.leaseToken,result:business},'PUT')).status,200);
  assert.equal((await worker(heartbeat,{leaseToken:active.leaseToken})).status,409);
  const final=(await submit('dev.gpu_run',cpu)).body;
  assert.equal(final.jobId,active.jobId);
  assert.equal(final.status,'succeeded');
  assert.deepEqual(final.result,business);
  assert.ok(final.finishedAt);
  const jobs=(await unix(devSocket,'/v1/dev/jobs',{limit:1})).body.jobs;
  assert.deepEqual(jobs.map((item:any)=>item.jobId),[active.jobId]);
  assert.ok(!Object.hasOwn(jobs[0],'result')&&!Object.hasOwn(jobs[0],'leaseToken'));
  assert.equal((await unix(devSocket,'/v1/dev/jobs',{limit:51})).status,400);
 }finally{
  await Promise.all([remote,local,dev].map(close));
  queue.close();
  await rm(folder,{recursive:true,force:true});
 }
});

test('development protocol validates all seven functions, operation fields, and boundary values',()=>{
 const uploadId=randomUUID(),targetJobId=randomUUID(),expectedSha256='a'.repeat(64);
 const start={op:'write_start',path:'hi.bin',totalBytes:67108864,expectedSha256,mode:'create'};
 const chunk={op:'write_chunk',uploadId,byteOffset:0,dataBase64:Buffer.alloc(262144).toString('base64')};
 const read={op:'read_chunk',path:'hi.bin',byteOffset:1};
 const cases:[keyof typeof devPolicies,unknown[],unknown[]][]=[
  ['dev.blob',[{op:'stat',path:'hi.bin'},read,start,chunk,{op:'write_commit',uploadId},{op:'write_abort',uploadId}],
   [{...start,path:'.VIDEO-CACHE/video'},{...start,path:'.dev-jobs'},{...start,totalBytes:67108865},{...start,mode:'append'},
    {...chunk,byteOffset:-1},{...chunk,dataBase64:'YQ!!'},{...chunk,dataBase64:'YR=='},{...chunk,dataBase64:''},
    {...chunk,dataBase64:Buffer.alloc(262145).toString('base64')},{...read,maxBytes:262145},{...read,maxBytes:0},
    {...read,expectedSha256:'x'.repeat(64)},{...read,byteOffset:Number.MAX_SAFE_INTEGER+1},
    {op:'write_abort',uploadId:'missing'},{op:'stat',path:'../outside'}]],
  ['dev.env',[{}],[{unexpected:true},[]]],
  ['dev.exec',[cpu,{...cpu,args:['','--foo'],cwd:'source',timeoutSec:900,env:{APP_NAME:'demo',PYTHONUTF8:'1',HF_HOME:''}}],
   [{...cpu,program:'sh'},{...cpu,cwd:'.dev-jobs/task'},{...cpu,env:{PATH:'/tmp'}},
    {...cpu,env:Object.fromEntries(Array.from({length:17},(_,i)=>['HF_VAR'+i,'a']))},{...cpu,env:{APP_NAME:'\0'}},
    {...cpu,args:['bad\0arg']},{...cpu,args:['x'.repeat(4097)]},{...cpu,args:Array(65).fill('x')},{...cpu,timeoutSec:901}]],
  ['dev.gpu_run',[cpu,{...cpu,timeoutSec:3600,env:{CUDA_VISIBLE_DEVICES:'0'}}],
   [{...cpu,cwd:'.Video-Cache/videos'},{...cpu,timeoutSec:3601},{...cpu,timeoutSec:4}]],
  ['dev.logs',[{targetJobId,byteOffset:0},{targetJobId,byteOffset:100,maxBytes:65536}],
   [{targetJobId,byteOffset:-1},{targetJobId,byteOffset:0,maxBytes:65537},{targetJobId:'_',byteOffset:0}]],
  ['dev.cancel',[{targetJobId},{targetJobId,reason:'x'.repeat(200)}],
   [{targetJobId,reason:'\0'},{targetJobId,reason:'x'.repeat(201)},{targetJobId:'-'}]],
  ['worker.manage',[{op:'status'},{op:'rollback'},{op:'stage_update',sourceDir:'stage/worker',version:'r.1_2-3'},{op:'apply_update',version:'r1'}],
   [{op:'stage_update',sourceDir:'.DEV-JOBS/x',version:'r1'},{op:'apply_update',version:'v/1'},
    {op:'apply_update',version:'x'.repeat(49)},{op:'rollback',version:'r1'},{op:'stage_update',sourceDir:'.',version:'r1'}]],
 ];
 for(const [name,valid,invalid] of cases){
  const policy=devPolicies[name];
  for(const args of valid)assert.ok(policy.args(args),name);
  for(const args of invalid)assert.throws(()=>policy.args(args),/WINDOWS_WORKSPACE_INVALID_(?:PATH|ARGS)/,name);
  assert.deepEqual(policy.result({}, {ok:true,value:42}),{ok:true,value:42});
  assert.doesNotThrow(()=>policy.result({},{ok:false,error:{code:'x'.repeat(128),message:'x'.repeat(4096)}}));
  for(const result of [null,{ok:1},{ok:false},{ok:false,error:{code:'',message:'failed'}},
   {ok:false,error:{code:'x'.repeat(129),message:'failed'}},{ok:false,error:{code:'failed',message:''}}]){
   assert.throws(()=>policy.result({},result),/WINDOWS_WORKSPACE_INVALID_RESULT/,name);
  }
 }
 assert.equal(devPolicies['dev.blob'].args(read).maxBytes,131072);
 assert.equal(devPolicies['dev.exec'].args(cpu).timeoutSec,180);
 assert.equal(devPolicies['dev.gpu_run'].args(cpu).timeoutSec,600);
 assert.equal(devPolicies['dev.logs'].args({targetJobId,byteOffset:0}).maxBytes,32768);
 assert.equal(devPolicies['dev.blob'].retryable(read),true);
 assert.equal(devPolicies['dev.blob'].retryable(start),false);
 for(const name of ['dev.exec','dev.gpu_run','dev.cancel','worker.manage'] as const)assert.equal(devPolicies[name].retryable({}),false);
 for(const name of ['dev.env','dev.logs'] as const)assert.equal(devPolicies[name].retryable({}),true);
});

function startCli(executable:string,args:string[],env=process.env){
 const child=spawn(executable,args,{env,stdio:['ignore','pipe','pipe']});
 let stdout='',stderr='';
 child.stdout.setEncoding('utf8').on('data',text=>stdout+=text);
 child.stderr.setEncoding('utf8').on('data',text=>stderr+=text);
 const done=once(child,'close').then(([code,signal])=>({code,signal,stdout,stderr}));
 return {child,done};
}

function runCli(socket:string,...args:string[]){
 return startCli(process.execPath,[fileURLToPath(command),...args],{...process.env,FISH_WINDOWS_DEV_SOCKET:socket});
}

test('winws splits binary transfers, preserves an existing download on mismatch, and aborts a failed upload',async()=>{
 const folder=await mkdtemp(path.join(tempBase,'fish-cli-transfer-')),socket=path.join(folder,'mock.sock');
 const local=path.join(folder,'input.bin'),download=path.join(folder,'download.bin');
 const contents=Buffer.concat([Buffer.alloc(262144,0x89),Buffer.from('end 🐟\0','utf8')]);
 const uploadId=randomUUID(),received:Buffer[]=[];
 const commands:string[]=[];
 let saved=Buffer.alloc(0),expected='',fail=false,corrupt=false;
 const mock=createServer(async(req,res)=>{
  const args=await readArgs(req);
  const {op}=args;
  commands.push(op);
  let result:object={ok:true};
  if(op==='write_start'){
   expected=args.expectedSha256;
   assert.equal(args.totalBytes,contents.length);
   assert.equal(expected,sha(contents));
   assert.equal(args.mode,'create');
   received.length=0;
   result={ok:true,uploadId};
  }else if(op==='write_chunk'){
   assert.equal(args.uploadId,uploadId);
   assert.equal(args.byteOffset,received.reduce((n,b)=>n+b.length,0));
   if(fail)result={ok:false,error:{code:'write_failed',message:'mock disk full'}};
   else received.push(Buffer.from(args.dataBase64,'base64'));
  }else if(op==='write_commit'){
   saved=Buffer.concat(received);
   assert.equal(sha(saved),expected);
   result={ok:true,sha256:expected};
  }else if(op==='stat'){
   result={ok:true,totalBytes:saved.length,sha256:expected};
  }else if(op==='read_chunk'){
   const {byteOffset,maxBytes}=args;
   assert.equal(args.expectedSha256,expected);
   const data=Buffer.from(saved.subarray(byteOffset,byteOffset+maxBytes));
   if(corrupt&&byteOffset===0)data[0]^=1;
   result={ok:true,dataBase64:data.toString('base64'),byteOffset,nextByteOffset:byteOffset+data.length};
  }else assert.equal(op,'write_abort');
  reply(res,result);
 });
 try{
  await once(mock.listen(socket),'listening');
  await writeFile(local,contents);
  const push=await runCli(socket,'push',local,'folder/input.bin','--mode','create','--json').done;
  assert.equal(push.code,0,push.stderr||push.stdout);
  assert.deepEqual(commands.splice(0),['write_start','write_chunk','write_chunk','write_commit']);
  assert.equal(JSON.parse(push.stdout).sha256,sha(contents));
  const pull=await runCli(socket,'pull','folder/input.bin',download,'--json').done;
  assert.equal(pull.code,0,pull.stderr||pull.stdout);
  assert.deepEqual(await readFile(download),contents);
  assert.deepEqual(commands.splice(0),['stat','read_chunk','read_chunk']);
  corrupt=true;
  const badDownload=await runCli(socket,'pull','folder/input.bin',download,'--json').done;
  assert.equal(badDownload.code,1);
  assert.match(JSON.parse(badDownload.stdout).error.message,/failed SHA-256/);
  assert.deepEqual(await readFile(download),contents);
  commands.length=0;
  fail=true;
  const badUpload=await runCli(socket,'push',local,'folder/input.bin','--mode','create','--json').done;
  assert.equal(badUpload.code,1);
  assert.equal(JSON.parse(badUpload.stdout).error.code,'write_failed');
  assert.deepEqual(commands,['write_start','write_chunk','write_abort']);
 }finally{await close(mock);await rm(folder,{recursive:true,force:true});}
});

async function readJson(req:NodeJS.ReadableStream){
 const chunks:Buffer[]=[];
 for await(const chunk of req)chunks.push(Buffer.from(chunk));
 return JSON.parse(Buffer.concat(chunks).toString());
}
async function readArgs(req:NodeJS.ReadableStream){
 return (await readJson(req)).args;
}
function reply(res:import('node:http').ServerResponse,result:object,extra={}){
 res.setHeader('Content-Type','application/json');
 res.end(JSON.stringify({ok:true,jobId:randomUUID(),status:'succeeded',result,...extra}));
}

test('winws runs the selected lane, streams logs, and cancels the original job on SIGINT',async()=>{
 const folder=await mkdtemp(path.join(tempBase,'fish-cli-exec-')),socket=path.join(folder,'mock.sock');
 const jobId=randomUUID(),lines=Buffer.from('hello 🐟\ndone\n'),split=Buffer.from('hello ').length+2;
 const requests:{name:string;args:any}[]=[];
 let logged=false,cancelling=false,notify=()=>{};
 const leased=()=>({jobId,function:'dev.gpu_run',status:'leased'});
 const mock=createServer(async(req,res)=>{
  const body=await readJson(req);
  if(req.url==='/v1/dev/status'){
   assert.equal(body.jobId,jobId);
   if(cancelling||!logged){
    reply(res,{},leased());
    if(cancelling)notify();
   }else reply(res,{ok:true,exitCode:7},{jobId,function:'dev.gpu_run'});
   return;
  }
  requests.push({name:body.function,args:body.args});
  if(body.function==='dev.logs'){
   assert.equal(body.args.targetJobId,jobId);
   const {byteOffset}=body.args;
   const chunk=lines.subarray(byteOffset,byteOffset===0?split:lines.length);
   logged=true;
   return reply(res,{ok:true,byteOffset,dataBase64:chunk.toString('base64')});
  }
  if(body.function==='dev.cancel')return reply(res,{ok:true});
  assert.ok(body.function==='dev.gpu_run'||body.function==='dev.exec');
  return reply(res,{},leased());
 });
 try{
  await once(mock.listen(socket),'listening');
  const ran=await runCli(socket,'--json','run','--gpu','--cwd','jobs','--env','NODE_ENV=test','--','python-video','script.py','--json').done;
  assert.equal(ran.code,7,ran.stdout+ran.stderr);
  assert.equal(ran.stderr,lines.toString());
  assert.equal(JSON.parse(ran.stdout).jobId,jobId);
  assert.deepEqual(requests[0],{name:'dev.gpu_run',args:{program:'python-video',args:['script.py','--json'],cwd:'jobs',env:{NODE_ENV:'test'},timeoutSec:600}});
  assert.deepEqual(requests.slice(1).map(item=>item.args.byteOffset),[0,split,lines.length,lines.length]);
  const loggedAgain=await runCli(socket,'logs',jobId,'--json').done;
  assert.equal(loggedAgain.code,0);
  const chunks=loggedAgain.stdout.trim().split('\n').map(line=>Buffer.from(JSON.parse(line).dataBase64,'base64'));
  assert.deepEqual(Buffer.concat(chunks),lines);

  cancelling=true;
  const wait=new Promise<void>(resolve=>{notify=resolve;});
  const running=runCli(socket,'run','--json','--','python','wait.py');
  try{
   await Promise.race([wait,running.done.then(result=>{throw new Error(result.stdout+result.stderr);})]);
   running.child.kill('SIGINT');
   const stopped=await running.done;
   assert.equal(stopped.code,130,stopped.stdout+stopped.stderr);
   assert.equal(JSON.parse(stopped.stdout).jobId,jobId);
   assert.deepEqual(requests.at(-1),{name:'dev.cancel',args:{targetJobId:jobId,reason:'winws received SIGINT'}});
  }finally{if(running.child.exitCode===null)running.child.kill('SIGKILL');}
 }finally{await close(mock);await rm(folder,{recursive:true,force:true});}
});

test('winws logs accepts text and follows the byte cursor returned by the worker',async()=>{
 const folder=await mkdtemp(path.join(tempBase,'fish-cli-log-text-')),socket=path.join(folder,'mock.sock');
 const jobId=randomUUID(),offsets:number[]=[];
 let invalidOffset:number|undefined;
 const mock=createServer(async(req,res)=>{
  const body=await readJson(req);
  if(req.url==='/v1/dev/status')return reply(res,{ok:true,exitCode:0},{jobId});
  const {byteOffset}=body.args;
  offsets.push(byteOffset);
  // Decoding one invalid input byte as U+FFFD expands the output to three bytes.
  const text=byteOffset===0?'鱼�':byteOffset===4?'\n':'';
  const nextByteOffset=invalidOffset??(byteOffset===0?4:5);
  reply(res,{ok:true,text,nextByteOffset});
 });
 try{
  await once(mock.listen(socket),'listening');
  const logged=await runCli(socket,'logs',jobId,'--json').done;
  assert.equal(logged.code,0,logged.stderr||logged.stdout);
  assert.deepEqual(offsets,[0,4,5]);
  const chunks=logged.stdout.trim().split('\n').map(line=>JSON.parse(line));
  assert.deepEqual(chunks.map(chunk=>chunk.byteOffset),[0,4]);
  assert.equal(Buffer.concat(chunks.map(chunk=>Buffer.from(chunk.dataBase64,'base64'))).toString(),'鱼�\n');
  for(const offset of [-1,0,65537]){
   invalidOffset=offset;
   const result=await runCli(socket,'logs',jobId).done;
   assert.equal(result.code,1);
   assert.match(result.stderr,/Invalid log offset/);
  }
 }finally{await close(mock);await rm(folder,{recursive:true,force:true});}
});

test('winws run and logs --follow wait through LOG_NOT_FOUND and surface the task error or tail',async()=>{
 const folder=await mkdtemp(path.join(tempBase,'fish-cli-log-race-')),socket=path.join(folder,'mock.sock');
 const jobId=randomUUID();
 const problem={code:'PROCESS_START_FAILED',message:'Could not start the Windows process'};
 const tail='Windows output from the receipt\n';
 let statusCalls=0,logCalls=0,terminalLogCalls=0,failed=true,completed=false;
 const mock=createServer(async(req,res)=>{
  const body=await readJson(req);
  if(req.url==='/v1/dev/status'){
   if(++statusCalls===1)return reply(res,{},{jobId,status:'leased'});
   completed=true;
   return reply(res,failed?{ok:false,error:problem}:{ok:true,exitCode:0,tail},{jobId});
  }
  if(body.function==='dev.exec')return reply(res,{},{jobId,status:'queued'});
  assert.equal(body.function,'dev.logs');
  logCalls++;
  if(completed)terminalLogCalls++;
  reply(res,{ok:false,error:{code:'LOG_NOT_FOUND',message:'The log file has not been created'}});
 });
 try{
  await once(mock.listen(socket),'listening');
  for(const args of [['run','--','python'],['logs',jobId,'--follow']]){
   for(const shouldFail of [true,false]){
    failed=shouldFail;
    completed=false;
    statusCalls=logCalls=terminalLogCalls=0;
    const result=await runCli(socket,'--json',...args).done;
    assert.equal(statusCalls,2,result.stderr||result.stdout);
    assert.ok(logCalls-terminalLogCalls>=1);
    if(failed){
     assert.equal(result.code,1);
     assert.deepEqual(JSON.parse(result.stdout).error,problem);
     assert.equal(JSON.parse(result.stdout).jobId,jobId);
     assert.equal(terminalLogCalls,0);
    }else{
     assert.equal(result.code,0,result.stderr||result.stdout);
     assert.equal(terminalLogCalls,1);
     const output=JSON.parse(result.stdout);
     assert.equal(output.jobId,jobId);
     if(args[0]==='run')assert.equal(result.stderr,tail);
     else assert.equal(Buffer.from(output.dataBase64,'base64').toString(),tail);
    }
   }
  }
 }finally{await close(mock);await rm(folder,{recursive:true,force:true});}
});

test('winws wrapper runs with an empty environment and the system PATH',async t=>{
 if(!['/srv/deepseekfish/app/runtime/tools/node/bin/node','/usr/bin/node','/bin/node'].some(existsSync)){
  t.skip('No Node.js executable accessible with the production launcher or system PATH');
  return;
 }
 const folder=await mkdtemp(path.join(tempBase,'fish-cli-launch-')),socket=path.join(folder,'mock.sock');
 const status={ok:true,protocolVersion:1,workerOnline:true};
 const mock=createServer((req,res)=>{
  assert.equal(req.url,'/v1/status');
  res.end(JSON.stringify(status));
 });
 try{
  await once(mock.listen(socket),'listening');
  const wrapper=fileURLToPath(new URL('../../scripts/winws',import.meta.url));
  const launched=await startCli('/usr/bin/env',['-i','PATH=/usr/bin:/bin',
   'FISH_WINDOWS_DEV_SOCKET='+socket,wrapper,'status','--json']).done;
  assert.equal(launched.code,0,launched.stderr||launched.stdout);
  assert.deepEqual(JSON.parse(launched.stdout),status);
 }finally{await close(mock);await rm(folder,{recursive:true,force:true});}
});
