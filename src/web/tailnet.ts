import { createServer, request, type IncomingMessage } from 'node:http';

const mediaReads=['/media.js','/api/media','/api/media/file'];
const reads=new Set(['/corpus.js','/api/corpus','/api/corpus/likes','/','/web.css','/appearance.js','/web.js','/activity.js','/neon.js','/api/neon','/api/neon/record','/api/activity/active','/exploration.js','/api/exploration','/api/exploration/journal','/tieba.js','/api/tieba','/api/tieba/frame','/api/tieba/publication-frame','/api/tieba/actions','/api/tieba/queue','/api/tieba/sections','/fish.svg','/portrait.webp','/portrait-motion.js','/portrait-parts.webp','/api/status','/api/opencode/models','/api/companion','/api/sessions','/api/session','/api/file','/api/image','/api/qq','/api/persona','/api/prompts','/api/activity','/api/activity/detail','/api/activity/image']);
const writes=new Set(['/api/corpus/extract','/api/corpus/settings','/api/corpus/cards','/api/corpus/cards/update','/api/corpus/cards/status','/api/corpus/cards/delete','/api/corpus/likes/toggle','/api/corpus/likes/delete','/api/tieba/dismiss','/api/tieba/queue-resume','/api/tieba/queue-interval','/api/tieba/queue-cancel','/api/neon/reset-conversation','/api/neon/interrupt','/api/activity/interrupt','/api/tieba/account','/api/tieba/sections','/api/tieba/start','/api/tieba/check','/api/tieba/publication-start','/api/tieba/publication-submit','/api/tieba/publication-check','/api/tieba/logout','/api/tieba/close','/api/tieba/input','/api/tieba/read','/api/bootstrap','/api/sessions','/api/chat','/api/settings','/api/connection-presets','/api/connection-presets/delete','/api/opencode/models/refresh','/api/companion','/api/codex-quota/refresh','/api/agy-quota/refresh','/api/deepseek-balance/refresh','/api/images/reset','/api/tokens/reset','/api/costs/reset','/api/cancel','/api/qq','/api/persona','/api/exploration/settings','/api/exploration/daily-post','/api/exploration/run','/api/exploration/cancel']);
for(const route of mediaReads)reads.add(route);
writes.add('/api/neon/config');
writes.add('/api/neon/config/test');
writes.add('/api/neon/models');
reads.add('/api/knowledge');
writes.add('/api/knowledge/settings');
for(const route of ['/experiences.js','/api/experiences'])reads.add(route);
for(const route of ['/api/experiences','/api/experiences/update','/api/experiences/delete','/api/experiences/settings','/api/experiences/extract','/api/experiences/debug-recall'])writes.add(route);
for(const route of ['/people.js','/api/people','/api/people/detail'])reads.add(route);
for(const route of ['/api/people/profile','/api/people/delete-profile','/api/people/settings','/api/people/organize'])writes.add(route);
for(const route of ['/ask-gpt.js','/api/ask-gpt','/api/ask-gpt/models','/api/ask-gpt/notes'])reads.add(route);
for(const route of ['/api/ask-gpt/settings','/api/ask-gpt/notes','/api/ask-gpt/notes/update','/api/ask-gpt/notes/delete','/api/ask-gpt/cache/clear','/api/ask-gpt/test'])writes.add(route);
for(const route of ['/bilibili.js','/api/bilibili','/api/bilibili/qr','/api/bilibili/publication','/api/bilibili/publication-frame','/api/bilibili/videos','/api/bilibili/video-timeline','/api/bilibili/video-settings'])reads.add(route);
for(const route of ['/api/bilibili/start','/api/bilibili/check','/api/bilibili/publication-input','/api/bilibili/video-settings','/api/bilibili/video-follow','/api/bilibili/video-prepare','/api/bilibili/video-job'])writes.add(route);

export type TailnetAccess={owner:(address:string,port:number)=>Promise<boolean>;token:string};
/** Fixed-target gateway. Owner devices use Tailscale identity, with the local
 * credential kept entirely on the server. No browser token is needed. */
export function tailnetGateway(publicHost:string,upstreamPort=17862,access?:TailnetAccess){
  const publicOrigin='http://'+publicHost,localHost='127.0.0.1:'+upstreamPort;
  const deny=(res:import('node:http').ServerResponse,status:number,error:string)=>{
    res.writeHead(status,{'content-type':'application/json','cache-control':'no-store','x-content-type-options':'nosniff'});res.end(JSON.stringify({error}));
  };
  const server=createServer(async(req,res)=>{
    if(req.headersDistinct.host?.length!==1||req.headers.host!==publicHost||
      req.headers.origin&&req.headers.origin!==publicOrigin||req.headers['sec-fetch-site']==='cross-site'){
      deny(res,403,'LOCAL_ONLY');return;
    }
    if(!req.url?.startsWith('/')||req.url.startsWith('//')){deny(res,400,'INVALID_PATH');return;}
    if(access){
      let owner=false;
      try{owner=await access.owner(req.socket.remoteAddress??'',req.socket.remotePort??0);}catch{}
      if(!owner){deny(res,403,'TAILNET_OWNER_REQUIRED');return;}
      if(req.method==='GET'&&req.url==='/api/access'){
        res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});
        res.end(JSON.stringify({tailnetOwner:true,tokenRequired:false}));return;
      }
    }
    const url=new URL(req.url,publicOrigin),allowed=req.method==='GET'?reads:req.method==='POST'?writes:null;
    if(!allowed?.has(url.pathname)){deny(res,403,'LOCAL_REVIEW_REQUIRED');return;}
    if(Number(req.headers['content-length'])>(url.pathname==='/api/persona'?65536:32768)){deny(res,413,'BODY_LIMIT');return;}
    // Forward only application headers; strip approval, proxy and hop headers.
    const headers:IncomingMessage['headers']={host:localHost};
    for(const key of ['authorization','content-type','accept','if-none-match'])if(req.headers[key])headers[key]=req.headers[key];
    if(access)headers.authorization='Bearer '+access.token;
    if(req.headers.origin)headers.origin='http://'+localHost;
    const upstream=request({hostname:'127.0.0.1',port:upstreamPort,path:url.pathname+url.search,method:req.method,headers},response=>{
      res.writeHead(response.statusCode??502,response.headers);response.pipe(res);
      response.on('error',()=>res.destroy());
    });
    upstream.on('error',()=>{if(!res.headersSent)deny(res,502,'WEBUI_UNAVAILABLE');else res.destroy();});
    req.on('aborted',()=>upstream.destroy());
    res.on('close',()=>{if(!res.writableEnded)upstream.destroy();});
    req.pipe(upstream);
  });
  server.headersTimeout=15000;server.requestTimeout=330000;
  server.on('upgrade',(_req,socket)=>socket.destroy());
  server.on('connect',(_req,socket)=>socket.destroy());
  return server;
}
