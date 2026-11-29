import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {createServer,request,type Server} from 'node:http';
import sharp from 'sharp';
import {fixture} from './helpers.js';
import {Store} from '../src/storage/db.js';
import {MediaGallery} from '../src/web/media.js';
import {createWebApp} from '../src/web/app.js';
import {webServer} from '../src/web/server.js';
import {tailnetGateway} from '../src/web/tailnet.js';
import {cacheGroupNames} from '../src/memory/group-names.js';
import {MAX_IMAGE_BYTES} from '../src/image/limits.js';

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMwmnnmPwAFLwKXS3qtSwAAAABJRU5ErkJggg==','base64');
const params=(values:Record<string,string>={})=>new URLSearchParams(values);
function write(root:string,relative:string,bytes:Buffer){const file=path.join(root,relative);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,bytes);return file;}
function mediaSchema(store:Store){store.db.exec('CREATE TABLE qq_media(id TEXT PRIMARY KEY,conversation TEXT,sender TEXT,path TEXT,bytes INTEGER,meta TEXT,observed INTEGER,meme INTEGER,description TEXT,tags TEXT,last_sent INTEGER)');}
function addMedia(root:string,store:Store,index:number,options:{conversation?:string;meme?:boolean;meta?:Record<string,unknown>;description?:string;tags?:string[];bytes?:Buffer;ext?:string;missing?:boolean;recordedBytes?:number;observed?:number;lastSent?:number;path?:string}={}){
 const id='media-'+index.toString(16).padStart(32,'0'),relative='runtime/memory/media/'+id+'/original.'+(options.ext??'png'),bytes=options.bytes??png;
 const file=options.missing?path.join(root,relative):write(root,relative,bytes);
 store.db.prepare('INSERT INTO qq_media VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(id,options.conversation??'12345','20002',options.path??relative,
  options.recordedBytes??bytes.length,JSON.stringify(options.meta??{}),options.observed??index,Number(options.meme??false),options.description??'图片 '+index,JSON.stringify(options.tags??[]),options.lastSent??0);
 return {id,file,relative,bytes};
}
const animation=(format:'gif'|'webp')=>sharp(Buffer.concat([Buffer.alloc(16*16*3,0),Buffer.alloc(16*16*3,255)]),{raw:{width:16,height:32,channels:3,pageHeight:16}}).toFormat(format,{delay:[100,200],loop:0}).toBuffer();

test('media gallery tolerates absent tables without creating a catalog or touching files',async()=>{
 const f=fixture();try{
  const schema=f.store.db.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all(),files=fs.readdirSync(f.root),gallery=new MediaGallery(f.root,f.store,f.store);
  for(const tab of ['media','generated','character']){
   const result=await gallery.list(params({tab}));assert.equal(result.total,0);assert.deepEqual(result.items,[]);assert.deepEqual(result.conversations,[]);
   assert.deepEqual(result.stats,{total:0,memes:0,nonMemes:0,web:0,collected:0,received:0,totalBytes:0,storageLimitBytes:536870912,missingFiles:0,generatedTotal:0,characterTotal:0});
  }
  for(const kind of ['media','generated','character'])assert.throws(()=>gallery.file(kind,'../../etc/passwd'),/MEDIA_NOT_FOUND/);
  assert.deepEqual(f.store.db.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all(),schema);assert.deepEqual(fs.readdirSync(f.root),files);
 }finally{f.cleanup();}
});

test('media gallery lists, filters, searches, sorts and paginates scoped images with redacted metadata and file health',async()=>{
 const f=fixture();try{
  mediaSchema(f.store);cacheGroupNames(f.store,[{group_id:'12345',group_name:'猫猫群'}]);
  const one=addMedia(f.root,f.store,1,{description:'猫猫三连',tags:['开心'],meme:true,lastSent:500});
  const two=addMedia(f.root,f.store,2,{conversation:'private:20002',meta:{web:{url:'https://account:password@example.com/cat.png?rkey=secret-rkey&skey=secret-skey&token=secret-token#hidden'}},description:'网页猫猫 '+f.root+'/secret.png token=private-token /srv/private/file /data/private/file C:\\private\\file',tags:['rkey=private-rkey','网页']});
  const three=addMedia(f.root,f.store,3,{meme:true,meta:{sourceImageId:'generated-source-id'},description:'收藏图片'});
  const missing=addMedia(f.root,f.store,4,{missing:true});
  const mismatch=addMedia(f.root,f.store,5,{recordedBytes:png.length+1});
  const invalid=addMedia(f.root,f.store,6,{bytes:Buffer.alloc(200,5)});
  const snapshot=f.store.db.prepare('SELECT * FROM qq_media ORDER BY id').all(),mtime=fs.statSync(one.file).mtimeMs;
  const gallery=new MediaGallery(f.root,f.store,f.store),all=await gallery.list(params());
  assert.deepEqual(all.items.map(item=>item.id),[invalid.id,mismatch.id,missing.id,three.id,two.id,one.id]);
  assert.equal(all.items.find(item=>item.id===one.id)?.conversationLabel,'猫猫群');
  assert.equal(all.items.find(item=>item.id===one.id)?.width,1);assert.equal(all.items.find(item=>item.id===one.id)?.height,1);
  assert.equal(all.items.find(item=>item.id===missing.id)?.fileStatus,'missing');assert.equal(all.items.find(item=>item.id===mismatch.id)?.fileStatus,'size_mismatch');assert.equal(all.items.find(item=>item.id===invalid.id)?.fileStatus,'invalid');
  const webpage=all.items.find(item=>item.id===two.id)!;assert.equal(webpage.sourceUrl,'https://example.com/cat.png');
  const serialized=JSON.stringify(all);for(const value of [f.root,'/srv/private','/data/private','C:\\\\private','secret-rkey','secret-skey','secret-token','private-token','private-rkey','account:password'])assert.ok(!serialized.includes(value),value);
  assert.deepEqual({...all.stats,totalBytes:0},{total:6,memes:2,nonMemes:4,web:1,collected:1,received:4,totalBytes:0,storageLimitBytes:536870912,missingFiles:1,generatedTotal:0,characterTotal:0});
  assert.equal(all.stats.totalBytes,snapshot.reduce((sum,row)=>sum+Number(row.bytes),0));
  for(const [filter,expected] of Object.entries({meme:[three.id,one.id],image:[invalid.id,mismatch.id,missing.id,two.id],web:[two.id],collected:[three.id],received:[invalid.id,mismatch.id,missing.id,one.id],broken:[invalid.id,mismatch.id,missing.id]})){
   assert.deepEqual((await gallery.list(params({filter}))).items.map(item=>item.id),expected,filter);
  }
  for(const [q,id] of [['三连',one.id],['开心',one.id],['example.com',two.id],['generated-source-id',three.id],[two.id,two.id],['private:20002',two.id]])assert.deepEqual((await gallery.list(params({q}))).items.map(item=>item.id),[id]);
  assert.equal((await gallery.list(params({conversation:'private:20002'}))).total,1);
  assert.equal((await gallery.list(params({sort:'last_sent_desc'}))).items[0].id,one.id);assert.equal((await gallery.list(params({sort:'observed_asc'}))).items[0].id,one.id);
  assert.equal((await gallery.list(params({sort:'bytes_desc'}))).items[0].id,invalid.id);
  const page=await gallery.list(params({offset:'2',limit:'2'}));assert.deepEqual(page.items.map(item=>item.id),[missing.id,three.id]);assert.equal(page.hasMore,true);
  assert.equal((await gallery.list(params({offset:'6'}))).hasMore,false);
  const invalidQueries:Record<string,string>[]=[{tab:'other'},{filter:'delete'},{sort:'path'},{offset:'-1'},{offset:'1.5'},{offset:'9007199254740992'},{limit:'0'},{limit:'61'},{q:'x'.repeat(121)},{path:'/etc/passwd'}];
  for(const input of invalidQueries)await assert.rejects(gallery.list(params(input)),/MEDIA_QUERY_INVALID/);
  await assert.rejects(gallery.list(new URLSearchParams('tab=media&tab=generated')),/MEDIA_QUERY_INVALID/);
  assert.deepEqual(f.store.db.prepare('SELECT * FROM qq_media ORDER BY id').all(),snapshot);assert.equal(fs.statSync(one.file).mtimeMs,mtime);
  fs.unlinkSync(one.file);assert.equal((await gallery.list(params({q:one.id}))).items[0].fileStatus,'missing','cached health must notice deleted files');
 }finally{f.cleanup();}
});

test('media bytes preserve animation and reject missing, tampered, linked, oversized and non-image targets',async()=>{
 const f=fixture();try{
  mediaSchema(f.store);const gallery=new MediaGallery(f.root,f.store,f.store);
  for(const [index,ext] of ['gif','webp'].entries()){
   const bytes=await animation(ext as 'gif'|'webp'),item=addMedia(f.root,f.store,index+1,{bytes,ext});
   write(f.root,'runtime/memory/media/'+item.id+'/frame-0.png',png);
   assert.deepEqual(gallery.file('media',item.id),bytes);assert.deepEqual(gallery.file('media',item.id,true),png);
   const entry=(await gallery.list(params({q:item.id}))).items[0];assert.equal(entry.animated,true);assert.equal(entry.frames,2);assert.equal(entry.width,16);assert.equal(entry.height,16);assert.equal(entry.durationMs,300);
  }
  const cases=[addMedia(f.root,f.store,10,{missing:true}),addMedia(f.root,f.store,11,{recordedBytes:1}),addMedia(f.root,f.store,12,{bytes:Buffer.alloc(90)}),
   addMedia(f.root,f.store,13,{path:'runtime/memory/media/../../outside.png'}),addMedia(f.root,f.store,14,{path:f.root+'/outside.png'}),
   addMedia(f.root,f.store,15,{path:'runtime/memory/media/media-'+('f'.repeat(32))+'/original.png'})];
  const linked=addMedia(f.root,f.store,16),hard=addMedia(f.root,f.store,17),large=addMedia(f.root,f.store,18),badPreview=addMedia(f.root,f.store,19);
  fs.unlinkSync(linked.file);fs.symlinkSync(cases[1].file,linked.file);fs.linkSync(hard.file,hard.file+'.copy');fs.truncateSync(large.file,MAX_IMAGE_BYTES+1);
  write(f.root,'runtime/memory/media/'+badPreview.id+'/frame-0.png',Buffer.alloc(80));
  for(const item of [...cases,linked,hard,large])assert.throws(()=>gallery.file('media',item.id),/MEDIA_(?:INVALID|NOT_FOUND)/);
  assert.throws(()=>gallery.file('media',badPreview.id,true),/MEDIA_INVALID/);
  assert.deepEqual(gallery.file('media',badPreview.id),png);
  for(const id of ['../../etc/passwd',cases[0].file,'media-'+('A'.repeat(32)),png.toString('base64')])assert.throws(()=>gallery.file('media',id),/MEDIA_NOT_FOUND/);
  assert.throws(()=>gallery.file('other',badPreview.id),/MEDIA_NOT_FOUND/);
  const rows=await gallery.list(params({filter:'broken'}));assert.ok(rows.items.some(row=>row.id===hard.id&&row.fileStatus==='invalid'));assert.ok(rows.items.some(row=>row.id===large.id&&row.fileStatus==='invalid'));
 }finally{f.cleanup();}
});

test('generated images use completed QQ and WebUI catalogs while character references use safe enumeration',async()=>{
 const f=fixture(),webStore=new Store(f.root,'gallery-web.sqlite');try{
  const gallery=new MediaGallery(f.root,webStore,f.store);
  f.store.db.exec('CREATE TABLE qq_image_requests(conversation TEXT,message_id TEXT,state TEXT,image_id TEXT,error TEXT)');
  webStore.db.exec('CREATE TABLE web_images(id TEXT PRIMARY KEY,sid TEXT,turn_id TEXT,plan TEXT,manifest TEXT,mock INTEGER,created INTEGER)');
  const qq=randomUUID(),web=randomUUID(),missing=randomUUID(),failed=randomUUID(),bad=randomUUID();
  const gif=await animation('gif');write(f.root,'runtime/outputs/'+qq+'/image.gif',gif);write(f.root,'runtime/outputs/'+web+'/image.png',png);write(f.root,'runtime/outputs/'+failed+'/image.png',png);write(f.root,'runtime/outputs/'+bad+'/image.png',png);
  for(const [id,state] of [[qq,'completed'],[missing,'completed'],[failed,'failed']])f.store.db.prepare('INSERT INTO qq_image_requests VALUES (?,?,?,?,?)').run('12345','message-'+id,state,id,'');
  for(const [id,size] of [[web,png.length],[bad,png.length+1]] as const)webStore.db.prepare('INSERT INTO web_images VALUES (?,?,?,?,?,?,?)').run(id,'session1','turn1',JSON.stringify({subject:'生成的猫猫'}),JSON.stringify({name:'image.png',bytes:size}),1,100);
  const result=await gallery.list(params({tab:'generated'}));assert.equal(result.total,4);assert.equal(result.stats.generatedTotal,4);
  assert.equal(result.items.find(item=>item.id===qq)?.frames,2);assert.equal(result.items.find(item=>item.id===missing)?.fileStatus,'missing');assert.equal(result.items.find(item=>item.id===bad)?.fileStatus,'size_mismatch');
  assert.equal((await gallery.list(params({tab:'generated',q:'生成的猫猫'}))).total,2);assert.deepEqual(gallery.file('generated',qq),gif);assert.deepEqual(gallery.file('generated',web),png);
  assert.throws(()=>gallery.file('generated',failed),/MEDIA_NOT_FOUND/);assert.throws(()=>gallery.file('generated',bad),/MEDIA_INVALID/);
  assert.throws(()=>gallery.file('generated','generated-'+qq),/MEDIA_NOT_FOUND/);
  const runtimePng=await sharp({create:{width:2,height:3,channels:3,background:'blue'}}).png().toBuffer();
  write(f.root,'assets/character/whalechan-reference.png',png);write(f.root,'runtime/character/whalechan-reference.png',runtimePng);
  write(f.root,'assets/character/alternate.png',png);write(f.root,'runtime/character/nested/hidden.png',png);write(f.root,'assets/character/not-image.txt',png);
  const characters=await gallery.list(params({tab:'character'}));assert.equal(characters.total,2);assert.equal(characters.stats.characterTotal,2);
  assert.deepEqual(gallery.file('character','character'),runtimePng);
  const extraId='asset-'+createHash('sha256').update('assets/character/alternate.png').digest('hex').slice(0,20);
  assert.deepEqual(gallery.file('character',extraId),png);assert.throws(()=>gallery.file('character','assets/character/alternate.png'),/MEDIA_NOT_FOUND/);
  const linked=path.join(f.root,'assets/character/linked.png');fs.symlinkSync(path.join(f.root,'assets/character/alternate.png'),linked);
  const linkedId='asset-'+createHash('sha256').update('assets/character/linked.png').digest('hex').slice(0,20);assert.throws(()=>gallery.file('character',linkedId),/MEDIA_INVALID/);
  assert.ok(!JSON.stringify(characters).includes(f.root));
 }finally{webStore.close();f.cleanup();}
});

test('media HTTP routes require authentication, expose immutable bytes with ETags, and offer no mutation route',async()=>{
 const f=fixture(),app=createWebApp(f.root,true),botStore=new Store(f.root,'webui-mock-budget.sqlite');
 const port=23000+Math.floor(Math.random()*15000),{server}=webServer(app,port);server.listen(port,'127.0.0.1');await once(server,'listening');
 const base='http://127.0.0.1:'+port,headers={Authorization:'Bearer '+app.token};
 try{
  mediaSchema(botStore);const item=addMedia(f.root,botStore,1);
  const file='/api/media/file?'+params({kind:'media',id:item.id});
  for(const route of ['/api/media',file]){
   assert.equal((await fetch(base+route)).status,401);assert.equal((await fetch(base+route,{headers:{Authorization:'Bearer wrong'}})).status,401);
   assert.equal((await fetch(base+route,{headers:{...headers,Origin:'https://evil.example'}})).status,403);
  }
  const listed=await fetch(base+'/api/media',{headers});assert.equal(listed.status,200);assert.equal((await listed.json()).items[0].id,item.id);
  const response=await fetch(base+file,{headers});assert.equal(response.status,200);assert.deepEqual(Buffer.from(await response.arrayBuffer()),png);
  assert.equal(response.headers.get('content-type'),'image/png');assert.equal(response.headers.get('x-content-type-options'),'nosniff');assert.equal(response.headers.get('content-security-policy'),"default-src 'none'; sandbox");assert.equal(response.headers.get('cache-control'),'private, no-cache');
  const etag=response.headers.get('etag')!;assert.equal(etag,'"'+createHash('sha256').update(png).digest('hex')+'"');
  for(const value of [etag,'W/'+etag,'"other", '+etag,'*']){const cached=await fetch(base+file,{headers:{...headers,'If-None-Match':value}});assert.equal(cached.status,304);assert.equal((await cached.arrayBuffer()).byteLength,0);}
  for(const route of ['/api/media',file])assert.ok((await fetch(base+route,{method:'POST',headers})).status>=400);
  for(const suffix of ['&path=/etc/passwd','&preview=yes','&id='+item.id])assert.equal((await fetch(base+file+suffix,{headers})).status,400);
  botStore.db.prepare('UPDATE qq_media SET path=? WHERE id=?').run('runtime/outputs/another/image.png',item.id);
  const tampered=await fetch(base+file,{headers});assert.equal(tampered.status,400);const failure=await tampered.text();assert.match(failure,/MEDIA_INVALID/);assert.ok(!failure.includes(f.root));
 }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));botStore.close();await app.close();f.cleanup();}
});

test('the media inspector is reachable from the sidebar and has its own dialog and script',()=>{
 const html=fs.readFileSync(new URL('../../src/web/public/index.html',import.meta.url),'utf8');
 assert.match(html,/id="media-button"/);assert.match(html,/<dialog id="media-dialog"/);assert.match(html,/<script src="\/media.js\?v=1" defer><\/script>/);
});

test('media routes pass through the Tailnet gateway only for same-origin GET requests and preserve cache validators',async()=>{
 const publicHost='100.100.25.7:17863';let seenUrl='',seenTag:string|undefined,count=0;
 const upstream=createServer((req,res)=>{
  count++;seenUrl=req.url??'';seenTag=req.headers['if-none-match'];
  res.writeHead(200,{'content-type':'application/json'});res.end('{}');
 });
 const listen=async(server:Server)=>{server.listen(0,'127.0.0.1');await once(server,'listening');return (server.address() as import('node:net').AddressInfo).port;};
 const upstreamPort=await listen(upstream),gateway=tailnetGateway(publicHost,upstreamPort),port=await listen(gateway);
 const call=(url:string,headers:Record<string,string>={},method='GET')=>new Promise<number>((resolve,reject)=>{
  const req=request({hostname:'127.0.0.1',port,path:url,method,headers:{Host:publicHost,...headers}},res=>{
   res.resume();res.on('end',()=>resolve(res.statusCode!));
  });req.on('error',reject);req.end();
 });
 try{
  for(const route of ['/media.js','/api/media?tab=media&filter=meme','/api/media/file?kind=media&id=media-'+('a'.repeat(32))+'&preview=1']){
   assert.equal(await call(route,{Origin:'http://'+publicHost,'If-None-Match':'"image-etag"'}),200);
   assert.equal(seenUrl,route);assert.equal(seenTag,'"image-etag"');const accepted=count;
   assert.equal(await call(route,{},'POST'),403);
   assert.equal(await call(route,{Origin:'https://evil.example'}),403);
   assert.equal(await call(route,{'sec-fetch-site':'cross-site'}),403);
   assert.equal(count,accepted,'rejected requests must not reach the upstream');
  }
 }finally{
  gateway.closeAllConnections();upstream.closeAllConnections();
  await Promise.all([new Promise<void>(resolve=>gateway.close(()=>resolve())),new Promise<void>(resolve=>upstream.close(()=>resolve()))]);
 }
});
