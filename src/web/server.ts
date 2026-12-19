import {createHash} from 'node:crypto';
import {imageMime} from '../memory/people.js';
import {AffectSettingsError} from '../affect.js';
import fs from 'node:fs';
import { createServer,type IncomingMessage } from 'node:http';
import { randomBytes,timingSafeEqual } from 'node:crypto';
import { safePath } from '../paths.js';
import { FishError,codeOf } from '../types.js';
import type { WebApp } from './app.js';
import { bilibiliAccount } from './bilibili.js';
import {toolFailure} from '../agent/tool-feedback.js';

async function body(req:IncomingMessage,limit=32768):Promise<any>{
  const chunks:Buffer[]=[];let length=0;
  for await(const part of req){length+=part.length;if(length>limit)throw new FishError('BODY_LIMIT');chunks.push(part);}
  try{const value=JSON.parse(Buffer.concat(chunks).toString('utf8')||'{}');if(!value||typeof value!=='object'||Array.isArray(value))throw 0;return value;}
  catch{throw new FishError('INVALID_JSON');}
}
const equal=(a:string,b:string)=>{const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y);};
function sendTiebaFrame(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, bytes: Buffer){
  const etag='"'+createHash('sha256').update(bytes).digest('hex')+'"';
  res.setHeader('ETag',etag);
  res.setHeader('Cache-Control','private, no-cache');
  const tags=req.headers['if-none-match']?.split(',').map(tag=>tag.trim().replace(/^W\//,''));
  if(tags?.includes(etag)||tags?.includes('*')){
    res.writeHead(304).end();
    return;
  }
  res.setHeader('Content-Type',imageMime(bytes));
  res.end(bytes);
}
export function webServer(app:WebApp,port=17862,onStop:()=>void=()=>{}){
  let bootstrap=randomBytes(32).toString('hex'),expires=Date.now()+300000;
  const origin=`http://127.0.0.1:${port}`;
  const tiebaStatus=()=>typeof app.tiebaStatus==='function'?app.tiebaStatus():app.tieba.status();
  const server=createServer(async(req,res)=>{
    res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Cache-Control','no-store');res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'");
    try{
      if(!['127.0.0.1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress??'')||req.headers.host!==`127.0.0.1:${port}`||
        req.headers.origin&&req.headers.origin!==origin||req.headers['sec-fetch-site']==='cross-site'){
        res.statusCode=403;throw new FishError('LOCAL_ONLY');
      }
      const url=new URL(req.url??'/',origin);
      const assets:Record<string,[string,string]>={'/':['index.html','text/html'],'/web.css':['web.css','text/css'],'/appearance.js':['appearance.js','text/javascript'],'/web.js':['web.js','text/javascript'],'/portrait-motion.js':['portrait-motion.js','text/javascript'],'/activity.js':['activity.js','text/javascript'],'/neon.js':['neon.js','text/javascript'],'/exploration.js':['exploration.js','text/javascript'],'/corpus.js':['corpus.js','text/javascript'],'/tieba.js':['tieba.js','text/javascript'],'/fish.svg':['fish.svg','image/svg+xml']};
      // The independently running Tailscale gateway may have an older pathname allowlist.
      // Serve the fixed portrait assets under a read-only path older gateways already forward.
      const webAsset=url.pathname==='/web.js'?url.searchParams.get('asset'):null;
      assets['/media.js']=['media.js','text/javascript'];
      assets['/bilibili.js']=['bilibili.js','text/javascript'];
      assets['/ask-gpt.js']=['ask-gpt.js','text/javascript'];
      assets['/people.js']=['people.js','text/javascript'];
      assets['/experiences.js']=['experiences.js','text/javascript'];
      if(req.method==='GET'&&(url.pathname==='/portrait.webp'||url.pathname==='/portrait-parts.webp'||webAsset==='portrait-parts')){
        const name=url.pathname==='/portrait.webp'?'portrait.webp':'portrait-parts.webp';
        res.setHeader('Content-Type','image/webp');
        res.end(fs.readFileSync(safePath(app.root,'src/web/public/'+name)));return;
      }
      if(req.method==='GET'&&assets[url.pathname]){
        const [defaultName,type]=assets[url.pathname];
        const name=webAsset==='portrait-motion'?'portrait-motion.js':defaultName;
        res.setHeader('Content-Type',type+'; charset=utf-8');
        const contents=fs.readFileSync(safePath(app.root,'src/web/public/'+name));
        if(url.pathname==='/'){
          // The homepage also needs to work through gateways that predate the portrait asset route.
          const html=contents.toString('utf8'),marker='src="/portrait.webp"';
          if(html.includes(marker)){
            try{
              const portrait=fs.readFileSync(safePath(app.root,'src/web/public/portrait.webp'));
              res.end(html.replace(marker,'src="data:image/webp;base64,'+portrait.toString('base64')+'"'));return;
            }catch{/* A missing portrait must not prevent the homepage from loading. */}
          }
        }
        res.end(contents);return;
      }
      res.setHeader('Content-Type','application/json; charset=utf-8');
      if(req.method==='POST'&&url.pathname==='/api/bootstrap'){
        const b=await body(req);
        if(!bootstrap||Date.now()>expires||typeof b.code!=='string'||!equal(b.code,bootstrap)){res.statusCode=401;throw new FishError('BOOTSTRAP_EXPIRED');}
        bootstrap='';res.end(JSON.stringify({token:app.token}));return;
      }
      if(!equal(req.headers.authorization??'','Bearer '+app.token)){res.statusCode=401;throw new FishError('LOCAL_AUTH_REQUIRED');}
      if(req.method==='GET'&&url.pathname==='/api/bilibili/qr'){
        const qr=await bilibiliAccount('qr');
        if(!Buffer.isBuffer(qr))throw new FishError('BILIBILI_RESPONSE_INVALID');
        res.setHeader('Content-Type','image/png');
        res.end(qr);
        return;
      }
      if(req.method==='GET'&&url.pathname==='/api/bilibili/publication-frame'){
        const requestId=url.searchParams.get('requestId')??'',stage=url.searchParams.get('stage')??'';
        if(!/^[a-f0-9]{64}$/.test(requestId)||!['before','rules','after','live'].includes(stage))throw new FishError('BILIBILI_REQUEST_INVALID');
        const frame=await bilibiliAccount('publication-frame',requestId,stage);
        if(!Buffer.isBuffer(frame))throw new FishError('BILIBILI_RESPONSE_INVALID');
        res.setHeader('Content-Type','image/jpeg');res.end(frame);return;
      }
      let value:unknown;
      if(req.method==='GET'&&url.pathname==='/api/media/file'){
        for(const key of url.searchParams.keys())if(!['kind','id','preview'].includes(key)||url.searchParams.getAll(key).length!==1)throw new FishError('MEDIA_QUERY_INVALID');
        const preview=url.searchParams.get('preview');if(preview!==null&&!['0','1','false','true'].includes(preview))throw new FishError('MEDIA_QUERY_INVALID');
        const bytes=app.mediaFile(url.searchParams.get('kind'),url.searchParams.get('id'),preview==='1'||preview==='true');
        const etag='"'+createHash('sha256').update(bytes).digest('hex')+'"';
        res.setHeader('Content-Type',imageMime(bytes));res.setHeader('ETag',etag);res.setHeader('Cache-Control','private, no-cache');
        res.setHeader('Content-Security-Policy',"default-src 'none'; sandbox");res.setHeader('X-Content-Type-Options','nosniff');
        const tags=req.headers['if-none-match']?.split(',').map(tag=>tag.trim().replace(/^W\//,''));
        if(tags?.includes(etag)||tags?.includes('*')){res.writeHead(304).end();return;}
        res.end(bytes);return;
      }
      if(req.method==='GET'&&url.pathname==='/api/media')value=await app.mediaList(url.searchParams);
      else if(req.method==='GET'&&url.pathname==='/api/corpus')value=app.corpus(Object.fromEntries(url.searchParams));
      else if(req.method==='GET'&&url.pathname==='/api/corpus/likes')value=app.corpusLikes(Object.fromEntries(url.searchParams));
      else if(req.method==='POST'&&url.pathname.startsWith('/api/corpus/')){
        const handlers:Record<string,(input:any)=>unknown>={
          '/api/corpus/extract':app.corpusExtract,'/api/corpus/settings':app.corpusSettings,'/api/corpus/cards':app.corpusCreate,'/api/corpus/cards/update':app.corpusUpdate,
          '/api/corpus/cards/status':app.corpusStatus,'/api/corpus/cards/delete':app.corpusDelete,
          '/api/corpus/likes/toggle':app.corpusToggleLike,'/api/corpus/likes/delete':app.corpusDeleteLikes,
        };
        const handler=handlers[url.pathname];if(!handler)throw new FishError('NOT_FOUND');value=await handler(await body(req));
      }
      else if(req.method==='GET'&&url.pathname==='/api/bilibili/videos')value=await app.bilibiliVideo.overview(url.searchParams);
      else if(req.method==='GET'&&url.pathname==='/api/bilibili/video-timeline')value=app.bilibiliVideo.timeline(url.searchParams);
      else if(req.method==='GET'&&url.pathname==='/api/bilibili/video-settings')value=app.bilibiliVideo.settings();
      else if(req.method==='POST'&&url.pathname==='/api/bilibili/video-settings')value=app.bilibiliVideo.save(await body(req));
      else if(req.method==='POST'&&url.pathname==='/api/bilibili/video-follow')value=await app.bilibiliVideo.action('bilibili_follow',await body(req));
      else if(req.method==='POST'&&url.pathname==='/api/bilibili/video-prepare')value=await app.bilibiliVideo.action('video_prepare',await body(req));
      else if(req.method==='POST'&&url.pathname==='/api/bilibili/video-job')value=await app.bilibiliVideo.status(await body(req));
      else if(req.method==='GET'&&url.pathname==='/api/bilibili')value=await bilibiliAccount('status');
      else if(req.method==='GET'&&url.pathname==='/api/bilibili/publication')value=await bilibiliAccount('publication');
      else if(req.method==='POST'&&url.pathname==='/api/bilibili/publication-input'){
        const {requestId,...gesture}=await body(req,1024);
        if(typeof requestId!=='string'||!/^[a-f0-9]{64}$/.test(requestId))throw new FishError('BILIBILI_REQUEST_INVALID');
        value=await bilibiliAccount('publication-input',requestId,undefined,gesture);
      }
      else if(req.method==='POST'&&['/api/bilibili/start','/api/bilibili/check'].includes(url.pathname)){
        await body(req);
        value=await bilibiliAccount(url.pathname==='/api/bilibili/start'?'start':'check');
      }
      else if(req.method==='GET'&&url.pathname==='/api/tieba')value=await tiebaStatus();
      else if(req.method==='GET'&&url.pathname==='/api/tieba/queue'&&url.searchParams.get('publications')==='1')value=await app.tieba.publicationQueue();
      else if(req.method==='GET'&&url.pathname==='/api/tieba/sections')value=await app.tiebaSections();
      else if(req.method==='GET'&&['/api/tieba/actions','/api/tieba/queue'].includes(url.pathname)){
        const offset=Number(url.searchParams.get('offset')??0);if(!Number.isSafeInteger(offset)||offset<0||offset>100000)throw new FishError('TIEBA_INPUT_INVALID');
        const activeOnly=url.searchParams.get('activeOnly')==='1';
        const selectedId=url.searchParams.get('selectedId')??undefined;
        if(selectedId!==undefined&&(!selectedId||selectedId.length>240))throw new FishError('TIEBA_INPUT_INVALID');
        const filter=url.searchParams.get('filter');
        if(filter!==null&&!['all','attention','dismissed'].includes(filter))throw new FishError('TIEBA_INPUT_INVALID');
        const filteredReplies=url.pathname==='/api/tieba/queue'&&url.searchParams.get('replies')==='1'&&filter!==null&&typeof app.tiebaReplyQueue==='function';
        value=url.pathname==='/api/tieba/actions'?await app.tieba.history(offset):
          filteredReplies?await app.tiebaReplyQueue(offset,activeOnly,selectedId,filter):
            url.searchParams.get('replies')==='1'?await app.tieba.replyQueue(offset,activeOnly,selectedId):await app.tieba.queue(offset,activeOnly);
        if(url.pathname==='/api/tieba/queue'&&url.searchParams.get('replies')==='1'&&typeof app.corpusQueue==='function')value=app.corpusQueue(value);
        if(url.pathname==='/api/tieba/queue'&&typeof app.tiebaQueue==='function'&&!filteredReplies)value=app.tiebaQueue(value);
      }
      else if(req.method==='GET'&&url.pathname==='/api/tieba/frame'){
        sendTiebaFrame(req,res,await app.tieba.frame());return;
      }
      else if(req.method==='GET'&&url.pathname==='/api/tieba/publication-frame'){
        const requestId=url.searchParams.get('requestId')??'',evidence=url.searchParams.get('evidence');
        const frame=evidence?await app.tieba.publicationEvidence(requestId,evidence):await app.tieba.publicationFrame(requestId);
        res.setHeader('Content-Type','image/png');res.setHeader('X-Tieba-Frame-At',String(frame.at));res.setHeader('X-Tieba-Frame-Live',String(frame.live));res.setHeader('X-Tieba-Frame-Request',frame.requestId);res.end(frame.bytes);return;
      }
      else if(req.method==='GET'&&url.pathname==='/api/opencode/models'){
        const slots=url.searchParams.getAll('keySlot');
        if(slots.length>1||[...url.searchParams.keys()].some(key=>key!=='keySlot'))throw new FishError('INVALID_KEY_SLOT');
        value=await app.opencodeModels(slots[0]);
      }
      else if(req.method==='GET'&&url.pathname==='/api/status'){
        void app.pollBalance?.();
        value={...app.status({refreshOpenCodeQuota:true}),tieba:await tiebaStatus(),tiebaAttempt:app.tiebaAttempt()};
      }
      else if(req.method==='GET'&&url.pathname==='/api/exploration')value=app.exploration.status();
      else if(req.method==='GET'&&url.pathname==='/api/companion')value=app.companion();
      else if(req.method==='GET'&&url.pathname==='/api/exploration/journal')value=app.exploration.journal({...Object.fromEntries(url.searchParams),offset:Number(url.searchParams.get('offset')??0),removed:url.searchParams.get('removed')==='true'});
      else if(req.method==='GET'&&url.pathname==='/api/activity'){
        const abort=new AbortController();
        const disconnected=()=>abort.abort();
        res.once('close',disconnected);
        try{value=await app.activity(url.searchParams,abort.signal);}
        finally{res.removeListener('close',disconnected);}
      }
      else if(req.method==='GET'&&url.pathname==='/api/neon')value=app.neon();
      else if(req.method==='GET'&&url.pathname==='/api/neon/record')value=app.neonRecord(url.searchParams.get('kind'),url.searchParams.get('id'));
      else if(req.method==='GET'&&url.pathname==='/api/activity/active')value=app.activityActive();
      else if(req.method==='GET'&&url.pathname==='/api/activity/detail')value=await app.activityDetail(url.searchParams.get('id'));
      else if(req.method==='GET'&&url.pathname==='/api/activity/image'){
        const bytes=await app.activityImage(url.searchParams.get('id'));
        res.setHeader('Content-Type',imageMime(bytes));res.setHeader('Content-Security-Policy',"default-src 'none'; sandbox");res.end(bytes);return;
      }
      else if(req.method==='GET'&&url.pathname==='/api/persona')value=app.persona();
      else if(req.method==='GET'&&url.pathname==='/api/prompts')value=app.prompts();
      else if(req.method==='GET'&&url.pathname==='/api/knowledge')value=app.knowledge();
      else if(req.method==='GET'&&url.pathname==='/api/experiences')value=app.experiencesView({
        query:url.searchParams.get('query')??undefined,category:url.searchParams.get('category')??undefined,
        visibility:url.searchParams.get('visibility')??undefined,offset:Number(url.searchParams.get('offset')??0),
        limit:Number(url.searchParams.get('limit')??20),
      });
      else if(req.method==='GET'&&url.pathname==='/api/people')value=app.people({
        platform:url.searchParams.get('platform')??undefined,query:url.searchParams.get('query')??undefined,
        status:url.searchParams.get('status')??undefined,
        offset:Number(url.searchParams.get('offset')??0),limit:Number(url.searchParams.get('limit')??20),
      });
      else if(req.method==='GET'&&url.pathname==='/api/people/detail')value=app.personDetail(url.searchParams.get('platform'),url.searchParams.get('uid'));
      else if(req.method==='GET'&&url.pathname==='/api/ask-gpt')value=await app.askGpt.status();
      else if(req.method==='GET'&&url.pathname==='/api/ask-gpt/models')value=await app.askGpt.models();
      else if(req.method==='GET'&&url.pathname==='/api/ask-gpt/notes')value=await app.askGpt.searchNotes({
        id:url.searchParams.get('id')??undefined,query:url.searchParams.get('query')??undefined,offset:Number(url.searchParams.get('offset')??0),
      });
      else if(req.method==='GET'&&url.pathname==='/api/qq')value=await app.qqStatus();
      else if(req.method==='GET'&&url.pathname==='/api/sessions')value=app.sessions();
      else if(req.method==='GET'&&url.pathname==='/api/session')value=app.detail(url.searchParams.get('id'));
      else if(req.method==='GET'&&url.pathname==='/api/image'){
        const image=app.image(url.searchParams.get('sessionId'),url.searchParams.get('id'));
        const mime=imageMime(image);res.setHeader('Content-Type',mime);res.setHeader('Content-Disposition','inline; filename="image.'+(mime==='image/gif'?'gif':'png')+'"');
        res.setHeader('Content-Security-Policy',"default-src 'none'; sandbox");res.end(image);return;
      }
      else if(req.method==='GET'&&url.pathname==='/api/file'){
        const workspace=app.workspace(url.searchParams.get('id')),name=url.searchParams.get('path')??'';
        const content=workspace.read(name);res.setHeader('Content-Type','text/plain; charset=utf-8');
        res.setHeader('Content-Disposition',"attachment; filename*=UTF-8''"+encodeURIComponent(name.split('/').at(-1)!));
        res.setHeader('Content-Security-Policy',"default-src 'none'; sandbox");res.end(content);return;
      }else if(req.method==='POST'){
        const b=await body(req,url.pathname==='/api/persona'?104*1024:32768);
        if(url.pathname==='/api/tieba/dismiss'){
          if(typeof app.tiebaDismiss!=='function')throw new FishError('TIEBA_ACTION_DENIED');
          value=app.tiebaDismiss(b);
        }
        else if(url.pathname==='/api/tieba/sections')value=app.saveTiebaSections(b);
        else if(url.pathname==='/api/tieba/queue-resume'){
          value=await app.tieba.resumePublicationQueue(b);
          app.tiebaAudit('queue-resume',value);
        }
        else if(url.pathname==='/api/tieba/queue-interval'){
          value=await app.tieba.setPublicationIntervals(b);
          app.tiebaAudit('queue-interval',value);
        }
        else if(url.pathname==='/api/tieba/queue-cancel'){
          if(Object.keys(b).length!==1||typeof b.operationId!=='string')throw new FishError('TIEBA_INPUT_INVALID');
          value=await app.tieba.cancelQueuedPublication(b.operationId);
          app.tiebaAudit('queue-cancel',value);
        }
        else if(url.pathname.startsWith('/api/tieba/')){
          const action=url.pathname.slice(11);
          try{
            const specificCheck=action==='publication-check'&&Object.hasOwn(b,'requestId');
            if(['publication-start','publication-submit','publication-check'].includes(action)&&Object.hasOwn(b,'requestId')){
              if(Object.keys(b).length!==1||typeof b.requestId!=='string'||!b.requestId.length||b.requestId.length>240)throw new FishError('TIEBA_REQUEST_ID_INVALID');
            }else if(!['input','read'].includes(action)&&Object.keys(b).length)throw new FishError('TIEBA_INPUT_INVALID');
            if(action==='account')value=await app.tieba.account();
            else if(action==='start')value=await app.tieba.start();
            else if(action==='check')value=await app.tieba.check();
            else if(action==='publication-start')value=await app.tieba.startPublication(b.requestId);
            else if(action==='publication-submit')value=await app.tieba.submitPublication(b.requestId);
            else if(action==='publication-check')value=specificCheck?await app.tieba.verify(b.requestId):await app.tieba.checkPublication();
            else if(action==='logout')value=await app.tieba.logout();
            else if(action==='close')value=await app.tieba.close();
            else if(action==='input')value=await app.tieba.input(b);
            else if(action==='read')value=await app.tiebaRead(b);
            else throw new FishError('TIEBA_ACTION_DENIED');
            if(!['input'].includes(action))app.tiebaAudit(action,value);
            if(value&&typeof value==='object'&&'profileSaved' in value&&typeof app.tiebaStatusView==='function')value=app.tiebaStatusView(value);
          }catch(e){if(action!=='input')app.tiebaAudit(action,{error:codeOf(e)});throw e;}
        }
        else if(url.pathname==='/api/sessions')value=app.createSession();
        else if(url.pathname==='/api/open'){
          bootstrap=randomBytes(32).toString('hex');expires=Date.now()+300000;
          value={launchUrl:origin+'/#bootstrap='+bootstrap,mock:app.mock};
        }
        else if(url.pathname==='/api/persona')value=app.savePersona(b);
        else if(url.pathname==='/api/knowledge/settings')value=app.saveKnowledgeSettings(b);
        else if(url.pathname==='/api/experiences')value=app.createExperience(b);
        else if(url.pathname==='/api/experiences/update')value=app.updateExperience(b);
        else if(url.pathname==='/api/experiences/delete')value=app.deleteExperience(b);
        else if(url.pathname==='/api/experiences/settings')value=app.saveExperienceSettings(b);
        else if(url.pathname==='/api/experiences/extract')value=await app.extractExperiences(b);
        else if(url.pathname==='/api/experiences/debug-recall')value=app.debugRecallExperiences(b);
        else if(url.pathname==='/api/people/profile')value=app.savePersonProfile(b);
        else if(url.pathname==='/api/people/delete-profile')value=app.deletePersonProfile(b);
        else if(url.pathname==='/api/people/settings')value=app.savePeopleSettings(b);
        else if(url.pathname==='/api/people/organize')value=await app.organizePersonProfile(b);
        else if(url.pathname==='/api/ask-gpt/settings')value={settings:app.askGpt.saveSettings(b)};
        else if(url.pathname==='/api/ask-gpt/notes')value=await app.askGpt.saveNote(b,undefined,false);
        else if(url.pathname==='/api/ask-gpt/notes/update')value=await app.askGpt.saveNote(b,undefined,true);
        else if(url.pathname==='/api/ask-gpt/notes/delete')value=app.askGpt.deleteNote(b);
        else if(url.pathname==='/api/ask-gpt/cache/clear')value=app.askGpt.clearCache(b);
        else if(url.pathname==='/api/ask-gpt/test'){
          const abort=new AbortController(),disconnect=()=>{if(!res.writableEnded)abort.abort();};
          res.once('close',disconnect);
          try{value=await app.askGpt.ask(b,{channel:'web',signal:abort.signal});}
          catch(error){res.statusCode=400;value=toolFailure(error,'ask_gpt');}
          finally{res.removeListener('close',disconnect);}
        }
        else if(url.pathname==='/api/exploration/settings')value=app.exploration.save(b);
        else if(url.pathname==='/api/exploration/daily-post')value=app.exploration.setDailyPost(b);
        else if(url.pathname==='/api/exploration/run')value=app.exploration.manual();
        else if(url.pathname==='/api/exploration/cancel')value=app.exploration.cancel(b.runId);
        else if(url.pathname==='/api/neon/reset-conversation')value=app.neonResetConversation(b);
        else if(url.pathname==='/api/neon/config')value=app.neonConfig(b);
        else if(url.pathname==='/api/neon/config/test')value=app.neonConfigTest(b);
        else if(url.pathname==='/api/neon/models')value=app.neonModels(b);
        else if(url.pathname==='/api/neon/interrupt')value=app.neonInterrupt(b);
        else if(url.pathname==='/api/activity/interrupt')value=app.activityInterrupt(b);
        else if(url.pathname==='/api/connection-presets')value=app.saveConnectionPreset(b);
        else if(url.pathname==='/api/connection-presets/delete')value=app.deleteConnectionPreset(b);
        else if(url.pathname==='/api/opencode/models/refresh')value=await app.refreshOpencodeModels(b);
        else if(url.pathname==='/api/settings'){
          if(!Object.hasOwn(b,'companion'))value=app.configure(b);
          else{
            const patch=b.companion;
            if(Object.keys(b).length!==1||!patch||typeof patch!=='object'||Array.isArray(patch))throw new FishError('AFFECT_SETTINGS_INVALID');
            value=app.configureCompanion(patch);
          }
        }
        else if(url.pathname==='/api/companion')value=app.configureCompanion(b);
        else if(url.pathname==='/api/qq')value=app.configureQQ(b);
        else if(url.pathname==='/api/codex-quota/refresh')value=await app.refreshQuota();
        else if(url.pathname==='/api/agy-quota/refresh')value=app.refreshAgyQuota(b);
        else if(url.pathname==='/api/deepseek-balance/refresh')value=await app.refreshDeepSeekBalance(b);
        else if(url.pathname==='/api/images/reset')value=app.resetImages();
        else if(['/api/costs/reset','/api/tokens/reset'].includes(url.pathname)){
          if(Object.keys(b).length)throw new FishError('INVALID_TOKEN_RESET_REQUEST');
          value=app.resetCosts();
        }
        else if(url.pathname==='/api/chat'){
          const abort=new AbortController();
          const disconnected=()=>{if(!res.writableEnded)abort.abort();};res.once('close',disconnected);
          let started=false;
          try{
            await app.chat(b.sessionId,b.text,b.mode,abort.signal,event=>{
              if(res.destroyed)return;
              if(!started){res.setHeader('Content-Type','application/x-ndjson; charset=utf-8');res.flushHeaders();started=true;}
              res.write(JSON.stringify(event)+'\n');
            },b.imageConfirmed===true);res.end();return;
          }finally{res.removeListener('close',disconnected);}
        }else if(url.pathname==='/api/approve'){
          if(b.reviewed!==true||typeof b.id!=='string'||req.headers['x-fish-local-approval']!==b.id)throw new FishError('LOCAL_REVIEW_REQUIRED');
          app.tasks.approve(b.id);value={ok:true,id:b.id};
        }else if(url.pathname==='/api/cancel'){if(typeof b.id!=='string')throw new FishError('INVALID_TASK_ID');app.tasks.cancel(b.id);value={ok:true};}
        else if(url.pathname==='/api/stop'){value={ok:true};res.once('finish',()=>setTimeout(onStop,100));}
        else{res.statusCode=404;throw new FishError('NOT_FOUND');}
      }else{res.statusCode=404;throw new FishError('NOT_FOUND');}
      res.end(JSON.stringify(value));
    }catch(e){
      if(res.destroyed)return;
      if(res.headersSent){res.end(JSON.stringify({type:'error',error:codeOf(e)})+'\n');return;}
      if(res.statusCode===200)res.statusCode=400;res.setHeader('Content-Type','application/json; charset=utf-8');
      res.end(JSON.stringify({error:codeOf(e),...(e instanceof AffectSettingsError?{detail:e.detail}:{})}));
    }
  });
  server.requestTimeout=330000;server.headersTimeout=15000;
  return {server,url:origin,launchUrl:origin+'/#bootstrap='+bootstrap};
}
