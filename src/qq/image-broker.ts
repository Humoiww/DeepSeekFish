import {toolFailure} from '../agent/tool-feedback.js';
import {generatedInfo} from '../image/generated.js';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { loadConfig,validateConfig,conversationAllowed } from '../config.js';
import { Store } from '../storage/db.js';
import { Ledger } from '../budget/ledger.js';
import { makeDir } from '../paths.js';
import { FishError,codeOf } from '../types.js';
import { readQQSettings } from './settings.js';
import { qqResources } from './resources.js';
import { qqBrokerSocket } from './image-client.js';
import { validateImagePlan,imageFields } from '../web/images.js';
import { runCodexImage,type ImageRunner } from '../image/codex-smoke.js';
import { CodexQuotaMonitor } from '../codex/quota.js';
import { CodexRateLimitError } from '../codex/rate-limit.js';
import {QQMedia} from './media.js';
import {WindowsWorkspaceClient,defaultWindowsSocket} from '../windows-workspace/client.js';
import {workspaceImagePath} from '../windows-workspace/dev-protocol.js';
import { QQImageLibrary } from './image-library.js';
import {QQFileLibrary} from './file-library.js';
import { ExplorationState } from '../exploration/state.js';
import {ProviderError} from '../diagnostics.js';
import {decodeVisionBase64,runCodexVision,type VisionRunner} from '../image/codex-vision.js';
import {generatedShortRef} from './image-ref.js';
import {optionalImageText,safeImageText} from '../image/request-text.js';

/** Private QQ and development worker socket. Never accept host filesystem paths. */
export async function startQQImageBroker(root:string,store:Store,quota:CodexQuotaMonitor,mock=false,runner?:ImageRunner,visionRunner?:VisionRunner){
  const cfg=()=>validateConfig({...loadConfig(root),...JSON.parse(store.getMeta('settings')??'{}'),...readQQSettings(root),codex:false});
  const ledger=new Ledger(store,cfg),socket=qqBrokerSocket(root),active=new Set<Promise<void>>(),controllers=new Set<AbortController>();
  store.db.exec('CREATE TABLE IF NOT EXISTS qq_image_requests(conversation TEXT,message_id TEXT,state TEXT,image_id TEXT,error TEXT,PRIMARY KEY(conversation,message_id))');
  const library=new QQImageLibrary(root,store);
  const media=new QQMedia(root,store);
  const windows=new WindowsWorkspaceClient(process.env.FISH_WINDOWS_WORKSPACE_SOCKET||defaultWindowsSocket);
  const files=new QQFileLibrary(root,store,library,{bundledCountdown:true});
  const exploration=new ExplorationState(store,cfg);
  makeDir(root,'runtime/broker');
  if(fs.existsSync(socket)){const st=fs.lstatSync(socket);if(!st.isSocket()||st.uid!==process.getuid?.())throw new FishError('QQ_BROKER_PATH_OCCUPIED');fs.unlinkSync(socket);}
  let closing=false;
  const server=createServer((req,res)=>{
    const controller=new AbortController();controllers.add(controller);
    const disconnected=()=>{if(!res.writableEnded)controller.abort();};res.on('close',disconnected);
    const work=(async()=>{
      res.setHeader('Content-Type','application/json');res.setHeader('Cache-Control','no-store');
      try{
        if(closing||req.method!=='POST'||req.url!=='/')throw new FishError('QQ_BROKER_REQUEST_INVALID');
        const chunks:Buffer[]=[];let bytes=0;
        // A provisional transport cap permits image payloads in any JSON key order.
        // The original 16 KiB limit still applies before dispatch to every other op.
        for await(const part of req){bytes+=part.length;if(bytes>24*1024*1024)throw new FishError('BODY_LIMIT');chunks.push(Buffer.from(part));}
        let body:any;try{body=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw new FishError(bytes>16384?'BODY_LIMIT':'INVALID_JSON');}
        if(body?.op!=='vision'&&bytes>16384)throw new FishError('BODY_LIMIT');
        const c=cfg();
        if(body?.op==='workspace_image'){
          if(Object.keys(body).some(k=>!['op','conversation','user','path','sha256'].includes(k))||
            typeof body.user!=='string'||body.conversation!=='private:'+body.user||
            body.sha256!==undefined&&(typeof body.sha256!=='string'||!/^[a-f0-9]{64}$/.test(body.sha256)))throw new FishError('QQ_BROKER_TARGET_DENIED');
          const guard=()=>{controller.signal.throwIfAborted();exploration.assertOwner(body.user);};
          guard();
          const path=workspaceImagePath(body.path);
          const original=await windows.readImage(body.user,path,controller.signal,body.sha256,sha=>media.workspaceOriginal(body.user,sha));
          const image=await media.fromWorkspace(body.user,original,path,guard,body.sha256?'astra':'manual');
          res.end(JSON.stringify(image));return;
        }
        if(body?.op==='vision'){
          const worker=['exploration','daily-qzone','activity-chain'].includes(body.user);
          if(!body||Array.isArray(body)||Object.keys(body).some(k=>!['op','conversation','user','images','hint'].includes(k))||
            typeof body.conversation!=='string'||typeof body.user!=='string'||!c.enabled||!conversationAllowed(c,body.conversation)||
            !worker&&(!/^[1-9]\d{0,19}$/.test(body.user)||body.conversation.startsWith('private:')&&body.conversation!=='private:'+body.user))throw new FishError('QQ_BROKER_TARGET_DENIED');
          if(c.visionMode!=='codex')throw new FishError('CODEX_VISION_DISABLED');
          if(!Array.isArray(body.images)||body.images.length<1||body.images.length>6||body.hint!==undefined&&(typeof body.hint!=='string'||body.hint.length>500))throw new FishError('CODEX_VISION_INPUT_INVALID');
          const images=body.images.map((image:any)=>{
            if(!image||typeof image!=='object'||Array.isArray(image)||Object.keys(image).some(k=>!['base64','mime','label'].includes(k)))throw new FishError('CODEX_VISION_INPUT_INVALID');
            return decodeVisionBase64(image.base64,image.mime,image.label);
          });
          const sharedRunner=runner as (ImageRunner&Partial<VisionRunner>)|undefined;
          const results=await runCodexVision(root,store,images,{cfg:c,mock,signal:controller.signal,hint:body.hint,quota,
            runner:visionRunner??(typeof sharedRunner?.inspectImages==='function'?sharedRunner as VisionRunner:undefined)});
          res.end(JSON.stringify({images:results}));return;
        }
        if(!body||Object.keys(body).some(k=>!['op','conversation','user','messageId','request','plan','referenceIds','withoutReference','referenceNotes','context','source','offset','query','fileId'].includes(k))||
          typeof body.conversation!=='string'||typeof body.user!=='string'||!/^[1-9]\d{0,19}$/.test(body.user)||!c.enabled||!conversationAllowed(c,body.conversation)||
          (body.conversation.startsWith('private:')?body.conversation!=='private:'+body.user:!c.admins.includes(body.user)&&!c.groups.includes(body.conversation)))throw new FishError('QQ_BROKER_TARGET_DENIED');
        if(body.op==='status'){
          await quota.refresh(true);const account=quota.status();
          res.end(JSON.stringify({...qqResources(c,ledger,body.conversation,body.user),gpt:{blocksImages:false,decision:account.decision,reason:account.reason,remainingPercent:account.remaining,updatedAt:account.updatedAt,remainingImages:null}}));return;
        }
        if(body.op==='list'){res.end(JSON.stringify(library.list(body.conversation,body.user,body.source,body.offset,body.query)));return;}
        if(body.op==='view'){res.end(JSON.stringify(library.view(body.conversation,body.user,body.referenceIds)));return;}
        if(body.op==='files'){res.end(JSON.stringify(files.list(body.conversation,body.user,body.offset)));return;}
        if(body.op==='file'){res.end(JSON.stringify(files.resolve(body.conversation,body.user,body.fileId)));return;}
        if(body.op!=='image'||!c.images)throw new FishError('IMAGE_DISABLED');
        if(typeof body.messageId!=='string'||!body.messageId.trim()||body.messageId.length>200||typeof body.request!=='string'||body.request.length>2000||!body.request.trim())throw new FishError('INVALID_QQ_IMAGE_REQUEST');
        const checkBackground=()=>{
          if(!body.messageId.startsWith('explore:'))return;
          const id=/^explore:([a-f0-9-]{36}):[a-f0-9]{20}$/.exec(body.messageId)?.[1];
          if(!id||!exploration.settings().allowImages)throw new FishError('EXPLORATION_IMAGE_DISABLED');
          const run=exploration.get(id);exploration.guard(id,run.lock??'');
          if(run.owner!==body.user||body.conversation!=='private:'+run.owner)throw new FishError('QQ_BROKER_TARGET_DENIED');
        };checkBackground();
        const failureKey='qq-image-failure:'+JSON.stringify([body.conversation,body.messageId]);
        const existing=()=>{
          const row=store.db.prepare('SELECT rowid,state,image_id AS imageId,error FROM qq_image_requests WHERE conversation=? AND message_id=?').get(body.conversation,body.messageId);
          if(!row)return;
          const stored=row.state==='completed'?JSON.parse(store.getMeta('qq-image-result:'+row.imageId)??'{}'):{};
          return {state:row.state,imageId:row.imageId,error:row.error,ref:generatedShortRef(Number(row.rowid)),
            codexNote:stored.codexNote,attachedReferenceCount:stored.attachedReferenceCount};
        };
        const previous=existing();
        if(previous?.state==='failed')throw new ProviderError(String(previous.error),JSON.parse(store.getMeta(failureKey)??'{}'));
        if(previous){res.end(JSON.stringify({...previous,alreadyRequested:true,resources:qqResources(c,ledger,body.conversation,body.user)}));return;}
        const plan=validateImagePlan(body.plan,true);
        const referenceNotes=optionalImageText(body.referenceNotes,'referenceNotes'),context=optionalImageText(body.context,'context');
        const referenceIds=body.referenceIds??[];
        const blocked=library.missingReferences(body.conversation,body.user,referenceIds,body.request,plan,context,body.withoutReference);
        if(blocked){res.end(JSON.stringify(blocked));return;}
        const selected=library.select(body.conversation,body.user,referenceIds);
        const claimed=store.db.prepare('INSERT OR IGNORE INTO qq_image_requests VALUES (?,?,?,?,?)').run(body.conversation,body.messageId,'claimed','','').changes;
        if(!claimed){const record=existing();if(record?.state==='failed')throw new ProviderError(String(record.error),JSON.parse(store.getMeta(failureKey)??'{}'));res.end(JSON.stringify({...record,alreadyRequested:true,resources:qqResources(c,ledger,body.conversation,body.user)}));return;}
        try{
          const before=await quota.beforeImage();
          checkBackground();
          const fields=Object.entries(imageFields).flatMap(([key,label])=>{
            const value=plan[key as keyof typeof imageFields];
            return value?[label+'：'+safeImageText(value,300)]:[];
          });
          const prompt=['用户这次想画：'+safeImageText(body.request,2000),...fields].join('\n');
          const character=selected.some(i=>i.id==='character');
          // QQ's model already chose the scene and references. Selecting its
          // own reference must not replace another subject with Whale-chan.
          const result=await runCodexImage(root,prompt,{cfg:c,ledger,group:body.conversation,signal:controller.signal,mock,character:false,references:selected,runner,gif:plan.gif,context,referenceNotes});
          if(result.error==='CODEX_RATE_LIMITED')quota.limited(new CodexRateLimitError(result.retryAt));
          await quota.afterImage(result.id,before);
          if(!result.ok||result.manifest?.length!==1)throw new ProviderError(result.error??'CODEX_IMAGE_GENERATION_FAILED',{...(result.failure??{}),elapsedMs:result.elapsedMs,nativeImageCompletions:result.nativeImageCompletions??0});
          const details={codexNote:result.codexNote,attachedReferenceCount:selected.length};
          store.transaction(()=>{
            store.setMeta('qq-image-result:'+result.id,JSON.stringify(details));
            store.db.prepare("UPDATE qq_image_requests SET state='completed',image_id=? WHERE conversation=? AND message_id=?").run(result.id,body.conversation,body.messageId);
          });
          store.audit('qq-image',body.conversation,result.id);
          res.end(JSON.stringify({imageId:result.id,ref:existing()!.ref,manifest:result.manifest[0],
            ...generatedInfo(result.outputDir+'/'+result.manifest[0].name),mock,references:selected.map(({path,...image})=>image),
            characterReference:character,...details,resources:qqResources(c,ledger,body.conversation,body.user)}));
        }catch(e){store.setMeta(failureKey,JSON.stringify(toolFailure(e,'generate_image')));store.db.prepare("UPDATE qq_image_requests SET state='failed',error=? WHERE conversation=? AND message_id=?").run(codeOf(e),body.conversation,body.messageId);throw e;}
      }catch(e){if(!res.destroyed){res.statusCode=400;res.end(JSON.stringify({error:codeOf(e),...(e instanceof ProviderError?{diagnostic:e.diagnostic}:{})}));}}
      finally{res.off('close',disconnected);controllers.delete(controller);}
    })();active.add(work);void work.finally(()=>active.delete(work));
  });
  server.requestTimeout=300000;server.headersTimeout=5000;server.listen(socket);await once(server,'listening');fs.chmodSync(socket,0o600);
  return {socket,async close(){closing=true;for(const c of controllers)c.abort();await Promise.allSettled(active);server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));fs.rmSync(socket,{force:true});}};
}
