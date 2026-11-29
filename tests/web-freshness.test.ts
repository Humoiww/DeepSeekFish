import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './helpers.js';
import {browsePage} from '../src/search/public-web.js';
import {SearchService,searchEvidence,type SearchProvider} from '../src/search/provider.js';
import {FishError,type ChatMessage} from '../src/types.js';
import {inputBound,BudgetedModel} from '../src/agent/model.js';
import {knowledgeTokens} from '../src/memory/knowledge.js';
import {BudgetError} from '../src/budget/ledger.js';
import {ProviderError} from '../src/diagnostics.js';
import {webTools,browseTools} from '../src/search/tools.js';

test('paid fetch rejects all direct image extensions before cache, reservations, provider calls or billing',async t=>{
 const f=fixture({search:true});let calls=0,charges=0;
 const service=new SearchService({async search(){return [];},async fetch(url){calls++;return {url,title:'text',content:'body',truncated:false,fetchedAt:new Date().toISOString()};}},f.ledger,f.cfg);
 try{
  const reservations=f.store.db.prepare('SELECT COUNT(*) AS n FROM reservations').get();
  const used=f.ledger.costSummary().used;
  // Any cache read or reservation would touch this database method and fail the test.
  const prepare=t.mock.method(f.store.db,'prepare',()=>{throw Error('image URLs must be rejected before ledger/cache access');});
  try{
   for(const ext of ['png','jpg','jpeg','gif','webp','bmp','ico','svg','avif','PNG','JpEg','AVIF']){
    for(const fresh of [false,true])await assert.rejects(service.fetch('https://example.com/public.'+ext+'?download=1#original','g','u',0,fresh,()=>{charges++;}),error=>{
     assert.ok(error instanceof ProviderError);assert.equal(error.code,'FETCH_IMAGE_URL_NOT_SUPPORTED');assert.equal(error.diagnostic.stage,'fetch_page');
     assert.match(String(error.diagnostic.reason),/download_image/);return true;
    });
   }
  }finally{prepare.mock.restore();}
  assert.equal(calls,0);assert.equal(charges,0);assert.equal(f.ledger.costSummary().used,used);
  assert.deepEqual(f.store.db.prepare('SELECT COUNT(*) AS n FROM reservations').get(),reservations);
  await service.fetch('https://example.com/article?image=cover.jpg','g','u');assert.equal(calls,1);assert.equal(f.ledger.costSummary().used,used+0.005);
 }finally{f.cleanup();}
});
test('web tools describe free-first browsing and manual paid text-only fallback',()=>{
 const browse=browseTools.find(tool=>tool.function.name==='browse_page')!.function.description;
 const fetch=webTools.find(tool=>tool.function.name==='fetch_page')!.function.description;
 assert.match(browse,/免费/);assert.match(browse,/优先/);assert.match(browse,/不会自动/);
 assert.match(fetch,/付费/);assert.match(fetch,/最后兜底/);assert.match(fetch,/不能抓取图片/);
});

test('browse_page 遇到 B 站单视频 412 时保留错误并提供带 BV 号的工具入口',async()=>{
 const bvid='BV18m1KzeEbi';
 const reader=async()=>{throw new FishError('WEB_HTTP_412');};
 const video=await browsePage('https://www.bilibili.com/video/'+bvid+'/?p=1',0,undefined,reader);
 assert.equal(video.status,'unavailable');
 assert.ok('notice' in video&&'unavailable' in video);
 assert.ok(String(video.notice).includes("bilibili_discover(mode='video_info', bvid='"+bvid+"')"));
 assert.ok(String(video.notice).includes("video_prepare(bvid='"+bvid+"')"));
 assert.deepEqual(video.unavailable,[{url:'https://api.bilibili.com/x/web-interface/view?bvid='+bvid,error:'WEB_HTTP_412'}]);
 const homepage=await browsePage('https://www.bilibili.com/',0,undefined,reader);
 assert.ok('notice' in homepage);
 assert.doesNotMatch(String(homepage.notice),/video_prepare|bilibili_discover/);
});

test('search timestamps survive caching; explicit refresh is charged once; index is not latest evidence',async()=>{
 const f=fixture({search:true,dailyCny:5,groupDailyCny:0});let searches=0,reads=0;
 const provider:SearchProvider={async search(){searches++;return [{title:'旧动态',url:'https://example.com/old',snippet:'旧文',date:'2026-04-29'}];},async fetch(url){reads++;return {url,title:'验证码',content:'',truncated:false,fetchedAt:'2026-11-01T00:00:00Z'};}};
 try{
  const service=new SearchService(provider,f.ledger,f.cfg),first=await service.search('动态','g','u');
  assert.ok(first[0].retrievedAt);assert.equal(searchEvidence(first).latestVerified,false);
  assert.deepEqual([...(await service.search('动态','g','u'))],[...first]);assert.equal(searches,1);
  await service.search('动态','g','u',true);assert.equal(searches,2);assert.equal(f.ledger.costSummary().used,0.01);
  assert.equal((await service.fetch('https://example.com','g','u')).status,'challenge');
  await service.fetch('https://example.com','g','u');assert.equal(reads,1);
  await service.fetch('https://example.com','g','u',0,true);assert.equal(reads,2);
 }finally{f.cleanup();}
});
test('public JSON retains non-image content; challenge pages are not article evidence',async()=>{
 const json=await browsePage('https://example.com/feed.json',0,undefined,async url=>({url,type:'application/json',bytes:Buffer.from(JSON.stringify({posts:[{id:'a',text:'今天的新动态',date:'2026-11-01'}]}))}));
 assert.match(json.text,/今天的新动态/);assert.equal(json.status,'content');
 const challenge=await browsePage('https://example.com',0,undefined,async url=>({url,type:'text/html',bytes:Buffer.from('<title>验证码_站点</title><div id="app"></div><script src="/app.js"></script>')}));
 assert.equal(challenge.status,'challenge');assert.equal(challenge.latestVerified,false);
 const shell=await browsePage('https://example.com',0,undefined,async url=>({url,type:'text/html',bytes:Buffer.from('<div id="app"></div><script src="/app.js"></script>')}));
 assert.equal(shell.status,'client_rendered');
});
test('Bilibili full-feed failure falls back to public opus with explicit partial coverage and pagination',async()=>{
 const urls:string[]=[];
 const page=await browsePage('https://space.bilibili.com/123/dynamic',0,undefined,async url=>{
  urls.push(url);if(!url.includes('/opus/'))throw new FishError('WEB_HTTP_412');
  return {url,type:'application/json',bytes:Buffer.from(JSON.stringify({code:0,data:{has_more:true,offset:'98',items:[{opus_id:'99',content:'新图文',pub_time:'',jump_url:'//www.bilibili.com/opus/99',cover:{url:'https://i0.hdslb.com/new.jpg'}}]}}))};
 });
 assert.equal(urls.length,3);assert.equal(page.status,'content');
 assert.ok('coverage' in page);assert.equal(page.coverage,'image_text_posts_only');assert.equal(page.latestVerified,false);
 assert.equal(page.posts[0].publishedAt,null);assert.equal(page.posts[0].url,'https://www.bilibili.com/opus/99');
 assert.equal(page.images[0].kind,'post_cover');assert.match(page.nextPage!,/offset=98/);assert.equal(page.unavailable[0].error,'WEB_HTTP_412');
 const blocked=await browsePage('https://space.bilibili.com/123/dynamic',0,undefined,async url=>({url,type:'application/json',bytes:Buffer.from('{"code":-352}') }));
 assert.equal(blocked.status,'unavailable');assert.deepEqual(blocked.images,[]);
});
test('Bilibili full feed retains pinned marker, source timestamps and video cover distinction',async()=>{
 const page=await browsePage('https://space.bilibili.com/123/dynamic',0,undefined,async url=>({url,type:'application/json',bytes:Buffer.from(JSON.stringify({code:0,data:{items:[{id_str:'99',type:'DYNAMIC_TYPE_AV',modules:{module_author:{pub_ts:1793491200},module_tag:{text:'置顶'},module_dynamic:{major:{archive:{title:'置顶视频',cover:'https://i0.hdslb.com/video.jpg'}}}}}],has_more:false}}))}));
 assert.ok('posts' in page);assert.equal(page.posts[0].pinned,true);assert.equal(page.posts[0].publishedAt,'2026-11-01T00:00:00.000Z');assert.equal(page.images[0].kind,'video_cover');
});
test('desktop module arrays preserve author, pinned video, original image and repost separately',async()=>{
 const author=(time:number,top=false)=>({module_author:{pub_ts:time,is_top:top,user:{mid:123,name:'公开账号',face:'https://example.com/avatar.jpg'}}});
 const original={id_str:'original',type:'DYNAMIC_TYPE_DRAW',modules:[author(1793491200),{module_desc:{text:'原动态'}},{module_dynamic:{dyn_draw:{items:[{src:'https://example.com/post.jpg'}]}}}]};
 let calls=0;
 const page=await browsePage('https://space.bilibili.com/123/dynamic',0,undefined,async url=>{
  calls++;assert.match(url,/desktop\/v1\/feed\/space/);
  return {url,type:'application/json',bytes:Buffer.from(JSON.stringify({code:0,data:{items:[
   {id_str:'pinned',type:'DYNAMIC_TYPE_AV',modules:[author(1793404800,true),{module_dynamic:{dyn_archive:{bvid:'BVexample',title:'置顶旧视频',cover:'https://example.com/video.jpg'}}}]},
   {id_str:'new',type:'DYNAMIC_TYPE_FORWARD',modules:[author(1793491200),{module_desc:{text:'转发评论'}},{module_dynamic:{dyn_forward:{item:original}}}]},
  ],has_more:true,offset:'100'}}))};
 });
 assert.equal(calls,1);assert.ok('posts' in page&&'latestOnPage' in page);
 assert.equal(page.latestOnPage?.id,'new');assert.equal(page.posts[0].pinned,true);assert.equal(page.posts[0].author.name,'公开账号');
 assert.equal(page.posts[0].images[0].kind,'video_cover');assert.equal(page.posts[1].content,'转发评论');
 assert.equal(page.posts[1].original.content,'原动态');assert.equal(page.posts[1].original.images[0].url,'https://example.com/post.jpg');
 assert.ok(!page.images.some((x:any)=>x.url.includes('avatar')));assert.match(page.nextPage!,/desktop\/v1\/feed\/space/);
});
test('following-feed homepage identifies missing target instead of claiming a target account is blocked',async()=>{
 const page=await browsePage('https://t.bilibili.com/',0,undefined,async()=>{throw Error('must not request the wrong feed');});
 assert.equal(page.status,'target_account_required');assert.equal(page.latestVerified,false);assert.ok('notice' in page);assert.match(page.notice!,/数字UID/);
});
test('Chinese tool contexts fit remaining budget with official tokens, while actual usage and exhausted budget remain enforced',async()=>{
 const f=fixture({dailyCny:5,groupDailyCny:0,maxOutputTokens:256});
 const messages:ChatMessage[]=[{role:'user',content:'这是公开网页里的中文文字与图片描述。'.repeat(1800)}];
 const bound=inputBound(messages),actual=knowledgeTokens(messages[0].content as string);
 assert.ok(bound>actual);assert.ok(bound<Buffer.byteLength(JSON.stringify(messages))*.65);
 try{
  f.ledger.add('tokens',927529);f.ledger.add('tokens',927529,'g:g');let called=0;
  const provider={kind:'fixture',async complete(){called++;return {text:'收到',usage:{input:actual,output:2}};}};
  await new BudgetedModel(provider,f.ledger,f.cfg).call('g','u',messages);assert.equal(called,1);assert.equal(f.ledger.value('tokens'),927529+actual+2);assert.equal(f.store.getMeta('budgetFault'),undefined);
  f.set({dailyCny:f.ledger.costSummary().used});
  assert.throws(()=>f.ledger.reserve('model','g','u',100,0),(e:any)=>e instanceof BudgetError&&e.remaining===0&&e.notice.includes('00:00'));
 }finally{f.cleanup();}
});
