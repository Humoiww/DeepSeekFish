import {randomUUID} from 'node:crypto';
import {diagnosticSafe, ProviderError} from '../diagnostics.js';
import {codeOf,FishError} from '../types.js';
import type {Store} from '../storage/db.js';
import {imageRefSuggestions} from '../qq/image-ref.js';

// Only explicitly public fields cross into a model request. ProviderError can
// also carry raw response bodies and private diagnostics; never copy it whole.
const publicFields=['stage','operation','field','requestId','resultId','section','availableSections','entryId','currentVersion','submittedVersion','elapsedMs','limitMs','timeoutMs','nativeImageCompletions','httpStatus','providerCode','providerMessage','httpAttempts','responseReceived','cleanupState','action','reason','retcode','nativeCode','submissionStatus','requestSent','deliveryStatus','postId','protocolIssues','invalidId','hint','blockedReason'] as const;
const curiosityTools=new Set(['read_curiosity','write_curiosity','save_curiosity_summary','skip_curiosity_summary']);
export const isCuriosityTool=(name:string)=>curiosityTools.has(name);
const curiosityFailureReasons:Record<string,string>={
  TOOL_NOT_ALLOWED:'当前回合或会话没有开放此好奇心日志工具。请以当前提供的工具为准。',
  DUPLICATE_TOOL_CALL:'本轮已处理过相同的工具调用 ID。如果仍需操作，请发起新的调用。',
  NURSERY_TOKEN_DISCLOSURE:'参数中含有托儿所访问令牌，不能写入或用于搜索公开日志。请移除令牌后重试。',
  EXPLORATION_NOT_FOUND:'这次探索已无法找到，当前工具调用已停止。',
  EXPLORATION_CANCELLED:'这次探索已取消或运行许可已过期，日志操作已停止。',
  EXPLORATION_OWNER_NOT_ALLOWED:'当前探索对应的主人会话已失去授权，日志操作已停止。',
  CURIOSITY_SUMMARY_ALREADY_FINISHED:'本轮已决定保存或跳过整理，每轮只处理一次。',
  CURIOSITY_SUMMARY_LEASE_LOST:'自动整理任务的运行许可已过期或已转交，本轮没有保存。',
  CURIOSITY_SUMMARY_NEW_SPEECH:'会话中出现了更新的发言，本轮整理依据的内容已过时，系统会等会话再次安静后重新检查。',
  CURIOSITY_SUMMARY_DECISION_STALLED:'自动整理已用完本轮调用次数，仍未成功保存或跳过。请按最近的工具回执修正参数。',
  INTERNAL_ERROR:'日志服务处理时发生内部错误。请稍后再试；持续失败时请维护者查看运行日志。',
};
const DEFAULT_ERROR_HINTS: Record<string,string>={
  DEV_SOURCE_INVALID:'messageNumber 超出本轮可选范围，请对照 developmentMessages 中的 messageNumber 传参。',
  DEV_BRIEF_REQUIRED:'请填写 brief，用简明文字说明要转交开发搭档的具体需求或问题。',
  NURSERY_ARGS_INVALID:'托儿所工具参数不符合该 action 的字段要求，请核对必填项、允许字段和取值范围。',
  CURIOSITY_VERSION_CHANGED:'该好奇心条目已被更新，请改用 currentVersion 重试，或先调用 read_curiosity 查看最新内容。',
  CURIOSITY_NOT_FOUND:'未找到该好奇心条目 ID，请先用 read_curiosity 查询现有 ID，或省略 id 新建条目。',
  CODEX_NATIVE_GIF_NOT_ENABLED:'当前未启用原生 GIF 生图；需要静态图请去掉动图要求，需要动效请改用 generate_video。',
  TOOL_RESULT_NOT_FOUND:'未找到该 resultId，只能继续读取本轮工具返回的真实 resultId，不能传 call_id 或历史轮次 ID。',
  QQ_MEDIA_NOT_AVAILABLE:'当前会话找不到该已收藏表情/媒体 ID，请先用 find_memes 或 list_images 查询真实可用 ID。',
  QQ_MEME_SAME_TURN_ECHO:'这是对方本轮刚发来的图，不要原样复读回去。想回表情请先用 find_memes 从收藏里挑一张能接梗的其他表情包，或者直接用文字/颜文字回复。',
  IMAGE_REFERENCE_NOT_AVAILABLE:'该图片 ID 在当前图库不可用，请先用 list_images 核对有效 ID。',
  MEMORY_REFERENCE_NOT_FOUND:'当前会话范围内没有可读的对应记录。请先用 search_memory 找到实际记录 ID；保存小记时也可省略 references。',
  VIDEO_STUDIO_INVALID_INPUT:'请核对工坊参数。对照模式需要 before 和 after 的 clips，素材用入库后的 assetPath 或 solid:#RRGGBB。',
  VIDEO_STUDIO_TIMELINE_REQUIRED:'这个项目还没有 timeline.json，请给 video_studio_render 提供时间线。',
  VIDEO_STUDIO_INVALID_NAME:'用中文、英文字母、数字、短横线或下划线写有意义的主题短名。项目会自动补日期。后续直接用回执里的完整项目名。',
  VIDEO_STUDIO_PRIVATE_DATA:'工坊文件里请只留剪辑内容，去掉路径、凭据、QQ 号码及其他隐私信息。',
  VIDEO_STUDIO_WORKER_FAILED:'Windows 工坊未完成，请查看 workerCode。核对项目、时间线及素材后再决定是否发起新任务。',
  VIDEO_STUDIO_JOB_PENDING:'原任务还未确认完成。用 video_studio_status 查询 jobId，渲染或上传写入无需重复提交。',
  VIDEO_STUDIO_PROJECT_BUSY:'该项目已有任务。先用 video_studio_status 查原 jobId 或列出近期任务。',
  VIDEO_STUDIO_IMAGE_PENDING:'原生图任务尚未确认。可稍后查图库，已有图直接用 op=import。',
  VIDEO_STUDIO_IMAGE_TOO_LARGE:'工坊素材图最多 10 MiB。请选择较小的图库原图。',
  VIDEO_STUDIO_ARTIFACT_TOO_LARGE:'产物超过本次回传或投递的大小上限，可留在项目目录。',
  VIDEO_STUDIO_INVALID_ARTIFACT:'指定产物不存在，或与项目验收回执不匹配。请核对 compare、preview 或 storyboard。',
  VIDEO_STUDIO_HASH_MISMATCH:'产物或素材的完整性校验失败，可能已经被另一轮渲染替换。请查询当前回执。',
  VIDEO_STUDIO_DELIVERY_UNCONFIRMED:'QQ 回执未确认，切勿重复发送同一产物。',
  VIDEO_STUDIO_DELIVERY_NOT_REQUESTED:'这次探索没有主人的手动指令。先把成片和验收回执留在工作区，等主人要看再发送。',
  INVALID_TOOL_ARGS:'工具参数缺失必填项、包含未定义字段或类型不符，请按该工具参数说明重新填写。',
  INVALID_TOOL_JSON:'工具参数必须是完整的 JSON 对象，请补全引号、括号和字段后再调用。',
  TIEBA_THREAD_ID_REQUIRED:'该贴吧链接缺少有效的帖子 ID（/p/<数字>），请传入完整帖子或楼层链接。',
  TIEBA_LIKE_INPUT_INVALID:'请使用读帖或回复通知返回的官方帖子、楼层或楼中楼链接。层级能从链接确定时，省略 targetScope 即可。',
  TIEBA_LIKE_RATE_LIMITED:'已到点赞频率上限，本次没有发送。先继续浏览，等限制结束后再点赞。',
  TIEBA_LIKE_REJECTED:'贴吧明确拒绝了本次点赞。请查看回执或跳过这条。',
  TIEBA_LIKE_CHALLENGE:'贴吧要求安全验证。本次点赞未确认，请先跳过，避免反复提交。',
  TIEBA_LIKE_UNCONFIRMED:'本次点赞结果不明确。请勿重复提交或用其他链接重新点同一条。',
  WEB_HTTP_403:'目标站点拒绝访问（HTTP 403），无法读取该链接，可换其他来源或跳过。',
  WEB_HTTP_404:'目标页面不存在（HTTP 404），请检查链接或跳过。',
  BILIBILI_SUBMIT_NOT_OBSERVED:'未能确认发动态提交成功（未观测到发布请求或正文校验未匹配），请结合 blockedReason 排查，切勿盲目重复发布。',
};

/** Add hints to receipts returned as data as well as to thrown errors. */
export function withToolErrorHints(value:unknown):any{
  if(typeof value==='string'&&Object.hasOwn(DEFAULT_ERROR_HINTS,value))return {error:value,hint:DEFAULT_ERROR_HINTS[value]};
  if(!value||typeof value!=='object'||Array.isArray(value))return value;
  const receipt=value as Record<string,any>;
  let out=receipt;
  if(typeof receipt.error==='string'&&Object.hasOwn(DEFAULT_ERROR_HINTS,receipt.error)&&
     !receipt.hint&&!receipt.issue?.reason&&(!receipt.reason||receipt.error==='MEMORY_REFERENCE_NOT_FOUND')){
    out={...out,hint:DEFAULT_ERROR_HINTS[receipt.error]};
  }
  for(const key of ['images','unavailable']){
    if(!Array.isArray(receipt[key]))continue;
    const items=receipt[key].map(withToolErrorHints);
    if(items.some((item:unknown,index:number)=>item!==receipt[key][index]))out={...out,[key]:items};
  }
  return out;
}

export function toolArgumentError(field:string,reason:string){
  return new ProviderError('INVALID_TOOL_ARGS',{field,reason});
}

export function toolFailure(e:unknown,stage:string){
  const err=e as {diagnostic?:Record<string,unknown>;code?:string;cause?:{code?:string}};
  const details=err?.diagnostic??{};
  const out:Record<string,any>={error:codeOf(e),stage};
  for(const key of publicFields){
    const value=details[key];
    if(value===null||typeof value==='boolean'||typeof value==='number')out[key]=value;
    else if(typeof value==='string')out[key]=diagnosticSafe(value.slice(0,360));
    else if((key==='availableSections'||key==='protocolIssues')&&Array.isArray(value))out[key]=value.filter(v=>typeof v==='string').slice(0,16).map(v=>diagnosticSafe(v.slice(0,120)));
  }
  if(stage.startsWith('video_studio_')){
    if(typeof details.jobId==='string'&&/^[0-9a-f-]{36}$/i.test(details.jobId))out.jobId=details.jobId;
    if(typeof details.workerCode==='string'&&/^[a-z][a-z0-9_]{0,127}$/i.test(details.workerCode))out.workerCode=details.workerCode;
    if(details.pending===true){out.pending=true;out.isError=false;}
  }
  if(Array.isArray(details.issues))out.protocolIssues=details.issues.filter(v=>typeof v==='string').slice(0,8).map(v=>diagnosticSafe(v.slice(0,120)));
  if(Array.isArray(details.didYouMean))out.didYouMean=imageRefSuggestions(details.didYouMean);
  const name=e instanceof Error?e.name:undefined;
  if(!out.reason&&(name==='TimeoutError'||name==='AbortError'))out.reason=name==='TimeoutError'?'timeout':'aborted';
  if(!out.reason&&e instanceof TypeError&&e.message==='fetch failed')out.reason='network_request_failed';
  if(isCuriosityTool(stage)){
    if(out.reason==='timeout')out.reason='好奇心日志操作超过等待时限，请稍后重试。';
    if(out.reason==='aborted')out.reason='好奇心日志操作已中断，本次调用已停止。';
    if(!out.reason&&Object.hasOwn(curiosityFailureReasons,out.error))out.reason=curiosityFailureReasons[out.error];
  }
  const native=err?.cause?.code??err?.code;
  if(typeof native==='string'&&/^(?:E[A-Z0-9]+|UND_ERR_[A-Z_]+)$/.test(native))out.nativeCode=native;
  return withToolErrorHints(out) as Record<string,any>&{error:string;stage:string};
}

export function toolArgs(raw:string){
  try{return JSON.parse(raw);}
  catch{throw new ProviderError('INVALID_TOOL_JSON',{stage:'parse_tool_arguments'});}
}

export function actionState(value:any):string{
  if(value?.deliveryStatus==='queued'||value?.queued===true)return 'queued';
  if(value?.pending===true&&value?.isError===false){
    if(value.deliveryStatus==='leased')return 'running';
    if(value.deliveryStatus==='unknown')return 'unconfirmed';
  }
  if(value?.deliveryStatus==='running'&&value?.submissionStatus==='running')return 'running';
  if(value?.deliveryStatus==='cancelled'||value?.deliveryStatus==='skipped')return value.deliveryStatus;
  if(value?.visibility==='removed_by_system'||value?.deliveryStatus==='deleted')return 'deleted';
  if(value?.deliveryStatus==='accepted')return 'accepted';
  if(['unavailable','login_required','blocked','error'].includes(value?.status))return 'failed';
  if(value?.deliveryStatus==='unconfirmed'||value?.state==='unknown')return 'unconfirmed';
  if(value?.error||value?.deliveryStatus==='failed'||value?.ok===false||value?.success===false||value?.state==='failed'||value?.memory?.ok===false)return 'failed';
  if(Array.isArray(value?.images)&&value.images.length){
    const states=new Set(value.images.map(actionState));
    if(states.size===1)return String([...states][0]);
    if([...states].some(s=>s!=='completed'))return 'partial';
  }
  return 'completed';
}

export type DispatchPhase='before'|'dispatch'|'submitted';
export function sendFailure(e:unknown,stage:string,phase:DispatchPhase){
  const info=toolFailure(e,stage);
  if(info.submissionStatus&&info.deliveryStatus)return info;
  const rejected=info.error==='ONEBOT_ACTION_FAILED'||/^QZONE_PUBLISH_REJECTED_/.test(info.error);
  const before=info.requestSent===false||phase==='before'||['ONEBOT_NOT_CONNECTED','ONEBOT_BUSY','ONEBOT_CONNECT_FAILED','DAILY_NEWS_CONNECT_FAILED','QQ_FILE_TOO_LARGE','ONEBOT_INVALID_TARGET','ONEBOT_GROUP_NOT_ALLOWED','QQ_GROUP_NOT_ALLOWED','QQ_DELIVERY_PAUSED','QQ_MEDIA_TOO_LARGE','QQ_MEDIA_NOT_AVAILABLE'].includes(info.error);
  const submitted=info.requestSent===true||phase==='submitted'||['ONEBOT_SEND_UNCONFIRMED','ONEBOT_ACTION_TIMEOUT','ONEBOT_DISCONNECTED'].includes(info.error);
  const submissionStatus=before?'not_submitted':rejected?'rejected':submitted?'submitted_unconfirmed':'unknown';
  return {...info,submissionStatus,requestSent:before?false:rejected||submitted?true:null,deliveryStatus:before||rejected?'failed':'unconfirmed',retryScheduled:false};
}

/** Carry an unread receipt into the next ordinary request in the same scope.
 * The full trace stays private. Reading the record never triggers an action.
 */
export class UnreadFeedback {
  private key:string;
  private delivered=new Set<string>();
  constructor(private store:Store,scope:string){this.key='unread-tool:'+scope;}
  private rows():{id:string;at:number;tool:string;receipt:Record<string,unknown>}[]{
    const rows=JSON.parse(this.store.getMeta(this.key)??'[]');
    const cutoff=Date.now()-15*60000;
    return rows.filter((row:{at:number})=>row.at>=cutoff).slice(-4);
  }
  previous(){
    const rows=this.store.transaction(()=>{
      const saved=this.store.getMeta(this.key);
      const current=this.rows();
      if(saved&&saved!==JSON.stringify(current))this.save(current);
      return current;
    });
    for(const row of rows)this.delivered.add(row.id);
    return rows.length?{previousToolErrors:rows.map(({at,tool,receipt})=>({at,tool,receipt}))}:{};
  }
  record(tool:string,value:any){
    if(!value||typeof value!=='object')return;
    if(value.pending===true&&value.isError===false)return;
    const failure=value.memory?.ok===false?value.memory:value;
    const items=Array.isArray(value.images)?value.images.filter((x:any)=>x?.error||x?.deliveryStatus==='unconfirmed'):[];
    if(['completed','accepted','queued','running','cancelled','skipped'].includes(actionState(value)))return;
    const summary=(v:any)=>{
      const fields=['error',...publicFields,'step','accepted','notSubmitted','pageNotice','errorMessage','errorCode','visibility','state','submitted','published','url','attemptedTokens','limit','version','imageId','fileId','id','position','message','status','notice'];
      const compact:Record<string,any>={};
      for(const k of fields){
        const val=v[k];if(typeof val==='string')compact[k]=diagnosticSafe(val.slice(0,k==='url'?2048:360));
        else if(typeof val==='number'||typeof val==='boolean'||val===null)compact[k]=val;
        else if(['availableSections','protocolIssues'].includes(k)&&Array.isArray(val))compact[k]=val.filter(x=>typeof x==='string').slice(0,12).map(x=>diagnosticSafe(x.slice(0,120)));
      }
      if(Array.isArray(v.availableSources))compact.availableSources=v.availableSources.filter((x:any)=>typeof x==='string').slice(0,8).map((x:string)=>diagnosticSafe(x.slice(0,2048)));
      if(Array.isArray(v.invalidSources))compact.invalidSources=v.invalidSources.slice(0,4).map((x:any)=>({index:x?.index,reason:diagnosticSafe(String(x?.reason??'').slice(0,160)),value:diagnosticSafe(String(x?.value??'').slice(0,2048))}));
      if(v.issue)compact.issue={field:diagnosticSafe(String(v.issue.field??'').slice(0,80)),reason:diagnosticSafe(String(v.issue.reason??'').slice(0,250))};
      if(Array.isArray(v.didYouMean))compact.didYouMean=imageRefSuggestions(v.didYouMean);
      return withToolErrorHints(compact);
    };
    const receipt=summary(failure);if(failure.receipt)receipt.receipt=summary(failure.receipt);
    if(items.length)receipt.items=items.slice(0,12).map(summary);
    const row={id:randomUUID(),at:Date.now(),tool,receipt};
    this.store.transaction(()=>this.save([...this.rows(),row].slice(-4)));
    this.delivered.add(row.id);
  }
  private save(rows:ReturnType<UnreadFeedback['rows']>){
    if(rows.length)this.store.setMeta(this.key,JSON.stringify(rows));
    else this.store.db.prepare('DELETE FROM meta WHERE key=?').run(this.key);
  }
  acknowledged(){
    if(!this.delivered.size)return;
    this.store.transaction(()=>{
      const keep=this.rows().filter(r=>!this.delivered.has(r.id));
      this.save(keep);
    });
    this.delivered.clear();
  }
}
