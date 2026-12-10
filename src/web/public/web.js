'use strict';
const $=id=>document.getElementById(id);
const imageUrls=new Set();
let token=sessionStorage.getItem('fish-token')||'',state,currentId=null,mode='chat',busy=false,abortController,tailnetOwner=false;
let sessionRequest=0;
const errors={CODEX_IMAGE_ONLY:'当前服务器仅启用 Codex 生图，不提供普通执行任务。',CODEX_RATE_LIMITED:'Codex 本次请求被服务端限流。账号状态仍可查看，系统不会因此锁住后续生图。',PERSONA_INVALID:'人格内容格式不正确，最多20块、合计24 KiB。',PERSONA_EMPTY:'请至少保留一块人格内容。',PERSONA_CHANGED_RELOAD:'人格已在其他页面修改，请复制未保存内容后重新打开。',IMAGE_RESET_BUSY:'还有请求正在处理，请完成后再重置本地生图计数。',IMAGE_BUDGET_EXHAUSTED:'今天的本地生图额度已用完；可等待明天，或使用右侧 Reset 本地计数。',CODEX_BUDGET_EXHAUSTED:'今天的 Codex 任务额度已用完。',CODEX_TIME_BUDGET:'今天的 Codex 时长额度不足。',CODEX_BUSY:'已有 Codex 任务正在运行，请完成后再试。',CODEX_PROJECT_LOGIN_REQUIRED:'请在项目终端运行 bash scripts/manage.sh codex-login --device-auth（Windows：npm run cli -- codex-login --device-auth）后重试。',CHARACTER_REFERENCE_MISSING:'缺少鲸酱设定图，请恢复仓库中的 assets/character/whalechan-reference.png，或将自定义图放到 runtime/character/whalechan-reference.png。',CHARACTER_REFERENCE_NOT_USED:'Codex 没有确认使用设定图，未发布图片。',IMAGE_PLAN_REQUIRED:'模型未返回有效画面方案，未开始生图。',INVALID_IMAGE_PLAN:'画面方案格式不正确，未开始生图。',CODEX_IMAGE_CANCELLED_OR_TIMED_OUT:'生图已取消或超时，已发生的调用仍计入额度。',CODEX_IMAGE_UNSUPPORTED_OR_MISSING:'未收到 Codex 原生生图结果，未发布图片。',ARTIFACT_CHANGED:'图片文件发生变化，已停止提供该文件。',DEEPSEEK_KEY_MISSING:'请先在「连接与设置」中保存 DeepSeek API Key。',LOCAL_AUTH_REQUIRED:'本机连接已失效，请重新输入令牌。',DEEPSEEK_HTTP_401:'API Key 无效，请检查连接设置。',DEEPSEEK_HTTP_402:'DeepSeek 账户余额不足。',DEEPSEEK_HTTP_429:'DeepSeek 请求过于频繁，请稍后重试。',DEEPSEEK_HTTP_400:'模型或请求参数不受支持，请检查模型设置。',CNY_BUDGET_EXHAUSTED:'今日人民币额度不足以预留本次请求；香港时间 00:00 恢复。',DAILY_REQUEST_LIMIT:'今日请求次数已到上限。',OUTPUT_LIMIT_EXCEEDED:'本次输出设置超过允许上限。',MODEL_PRICE_UNKNOWN:'此模型尚未配置计费单价，未发起请求。',CHAT_CANCELLED:'本次请求已停止。已发生的调用或文件写入会保留。',CHAT_BUSY:'此会话正在处理消息，请稍后再发。',CONVERSATION_LIMIT_CREATE_NEW:'当前会话已满，请开启新的对话。',TOOL_LIMIT_OR_DISABLED:'本次工具调用达到上限，或当前模式不允许工具。',BOOTSTRAP_EXPIRED:'自动连接链接已使用或过期，请输入本机令牌。'};
Object.assign(errors,{
  OPENCODE_KEY_MISSING:'请在「连接与设置」中保存 OpenCode Go API Key。',
  OPENCODE_HTTP_400:'OpenCode Go 拒绝了模型或请求参数。',
  OPENCODE_HTTP_401:'OpenCode Go 密钥无效。',
  OPENCODE_HTTP_402:'OpenCode Go 额度或余额不足。',
  OPENCODE_HTTP_403:'OpenCode Go 密钥、订阅或所选模型权限不足。',
  OPENCODE_HTTP_429:'OpenCode Go 限流，请查看右侧的实际回执。',
  OPENCODE_TIMEOUT:'OpenCode Go 本次请求超时。',
  OPENCODE_NETWORK_ERROR:'无法连接 OpenCode Go。',
  OPENCODE_VISION_UNSUPPORTED:'此 OpenCode Go 模型不支持识图。请配置默认 DeepSeek 密钥以启用视觉回落。',
  OPENCODE_TOOLS_UNSUPPORTED:'此 OpenCode Go 模型不支持本次请求使用的工具。',
  OPENCODE_MODELS_UNAVAILABLE:'暂时无法取得 OpenCode Go 模型目录。',
  OPENCODE_MODELS_REFRESH_WAIT:'请间隔 10 秒再刷新模型。',
  OPENCODE_CANCELLED:'已取消 OpenCode Go 请求。',
  INVALID_CONNECTION_PRESET:'预设信息有误，请核对名称、模型和密钥槽。',
  CONNECTION_PRESET_NOT_FOUND:'该连接预设已不存在。',
  CONNECTION_PRESET_NAME_REQUIRED:'请输入预设名称。',
  INVALID_KEY_SLOT:'密钥槽使用 1～48 位小写字母、数字、下划线或短横线。',
  INVALID_CONNECTION_MODEL:'请选择一个模型。',
  INVALID_API_KEY:'密钥格式不正确。',
});
const explain=e=>errors[e]||(/^OPENCODE_HTTP_\d{3}$/.test(e)?'OpenCode Go 返回 HTTP '+e.slice(-3):'操作未完成：'+e);
const node=(tag,className,text)=>{const n=document.createElement(tag);if(className)n.className=className;if(text!==undefined)n.textContent=text;return n;};
function toast(text){$('toast').textContent=text;$('toast').hidden=false;clearTimeout(toast.timer);toast.timer=setTimeout(()=>$('toast').hidden=true,5000);}
async function api(path,value,signal){
  const r=await fetch('/api/'+path,{method:value===undefined?'GET':'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:value===undefined?undefined:JSON.stringify(value),signal});
  const data=await r.json();if(!r.ok){if(r.status===401&&!tailnetOwner&&!$('auth-dialog').open)$('auth-dialog').showModal();throw Object.assign(Error(data.error||'REQUEST_FAILED'),{detail:data.detail});}return data;
}
function setMode(next){mode=next;for(const key of ['chat','agent','image']){const button=$('mode-'+key);button.classList.toggle('selected',next===key);button.setAttribute('aria-pressed',String(next===key));}$('mode-note').textContent=next==='image'?'发送即授权本次一张：模型设计 → Codex 生图，可随时停止。':next==='agent'?'可操作会话文件；明确画图请求会自动进入单张生图流程。':'明确请求画图时，小鱼会设计方案并交给 Codex 生成一张。';}

function quotaTime(seconds){return Number.isFinite(seconds)?new Date(seconds*1000).toLocaleString('zh-CN',{timeZone:'Asia/Hong_Kong',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}):'未提供';}
function quotaUpdated(at){return at?'更新于 '+quotaTime(at/1000)+'（香港）':'尚未取得数据';}
function quotaAmount(amount,currency){
  return ({CNY:'¥',USD:'$'}[currency]??currency+' ')+amount;
}
function renderDeepSeekBalance(value){
  const content=$('deepseek-balance-content');
  content.replaceChildren();
  if(!value?.configured){
    content.append(node('p','quota-status',value?.error?'暂时无法读取 API Key':'未配置 DeepSeek API Key'));
    return;
  }
  const balance=value.balance;
  if(balance){
    const amount=node('div','quota-balance');
    amount.append(node('strong','',quotaAmount(balance.totalBalance,balance.currency)),
      node('span',value.isAvailable?'quota-status':'quota-error',value.isAvailable?'可用':'余额不足'));
    content.append(amount,node('small','quota-details','充值 '+quotaAmount(balance.toppedUpBalance,balance.currency)+' · 赠送 '+quotaAmount(balance.grantedBalance,balance.currency)));
  }else if(value.isAvailable===false)content.append(node('p','quota-error','账户余额不可用'));
  else if(!value.error)content.append(node('p','quota-status','等待 DeepSeek 返回余额…'));
  if(value.error){
    const message=value.error==='DEEPSEEK_BALANCE_HTTP_401'?'API Key 验证失败':
      value.error==='DEEPSEEK_BALANCE_TIMEOUT'?'读取余额超时':'读取余额失败';
    content.append(node('small','quota-error',message+'（'+value.error+'）'+(value.stale?' · 显示上次余额':'')));
  }
  if(value.checkedAt)content.append(node('small','quota-updated',(value.mock?'离线示例 · ':'')+quotaUpdated(value.checkedAt)));
}
function renderAgyQuota(value){
  const content=$('agy-quota-content');
  content.replaceChildren();
  for(const [label,window] of [['每周剩余',value?.weekly],['5 小时剩余',value?.fiveHour]]){
    if(!window)continue;
    const row=node('div','quota-compact'),line=node('div','quota-line');
    line.append(node('span','',label),node('strong','',window.remainingPercent+'%'));
    const meter=node('div','meter'),bar=node('i');
    bar.style.width=window.remainingPercent+'%';
    meter.append(bar);
    row.append(line,meter,node('small','quota-details','重置 '+(window.resetAt?quotaTime(window.resetAt/1000)+'（香港）':'未提供')));
    content.append(row);
  }
  const message=value?.pending?'等待开发服务刷新…':
    value?.error==='DEV_AGY_QUOTA_BUSY'?'开发任务运行中，已跳过本次刷新':
    value?.error==='DEV_AGY_BRIDGE_UNAVAILABLE'?'AGY 桥接暂时无法连接':
    value?.error?'读取额度失败（'+value.error+'）':
    !value?.checkedAt?'AGY 桥接离线或尚未同步额度':'';
  if(message)content.append(node('small',value?.error?'quota-error':'quota-status',message));
  if(value?.checkedAt)content.append(node('small','quota-updated',(value.stale?'上次有效数据 · ':'')+quotaUpdated(value.checkedAt)));
}
function renderCodexQuota(q){
  const content=$('codex-quota-content');content.replaceChildren();if(!q){content.append(node('p','muted','等待服务端提供额度…'));return;}
  const pools=q.pools??[];
  const all=pools.flatMap(p=>(p?.windows??[]).filter(w=>Number.isFinite(w?.remainingPercent)).map(w=>({...w,pool:p.name}))),weekly=all.filter(w=>w.windowDurationMins===10080);
  if(!weekly.length){const missing=node('div','quota-weekly');missing.append(node('span','','本周剩余额度'),node('strong','','—'),node('small','','接口尚未提供周窗口数据'));content.append(missing);}
  for(const w of [...weekly,...all.filter(w=>w.windowDurationMins!==10080)]){const weeklyWindow=w.windowDurationMins===10080,box=node('div',weeklyWindow?'quota-weekly':'quota-window');box.append(node('span','',weeklyWindow?'本周剩余额度 · '+w.pool:(w.windowDurationMins===null?'未知时长窗口':w.windowDurationMins<1440?w.windowDurationMins/60+' 小时窗口':w.windowDurationMins/1440+' 天窗口')+' · '+w.pool),node('strong','',Number(w.remainingPercent.toFixed(1))+'%'));const meter=node('div','meter'),bar=node('i');bar.style.width=w.remainingPercent+'%';meter.append(bar);box.append(meter,node('small','','重置：'+quotaTime(w.resetsAt)));content.append(box);}
  for(const p of pools)if(p?.credits)content.append(node('p','quota-credits',p.name+' Credits：'+(p.credits.unlimited?'无限':p.credits.balance??(p.credits.hasCredits?'有额度，余额未提供':'未提供可用余额'))));
  if(q.error)content.append(node('small','quota-error','额度读取：'+q.error));
  if(q.retryAt)content.append(node('small','quota-error','上次服务端限流提供的重试时间：'+quotaTime(q.retryAt/1000)));
  content.append(node('small','quota-updated',(q.mock?'离线示例 · ':q.loading?'刷新中 · ':'')+(q.updatedAt?'更新 '+quotaTime(q.updatedAt/1000):'尚无有效数据')+' · 每5分钟自动刷新'));
  const latest=q.recentUsage?.[0];if(latest)content.append(node('small','quota-observation',latest.changes?.length?'最近一次窗口变化：'+latest.changes.map(c=>c.window+' +'+c.percentagePoints+' 个百分点').join('，')+'（可能包含其他调用）':'最近一次窗口消耗暂不可比较；不推算剩余张数。'));
}
function renderCompanion(companion){
  for(const key of ['mood','stamina']){
    const value=companion?.[key],meter=$(key+'-meter'),max=key==='stamina'?(companion?.staminaMax??100):100;
    meter.max=max;
    meter.hidden=!Number.isFinite(value);
    if(!meter.hidden)meter.value=value;
    $(key+'-value').textContent=value===null?'已关闭':meter.hidden?'—':value+' / '+max;
  }
}
function renderOpenCodeQuota(value){
  const card=$('opencode-quota-card'),balance=$('deepseek-balance-card'),content=$('opencode-quota-content');
  card.hidden=!(value?.active||value?.configured);
  if(card.hidden)return;
  if(value.active&&card.nextElementSibling!==balance)balance.before(card);
  if(!value.active&&card.previousElementSibling!==balance)balance.after(card);
  content.replaceChildren();
  for(const [key,label] of [['rolling','5 小时'],['weekly','1 周'],['monthly','1 月']]){
    const window=value.usage?.[key];
    const percent=window?.percent;
    const row=node('div','quota-compact'),line=node('div','quota-line');
    line.append(node('span','',label),node('strong','',Number.isFinite(percent)?'已用 '+percent+'%':'—'));
    row.append(line);
    if(Number.isFinite(percent)){
      const meter=node('div','meter'),bar=node('i');
      bar.style.width=percent+'%';
      meter.append(bar);
      row.append(meter,node('small','quota-details','重置 '+quotaTime(window.resetsAt/1000)+'（香港）'));
      if(window.status==='rate-limited')row.append(node('small','quota-error','已达订阅限额'));
    }
    content.append(row);
  }
  if(value.error){
    const message=value.error==='OPENCODE_USAGE_HTTP_401'?'API Key 验证失败':
      value.error==='OPENCODE_USAGE_HTTP_403'?'当前 API Key 无 Go 订阅权限':
      value.error==='OPENCODE_USAGE_TIMEOUT'?'读取额度超时':'读取额度失败';
    content.append(node('small','quota-error',message+'（'+value.error+'）'+(value.checkedAt?' · 显示上次数据':'')));
  }else if(!value.checkedAt){
    const message=value.mock?'离线模式':!value.keyConfigured?'当前 OpenCode Go 密钥槽未配置':'等待读取订阅额度…';
    content.append(node('small','quota-status',message));
  }
  if(value.checkedAt)content.append(node('small','quota-updated',quotaUpdated(value.checkedAt)));
}

let directoryRequest=0,openCodeDraft='',openCodeDisableThinking=true;
const unknownThinking='未实测关闭思考，暂按默认运行';
const connectionName=provider=>provider==='opencode_go'?'OpenCode Go':'DeepSeek';
const draftKeySlot=()=>$('api-key-slot').value.trim()||$('api-provider').value;
function keySlotStatus(){
  const provider=$('api-provider').value,slot=draftKeySlot(),providerStatus=state.providers?.[provider];
  $('api-key-label').textContent=connectionName(provider)+' API Key';
  $('key-state').textContent=providerStatus?.keys?.[slot]?.configured?'已配置 · 留空保留':'尚未配置';
  $('provider-key-slots').replaceChildren(...Object.keys(providerStatus?.keys??{}).map(slot=>{
    const option=node('option');option.value=slot;return option;
  }));
}
function updateOpenCodeThinking(){
  const select=$('opencode-model'),option=select.selectedOptions[0],toggle=$('opencode-disable-thinking');
  const note=$('opencode-thinking-note');
  if(!toggle||!note)return;
  const supported=!select.disabled&&!option?.disabled&&option?.dataset.disableThinkingSupport==='supported';
  toggle.disabled=!supported;
  toggle.checked=supported&&openCodeDisableThinking;
  const reason=option?.dataset.disableThinkingReason??unknownThinking;
  note.textContent=supported?'':'（'+reason+'）';
}
async function loadOpenCodeModels(force=false){
  if($('api-provider').value!=='opencode_go')return;
  const id=++directoryRequest,slot=draftKeySlot(),select=$('opencode-model'),button=$('refresh-opencode-models'),note=$('opencode-model-note');
  const selected=select.value||openCodeDraft;
  const placeholder=node('option','',selected||'加载模型中');placeholder.value=selected;
  select.replaceChildren(placeholder);
  select.disabled=true;button.disabled=true;note.textContent='正在读取模型目录…';
  updateOpenCodeThinking();
  try{
    const directory=await (force?api('opencode/models/refresh',{keySlot:slot}):api('opencode/models?keySlot='+encodeURIComponent(slot)));
    if(id!==directoryRequest)return;
    const exchange=Number($('usd-to-cny').value)||7.2;
    const price=value=>'¥'+Number(value.toFixed(4));
    const directoryModels=directory?.models??[];
    const models=directoryModels.map(model=>{
      const input=model.inputUsdPerMillion??1,output=model.outputUsdPerMillion??4;
      const multiplier=model.maxPriceMultiplier??1;
      const supported=model.disableThinkingSupport==='supported';
      const reason=model.disableThinkingReason??unknownThinking;
      const label=model.name+' · '+(model.supportsTools?'工具 ✓':'无工具')+' · '+(model.supportsVision?'识图 ✓':'无识图')+
        (supported?' · 非思考 ✓':'')+' · '+(model.pricingSource==='fallback'||multiplier>1?'约 ':'')+
        price(input*exchange*multiplier)+' / '+price(output*exchange*multiplier)+'（百万输入 / 输出）'+(supported?'':'（'+reason+'）');
      const option=node('option','',label);
      option.value=model.id;
      option.dataset.disableThinkingSupport=model.disableThinkingSupport??'unknown';
      if(!supported)option.dataset.disableThinkingReason=reason;
      return option;
    });
    const matching=directoryModels.find(model=>model.id.toLowerCase()===selected.toLowerCase());
    if(matching){
      select.replaceChildren(...models);select.value=matching.id;
    }else if(selected){
      placeholder.disabled=true;
      const reason=selected.toLowerCase()==='glm-5.2'?'已下架':'当前目录未列出';
      placeholder.dataset.disableThinkingReason=reason;
      placeholder.textContent=selected+'（'+reason+'）';
      select.replaceChildren(placeholder,...models);select.value=selected;
    }else{
      select.replaceChildren(...models);
    }
    openCodeDraft=select.value;
    select.disabled=!models.length;
    note.textContent=directory?.error?explain(directory.error)+' · 显示缓存':directory?.stale?'显示缓存目录':models.length+' 个 Chat Completions 模型';
  }catch(error){
    if(id===directoryRequest)note.textContent=explain(error.message);
  }finally{if(id===directoryRequest){button.disabled=false;updateOpenCodeThinking();}}
}
function connectionFields(profile){
  $('api-provider').value=profile.provider;
  $('api-key').value='';
  $('api-key-slot').value=profile.keySlot??profile.provider;
  $('max-output').value=profile.maxOutputTokens;
  const go=profile.provider==='opencode_go';
  $('deepseek-model-field').hidden=go;
  $('model').disabled=go;
  $('opencode-model-field').hidden=!go;
  const choice=$('opencode-model');
  choice.replaceChildren();
  keySlotStatus();
  if(go){
    openCodeDraft=profile.model;
    openCodeDisableThinking=profile.disableThinking!==false;
    void loadOpenCodeModels();
  }else{
    directoryRequest++;
    $('model').value=profile.model;
  }
}
function refreshConnectionForm(){
  const s=state.settings,select=$('connection-preset'),presets=s.connectionPresets??[];
  const custom=node('option','','自定义连接');custom.value='';
  select.replaceChildren(custom,...presets.map(preset=>{
    const option=node('option','',preset.name+' · '+connectionName(preset.provider));option.value=preset.id;return option;
  }));
  select.value=s.activePresetId??'';
  $('preset-name').value=presets.find(preset=>preset.id===select.value)?.name??'';
  $('preset-save').disabled=!select.value;
  $('preset-delete').disabled=!select.value;
  $('usd-to-cny').value=s.usdToCny??7.2;
  connectionFields({...s,provider:s.provider??'deepseek'});
}
function connectionDraft(){
  const provider=$('api-provider').value;
  const model=provider==='opencode_go'?$('opencode-model').value:$('model').value.trim();
  if(!model)throw Error('INVALID_CONNECTION_MODEL');
  return {provider,model,maxOutputTokens:Number($('max-output').value),keySlot:draftKeySlot(),apiKey:$('api-key').value.trim(),
    ...(provider==='opencode_go'?{disableThinking:openCodeDisableThinking}:{})};
}
async function editConnection(button,action){
  button.disabled=true;
  $('settings-error').textContent='';
  try{await action();}
  catch(error){$('settings-error').textContent=explain(error.message);}
  finally{button.disabled=['preset-delete','preset-save'].includes(button.id)?!$('connection-preset').value:false;}
}
$('api-provider').onchange=()=>{
  const provider=$('api-provider').value;
  connectionFields(state.providers?.[provider]??{provider,model:provider==='deepseek'?'deepseek-v4-flash':'glm-5.3-flash',maxOutputTokens:1024});
};
$('api-key-slot').onchange=()=>{
  $('api-key').value='';
  keySlotStatus();
  void loadOpenCodeModels();
};
$('opencode-model').onchange=()=>{openCodeDraft=$('opencode-model').value;updateOpenCodeThinking();};
const openCodeThinkingToggle=$('opencode-disable-thinking');
if(openCodeThinkingToggle)openCodeThinkingToggle.onchange=()=>{openCodeDisableThinking=openCodeThinkingToggle.checked;};
$('usd-to-cny').onchange=()=>void loadOpenCodeModels();
$('refresh-opencode-models').onclick=()=>void loadOpenCodeModels(true);
$('save-api-key').onclick=()=>editConnection($('save-api-key'),async()=>{
  renderStatus(await api('settings',{apiKey:$('api-key').value.trim(),apiKeyProvider:$('api-provider').value,apiKeySlot:draftKeySlot()}));
  $('api-key').value='';
  keySlotStatus();
  void loadOpenCodeModels();
  toast('密钥设置已保存。');
});
$('connection-preset').onchange=async event=>{
  const select=event.currentTarget;
  select.disabled=true;
  try{
    renderStatus(await api('settings',{activePresetId:select.value||null}));
    refreshConnectionForm();
  }catch(error){$('settings-error').textContent=explain(error.message);select.value=state.settings.activePresetId??'';}
  finally{select.disabled=false;}
};
for(const [id,overwrite] of [['preset-create',false],['preset-save',true]]){
  $(id).onclick=()=>editConnection($(id),async()=>{
    const name=$('preset-name').value.trim();
    if(!name){$('preset-name').focus();throw Error('CONNECTION_PRESET_NAME_REQUIRED');}
    renderStatus(await api('connection-presets',{...connectionDraft(),name,...(overwrite?{id:$('connection-preset').value}:{})}));
    refreshConnectionForm();
    toast('预设已保存并启用。');
  });
}
$('preset-delete').onclick=()=>editConnection($('preset-delete'),async()=>{
  renderStatus(await api('connection-presets/delete',{id:$('connection-preset').value}));
  refreshConnectionForm();
  toast('预设已删除。');
});

function renderStatus(s){renderDeepSeekBalance(s.deepseekBalance);renderAgyQuota(s.agyQuota);renderOpenCodeQuota(s.opencodeQuota);renderCodexQuota(s.codexQuota);renderCompanion(s.companion);$('reset-images').disabled=busy||s.active>0;
  state=s;
  const badge=$('neon-badge');
  if(badge)badge.hidden=!s.neonBusy;
  window.dispatchEvent(new CustomEvent('fish-corpus-status',{detail:s.corpus}));
  window.dispatchEvent(new CustomEvent('fish-neon-status',{detail:!!s.neonBusy}));
  if(s.tieba)window.dispatchEvent(new CustomEvent('fish-tieba-status',{detail:{status:s.tieba,attempt:s.tiebaAttempt}}));$('image-quota').textContent=((s.budgets.usage.find(x=>x.metric==='image'&&x.scope==='*')?.value)||0)+' / '+s.imageLimits.daily;$('model-name').textContent=s.settings.model;$('connection').textContent=s.mock?'离线演示':s.credentialPresent?'API 已配置':'待配置';
  $('demo-banner').hidden=!s.mock;$('setup-banner').hidden=s.mock||s.credentialPresent;
  const cost=s.budgets.cost,count=cost.used,limit=cost.daily,money=n=>'¥'+Number(n||0).toFixed(4);
  $('budget-text').textContent=limit?Math.round(count/limit*100)+'%':'已停用';
  $('budget-detail').textContent=money(count)+' / ¥'+limit.toFixed(2)+' · QQ/网页共用\n已结算 '+money(cost.confirmed)+(cost.estimated?' · 估算 '+money(cost.estimated):'')+(cost.pending?' · 预留 '+money(cost.pending):'')+(cost.uncertain?' · 未确认 '+money(cost.uncertain):'')+(cost.reset?' · 已重置额度 '+money(cost.reset):'');
  $('budget-bar').style.width=(limit?Math.min(100,count/limit*100):0)+'%';
}
async function refreshSessions(){const list=await api('sessions');$('sessions').replaceChildren();$('session-count').textContent=String(list.length);for(const s of list){const b=node('button','session-button'+(s.id===currentId?' active':''));b.append(node('span','bubble','◯'),node('span','',s.title));b.onclick=()=>selectSession(s.id).catch(e=>toast(explain(e.message)));$('sessions').append(b);}return list;}
function formatted(text){const box=node('div','assistant-answer');const pieces=String(text).split(/```[^\n]*\n([\s\S]*?)```/g);for(let i=0;i<pieces.length;i++){if(i%2){const pre=node('pre');pre.append(node('code','',pieces[i]));box.append(pre);}else box.append(document.createTextNode(pieces[i]));}return box;}
function toolEvent(event){if(event.name==='codex_record'){
  const box=node('details','tool-event codex-record');box.open=event.state==='failed';box.append(node('summary','','Codex 调用记录'));
  try{const r=JSON.parse(event.result),count=(r.images||[]).filter(i=>i.status==='completed').length;
    box.append(node('p','',new Date(r.startedAt).toLocaleString('zh-CN',{timeZone:'Asia/Hong_Kong'})+' · '+((r.events||[]).some(e=>e.method==='turn-requested')?'已提交 Codex 回合':'尚未提交模型回合')+' · 图片完成事件 '+count+' 个'),node('small','','记录 ID：'+r.id));
    const text=r.finalText||(r.messages||[]).map(m=>m.text).filter(Boolean).join('\n\n');
    box.append(node('strong','','Codex 返回文字'),node('pre','codex-reply',text||'未收到文字回复。请查看下方事件和错误记录。'));
    if(r.delivery?.error||r.error)box.append(node('p','',r.delivery?.error||r.error));
    const details=node('details');details.append(node('summary','','请求与事件明细'),node('pre','',event.result));box.append(details);
    const download=node('button','','下载 JSON 记录');download.type='button';download.onclick=()=>{const url=URL.createObjectURL(new Blob([event.result],{type:'application/json'})),a=node('a');a.href=url;a.download='codex-'+r.id+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);};box.append(download);
  }catch{box.append(node('pre','',event.result));}return box;
}if(event.name==='image_plan'){const card=node('details','image-plan');card.open=true;card.append(node('summary','',event.mock?'离线演示 · 画面方案':'画面方案 · 小鱼来设计'));const list=node('dl');for(const [key,label] of Object.entries({subject:'主体',scene:'场景',style:'画风',composition:'构图',lighting:'光线',palette:'配色',details:'细节'})){list.append(node('dt','',label),node('dd','',event.plan[key]));}card.append(list);if(event.character)card.append(node('small','',event.mock?'演示关联鲸酱设定图；未发送给 Codex。':'本次会附上鲸酱设定图，保持角色外观。'));return card;}const d=node('details','tool-event'+(event.state==='failed'?' failed':''));const labels={list_files:'查看会话文件',read_file:'读取文件',write_file:'保存文件',search_web:'搜索公开网页',queue_codex:'提交 Codex 待审任务'};d.append(node('summary','',(event.state==='failed'?'○ ':'✓ ')+(labels[event.name]||event.name)));d.append(node('pre','',event.result));return d;}
function imageElement(image,sid){const figure=node('figure','generated-image'+(image.mock?' mock-image':'')),preview=node('div','image-preview'),caption=node('figcaption'),button=node('button','','下载 PNG');button.type='button';button.disabled=true;caption.append(node('span','',image.mock?'离线演示 · 1×1 PNG 测试占位':'Codex 生成 · 已校验 PNG'),button);figure.append(preview,caption);
  if(image.mock)preview.append(node('span','','▧'),node('strong','','出图流程演示'),node('small','','此处是测试占位，未调用真实模型。'));
  else preview.append(node('p','muted','正在读取图片…'));
  void (async()=>{try{const r=await fetch('/api/image?sessionId='+encodeURIComponent(sid)+'&id='+encodeURIComponent(image.id),{headers:{authorization:'Bearer '+token}});if(!r.ok){const e=await r.json();throw Error(e.error);}const url=URL.createObjectURL(await r.blob());imageUrls.add(url);if(!image.mock){const img=node('img');img.alt='小鱼设计、Codex 生成的图片';img.src=url;img.onload=scrollEnd;preview.replaceChildren(img);}button.disabled=false;button.onclick=()=>{const a=node('a');a.href=url;a.download='deepseekfish-'+image.id+'.png';a.click();};}catch(e){preview.replaceChildren(node('p','error-message',explain(e.message)));}})();return figure;}
function turnElement(turn){const row=node('article','turn');row.append(node('div','user-message',turn.user));const assistant=node('div','assistant-row'),img=node('img','assistant-avatar');img.src='/fish.svg';img.alt='小鱼';const content=node('div','assistant-content');content.append(node('div','assistant-label','小鱼 · '+(state?.mock?'离线演示':connectionName(turn.trace?.find(event=>event.kind==='model')?.provider??'deepseek'))));const trace=node('div','trace');for(const event of turn.trace||[])if(event.name&&event.name!=='model_usage')trace.append(toolEvent(event));content.append(trace);const answer=node('div','answer-slot');
  if(turn.state==='running')answer.append(node('div','thinking','小鱼正在想一想…'));else if(turn.state==='failed')answer.append(node('div','error-message',explain(turn.answer)));else answer.append(formatted(turn.answer));content.append(answer);const gallery=node('div','image-results');for(const image of turn.images||[])gallery.append(imageElement(image,currentId));content.append(gallery);assistant.append(img,content);row.append(assistant);return row;}
async function downloadFile(file){try{const r=await fetch('/api/file?id='+encodeURIComponent(currentId)+'&path='+encodeURIComponent(file.name),{headers:{authorization:'Bearer '+token}});if(!r.ok){const e=await r.json();throw Error(e.error);}const url=URL.createObjectURL(await r.blob()),a=node('a');a.href=url;a.download=file.name.split('/').at(-1);a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}catch(e){toast(explain(e.message));}}
function renderFiles(files){$('file-count').textContent=String(files.length);$('files').replaceChildren();if(!files.length){const empty=node('div','empty-files');empty.append(node('span','','▱'),node('p','','文件会出现在这里'),node('small','','试试让助手创建 notes.md'));$('files').append(empty);}for(const f of files){const row=node('div','file-row'),info=node('div'),b=node('button','','↓');b.type='button';b.setAttribute('aria-label','下载 '+f.name);b.onclick=()=>downloadFile(f);info.append(node('strong','',f.name),node('small','',f.bytes.toLocaleString()+' bytes'));row.append(node('span','','▱'),info,b);$('files').append(row);}}
async function selectSession(id){
  if(busy){if(id!==currentId)toast('请先等待或停止当前请求。');return false;}
  const request=++sessionRequest,d=await api('session?id='+encodeURIComponent(id));
  if(request!==sessionRequest||busy)return false;
  for(const url of imageUrls)URL.revokeObjectURL(url);imageUrls.clear();currentId=id;
  $('companion-home').hidden=true;$('conversation').hidden=false;$('composer-area').hidden=false;
  $('welcome').hidden=d.turns.length>0;$('messages').replaceChildren(...d.turns.map(turnElement));renderFiles(d.files);
  closeDrawers(false);if(d.turns.length)scrollEnd();else $('conversation').scrollTop=0;
  await refreshSessions();if(state)renderStatus(state);return request===sessionRequest;
}
function scrollEnd(){const box=$('conversation');box.scrollTop=box.scrollHeight;}
async function initialize(){renderStatus(await api('status'));await refreshSessions();}
function settingsTab(active){
  for(const [tab,pane] of [['connection-tab','connection-settings'],['affect-tab','affect-settings']]){
    const selected=tab===active,button=$(tab);button.setAttribute('aria-selected',String(selected));
    button.tabIndex=selected?0:-1;$(pane).hidden=!selected;
  }
}
let affectFormSettings={};
function fillAffectForm(settings){
  affectFormSettings={...settings};
  for(const input of $('affect-form').querySelectorAll('[name]')){
    const value=settings?.[input.name];
    if(input.type==='checkbox')input.checked=value===true;
    else if(value!==undefined)input.value=value;
  }
}
function settings(){if(!state)return;closeDrawers(false);refreshConnectionForm();$('daily-cny').value=state.settings.dailyCny;$('group-daily-cny').value=state.settings.groupDailyCny??0;$('vision-mode').value=state.settings.visionMode??'codex';$('search-enabled').checked=state.settings.search;for(const [id,key] of [['group-chat-search','groupChatSearch'],['curiosity-public-search','curiosityPublicSearch'],['curiosity-auto-summary','curiosityAutoSummary']])$(id).checked=state.settings[key]!==false;$('codex-enabled').checked=state.settings.codexQueue;$('codex-enabled').disabled=state.codexImageOnly===true;$('settings-error').textContent='';$('affect-error').textContent='';fillAffectForm(state.companion?.settings);settingsTab('connection-tab');$('settings-dialog').showModal();}
$('refresh-quota').onclick=async()=>{const button=$('refresh-quota');button.disabled=true;try{renderStatus(await api('codex-quota/refresh',{}));}catch(e){toast(explain(e.message));}finally{button.disabled=false;}};
for(const [id,path,render] of [
  ['refresh-deepseek-balance','deepseek-balance/refresh',renderDeepSeekBalance],
  ['refresh-agy-quota','agy-quota/refresh',renderAgyQuota],
]){
  $(id).onclick=async()=>{
    const button=$(id);
    button.disabled=true;
    try{render(await api(path,{}));}catch(error){toast(explain(error.message));}finally{button.disabled=false;}
  };
}
$('reset-images').onclick=()=>{$('reset-images-error').textContent='';$('reset-images-dialog').showModal();};
$('reset-images-form').onsubmit=async e=>{e.preventDefault();e.submitter.disabled=true;try{renderStatus(await api('images/reset',{}));$('reset-images-dialog').close();toast('本地生图计数已重置；Codex 账号额度未改变。');}catch(err){$('reset-images-error').textContent=explain(err.message);}finally{e.submitter.disabled=false;}};
$('reset-tokens').onclick=async()=>{
  const button=$('reset-tokens');if(button.disabled)return;button.disabled=true;button.textContent='正在重置…';
  try{const result=await api('costs/reset',{});renderStatus(result);const r=result.costReset;
    toast('今日费用额度已重置，消费记录保留'+(r.retainedCny?'；预留及未确认 ¥'+r.retainedCny.toFixed(6)+' 仍占用额度。':'，QQ 和网页已同步。'));
  }catch(err){toast(explain(err.message));}finally{button.disabled=false;button.textContent='Reset 今日额度';}
};
$('settings-button').onclick=settings;$('setup-button').onclick=settings;
$('qq-button').onclick=async()=>{closeDrawers(false);$('qq-error').textContent='';$('qq-dialog').showModal();await refreshQQ(true);};
async function refreshQQ(fill=false){
  $('qq-login-link').href='http://'+(location.hostname==='127.0.0.1'||location.hostname==='localhost'?'127.0.0.1:6099/webui':location.hostname+':17864/');
  try{const qq=await api('qq');$('qq-status').textContent=qq.connected?'大肥鱼 QQ：'+qq.self+' · 已登录'+(qq.enabled?' · 对话已启用':' · 等待启用对话'):'QQ 尚未登录，请打开 QQ 登录页，支持密码登录。';
    if(fill){$('qq-admins').value=qq.admins.join(',');$('qq-groups').value=qq.configuredGroups.join(',');$('qq-keywords').value=(qq.keywords??['肥鱼','Deepseek']).join('\n');$('qq-enabled').checked=qq.enabled||!qq.admins.length;}
  }catch(e){$('qq-status').textContent='读取 QQ 状态失败：'+explain(e.message);}
}
$('qq-refresh').onclick=()=>refreshQQ();
$('qq-form').onsubmit=async e=>{e.preventDefault();const button=e.submitter;button.disabled=true;$('qq-error').textContent='';
  const ids=value=>value.split(/[,，\s]+/).map(x=>x.trim()).filter(Boolean);
  const keywords=$('qq-keywords').value.split(/[,，\r\n]+/).map(x=>x.trim()).filter(Boolean);
  try{await api('qq',{enabled:$('qq-enabled').checked,admins:ids($('qq-admins').value),groups:ids($('qq-groups').value),keywords});await refreshQQ(true);toast($('qq-enabled').checked?'已保存。群聊在被 @ 或命中关键词时回复，私聊直接对话。':'QQ 对话已暂停，关键词已保存。');}
  catch(err){$('qq-error').textContent=({QQ_ADMIN_REQUIRED:'请填写你的日常 QQ 号。',INVALID_QQ_IDS:'QQ 号和群号只能填写数字，多个用逗号分隔。',INVALID_GROUP_KEYWORDS:'最多 50 个关键词，每个不超过 64 个字。',ONEBOT_TOKEN_MISSING:'服务器尚未准备 QQ 登录端。'})[err.message]||explain(err.message);}
  finally{button.disabled=false;}
};
for(const b of document.querySelectorAll('[data-close]'))b.onclick=()=>$(b.dataset.close).close();
$('settings-form').onsubmit=async e=>{e.preventDefault();const button=e.submitter;button.disabled=true;try{renderStatus(await api('settings',{...connectionDraft(),usdToCny:Number($('usd-to-cny').value),dailyCny:Number($('daily-cny').value),groupDailyCny:Number($('group-daily-cny').value),visionMode:$('vision-mode').value,search:$('search-enabled').checked,groupChatSearch:$('group-chat-search').checked,curiosityPublicSearch:$('curiosity-public-search').checked,curiosityAutoSummary:$('curiosity-auto-summary').checked,codexQueue:$('codex-enabled').checked}));$('api-key').value='';$('settings-dialog').close();toast('连接设置已保存，尚未发起模型请求。');}catch(err){$('settings-error').textContent=explain(err.message);}finally{button.disabled=false;}};
$('connection-tab').onclick=()=>settingsTab('connection-tab');
$('affect-tab').onclick=()=>settingsTab('affect-tab');
$('settings-tabs').onkeydown=e=>{
  if(!['ArrowLeft','ArrowRight','Home','End'].includes(e.key)||e.target?.getAttribute('role')!=='tab')return;
  e.preventDefault();
  const tab=e.key==='Home'?'connection-tab':e.key==='End'?'affect-tab':e.target.id==='connection-tab'?'affect-tab':'connection-tab';
  settingsTab(tab);$(tab).focus();
};
$('affect-form').onsubmit=async e=>{
  e.preventDefault();const form=e.currentTarget,button=e.submitter??form.querySelector('[type="submit"]'),error=$('affect-error');
  if(button.disabled)return;
  error.textContent='';
  const changes={};
  for(const input of form.querySelectorAll('[name]')){
    const value=input.type==='checkbox'?input.checked:input.type==='number'?input.valueAsNumber:input.value;
    if(input.type==='number'&&!Number.isFinite(value)){
      error.textContent='请填写数值'+(input.labels?.[0]?.firstChild?.textContent?'（'+input.labels[0].firstChild.textContent.trim()+'）':'')+'。';
      input.focus();return;
    }
    if(value!==affectFormSettings[input.name])changes[input.name]=value;
  }
  if(!Object.keys(changes).length){toast('设置没有改动');return;}
  button.disabled=true;
  try{
    const companion=await api('settings',{companion:changes});
    state.companion=companion;renderCompanion(companion);fillAffectForm(companion.settings);
    toast('心情与耐力设置已保存');
  }catch(err){error.textContent=err.message==='AFFECT_SETTINGS_INVALID'?(err.detail||'请检查参数是否在有效范围内。'):explain(err.message);}
  finally{button.disabled=false;}
};
$('auth-form').onsubmit=async e=>{e.preventDefault();token=$('auth-token').value.trim();try{await initialize();sessionStorage.setItem('fish-token',token);$('auth-token').value='';$('auth-dialog').close();}catch(err){$('auth-error').textContent=explain(err.message);}};
$('new-chat').onclick=async()=>{if(busy){toast('请先等待或停止当前请求。');return;}const button=$('new-chat');if(button.disabled)return;button.disabled=true;try{if(await selectSession((await api('sessions',{})).id))$('prompt').focus();}catch(e){toast(explain(e.message));}finally{button.disabled=false;}};
$('mode-chat').onclick=()=>{if(!busy)setMode('chat');};$('mode-agent').onclick=()=>{if(!busy)setMode('agent');};$('mode-image').onclick=()=>{if(!busy)setMode('image');};
for(const b of document.querySelectorAll('[data-prompt]'))b.onclick=()=>{if(busy)return;$('prompt').value=b.dataset.prompt;if(b.dataset.image)setMode('image');else if(b.dataset.agent)setMode('agent');$('prompt').focus();};
const narrow=matchMedia('(max-width:700px)'),overlayPanel=matchMedia('(max-width:1150px)'),touchInput=matchMedia('(pointer:coarse)');
let drawerReturnFocus;
function activeDrawer(){return narrow.matches&&$('sidebar').classList.contains('open')?$('sidebar'):overlayPanel.matches&&!$('workspace-panel').classList.contains('closed')?$('workspace-panel'):null;}
function syncDrawers(){
  const drawer=activeDrawer();$('drawer-backdrop').hidden=!drawer;document.querySelector('.main').inert=!!drawer;
  $('sidebar').inert=narrow.matches&&!$('sidebar').classList.contains('open');
  $('workspace-panel').inert=$('workspace-panel').classList.contains('closed');
  $('menu-button').setAttribute('aria-expanded',String($('sidebar').classList.contains('open')));
  $('panel-button').setAttribute('aria-expanded',String(!$('workspace-panel').classList.contains('closed')));
}
function closeDrawers(restore=true){$('sidebar').classList.remove('open');if(overlayPanel.matches)$('workspace-panel').classList.add('closed');syncDrawers();if(restore&&drawerReturnFocus?.isConnected)drawerReturnFocus.focus({preventScroll:true});}
function openDrawer(kind){
  const alreadyOpen=kind==='sidebar'?$('sidebar').classList.contains('open'):!$('workspace-panel').classList.contains('closed');
  if(alreadyOpen){if(kind==='panel')$('workspace-panel').classList.add('closed');closeDrawers();return;}
  drawerReturnFocus=document.activeElement;closeDrawers(false);
  if(kind==='sidebar')$('sidebar').classList.add('open');else $('workspace-panel').classList.remove('closed');
  syncDrawers();if(activeDrawer())$(kind==='sidebar'?'close-sidebar':'close-panel').focus({preventScroll:true});
}
$('panel-button').onclick=()=>openDrawer('panel');$('close-panel').onclick=()=>{$('workspace-panel').classList.add('closed');closeDrawers();};
$('menu-button').onclick=()=>openDrawer('sidebar');$('close-sidebar').onclick=()=>closeDrawers();$('drawer-backdrop').onclick=()=>closeDrawers();
function responsiveLayout(){closeDrawers(false);$('workspace-panel').classList.toggle('closed',overlayPanel.matches);syncDrawers();}
narrow.addEventListener('change',responsiveLayout);overlayPanel.addEventListener('change',responsiveLayout);responsiveLayout();
function visibleViewport(){const v=window.visualViewport;document.documentElement.style.setProperty('--app-height',(v?.height??innerHeight)+'px');document.documentElement.style.setProperty('--app-top',(v?.offsetTop??0)+'px');}
window.visualViewport?.addEventListener('resize',visibleViewport);window.visualViewport?.addEventListener('scroll',visibleViewport);window.addEventListener('resize',visibleViewport);visibleViewport();
$('input-hint').textContent=touchInput.matches?'点击发送':'Enter 发送';
document.addEventListener('keydown',e=>{
  const drawer=activeDrawer();if(!drawer||document.querySelector('dialog[open]'))return;
  if(e.key==='Escape'){e.preventDefault();closeDrawers();return;}
  if(e.key==='Tab'){const focusable=[...drawer.querySelectorAll('button:not(:disabled),a[href],input:not(:disabled),textarea:not(:disabled)')].filter(el=>el.getClientRects().length);const first=focusable[0],last=focusable.at(-1);if(e.shiftKey&&document.activeElement===first){e.preventDefault();last?.focus();}else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first?.focus();}}
});
$('prompt').addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing&&(!touchInput.matches||e.ctrlKey||e.metaKey)){e.preventDefault();$('chat-form').requestSubmit();}});
document.addEventListener('keydown',e=>{if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='n'){e.preventDefault();$('new-chat').click();}});
$('cancel').onclick=()=>{abortController?.abort();};
$('chat-form').onsubmit=async e=>{
  e.preventDefault();const text=$('prompt').value.trim(),requestMode=mode;if(busy||!text||!currentId)return;
  if(!state.mock&&!state.credentialPresent){settings();return;}
  busy=true;const id=currentId;abortController=new AbortController();$('send').hidden=true;$('cancel').hidden=false;$('prompt').disabled=true;$('mode-chat').disabled=true;$('mode-agent').disabled=true;$('mode-image').disabled=true;
  $('welcome').hidden=true;const row=turnElement({user:text,answer:'',trace:[],state:'running'});$('messages').append(row);const answer=row.querySelector('.answer-slot'),trace=row.querySelector('.trace');scrollEnd();
  try{
    const res=await fetch('/api/chat',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({sessionId:id,text,mode:requestMode}),signal:abortController.signal});
    if(!res.ok){const data=await res.json();throw Error(data.error||'REQUEST_FAILED');}
    $('prompt').value='';const reader=res.body.getReader(),decoder=new TextDecoder();let buffer='',finished=false;
    const handle=event=>{if(event.type==='done'||event.type==='error')finished=true;if(event.type==='thinking')answer.replaceChildren(node('div','thinking',event.stage==='planning'?'小鱼正在设计画面…':event.stage==='generating'?(state.mock?'正在演示出图流程…':'方案已交给 Codex，正在生成图片…'):event.round===1?'小鱼正在想一想…':'正在整理操作结果…'));if(event.type==='tool')trace.append(toolEvent(event.event));if(event.type==='image')row.querySelector('.image-results').append(imageElement(event.image,id));if(event.type==='answer')answer.replaceChildren(formatted(event.text));if(event.type==='error'){answer.replaceChildren(node('div','error-message',explain(event.error)));}scrollEnd();};
    for(;;){const {done,value}=await reader.read();if(done)break;buffer+=decoder.decode(value,{stream:true});let index;while((index=buffer.indexOf('\n'))!==-1){const line=buffer.slice(0,index);buffer=buffer.slice(index+1);if(line.trim())handle(JSON.parse(line));}}
    if(!finished)throw Error('STREAM_INTERRUPTED');
  }catch(err){answer.replaceChildren(node('div','error-message',err.name==='AbortError'?explain('CHAT_CANCELLED'):explain(err.message)));}
  finally{busy=false;$('send').hidden=false;$('cancel').hidden=true;$('prompt').disabled=false;$('mode-chat').disabled=false;$('mode-agent').disabled=false;$('mode-image').disabled=false;$('prompt').focus();try{await refreshSessions();renderStatus(await api('status'));renderFiles((await api('session?id='+encodeURIComponent(id))).files);}catch{}}
};
async function start(){
  const fragment=new URLSearchParams(location.hash.slice(1)),code=fragment.get('bootstrap');history.replaceState(null,'',location.pathname+location.search);
  try{
    const access=await fetch('/api/access');
    if(access.ok&&(await access.json()).tailnetOwner===true){tailnetOwner=true;token='';sessionStorage.removeItem('fish-token');await initialize();return;}
    if(access.status===403){toast('请使用你自己的 Tailscale 设备连接工作台。');return;}
  }catch(e){toast('连接暂时不可用，请刷新重试。');return;}
  if(code){try{const r=await fetch('/api/bootstrap',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({code})});const data=await r.json();if(!r.ok)throw Error(data.error);token=data.token;sessionStorage.setItem('fish-token',token);}catch(e){toast(explain(e.message));}}
  if(!token){$('auth-dialog').showModal();return;}try{await initialize();}catch(e){if(!$('auth-dialog').open)$('auth-dialog').showModal();toast(explain(e.message));}
}
void start();setInterval(async()=>{if((token||tailnetOwner)&&!$('auth-dialog').open){try{renderStatus(await api('status'));}catch{}}},6000);

let personaRevision='',promptView,codexDefaults;
const personaTabs=[['edit','persona-editor'],['view','persona-viewer'],['codex','persona-codex'],['knowledge','persona-knowledge'],['experience','persona-experience']];
function personaTab(tab){
  for(const [name,panel] of personaTabs){
    $(panel).hidden=name!==tab;
    $('persona-'+name+'-tab').setAttribute('aria-pressed',String(name===tab));
  }
  $('persona-save').hidden=tab==='view'||tab==='knowledge'||tab==='experience';
  $('persona-save').textContent=tab==='codex'?'保存 Codex 提示词':'保存人格';
}
function addPersonaBlock(block={title:'补充',text:''}){
  const container=$('persona-blocks'),generated=block.kind==='kaomoji';
  if(!generated&&[...container.children].filter(box=>!box.dataset.kind).length>=20){toast('最多20块可编辑内容');return;}
  const box=node('section','persona-block'),heading=node('div','persona-block-heading'),title=node('input');title.value=block.title;title.maxLength=60;title.required=true;title.setAttribute('aria-label','区块名称');
  if(generated){box.dataset.kind=block.kind;title.readOnly=true;}
  heading.append(title);
  const actions=[['上移',()=>{if(box.previousElementSibling)container.insertBefore(box,box.previousElementSibling);}],['下移',()=>{if(box.nextElementSibling)container.insertBefore(box.nextElementSibling,box);}]];
  if(!generated)actions.push(['删除',()=>box.remove()]);
  for(const [label,action] of actions){
    const button=node('button','quiet-button',label);button.type='button';button.onclick=action;heading.append(button);
  }
  box.append(heading);
  if(generated){box.append(node('small','','每轮从 14 类情绪中各随机抽取 2 个不同的颜文字。'));}
  else{const text=node('textarea');text.value=block.text;text.rows=4;text.maxLength=8000;text.setAttribute('aria-label','区块内容');box.append(text);}
  container.append(box);
}
function renderPromptView(){
  if(!promptView)return;
  const channel=$('prompt-channel').value,codex=channel==='codexVision';
  $('prompt-system-label').textContent=codex?'已保存的 Codex 识图指令':'已保存的静态开头与末尾人格';
  $('prompt-system').value=(codex?promptView.codexVision:promptView.systems?.[channel])??'';
  $('prompt-history').hidden=codex;
  $('prompt-refresh').hidden=codex;
  const knowledge=promptView.knowledge;
  const usage=knowledge?`知识库 ${knowledge.tokens} / ${knowledge.limit} tokens。整理提醒阈值 ${knowledge.remindThreshold||'已关闭'}。`:'';
  $('prompt-info').textContent=codex?'预览包含程序附加的 JSON 格式。实际调用也会附带只读安全指令。':
    usage+'末尾颜文字为本次预览抽样，动态上下文及实际抽样见下方请求记录。';
  const latest=promptView.latest?.[channel];
  $('prompt-record-info').textContent=latest?'实际调用时间：'+quotaTime(latest.at/1000)+'。下方保留该次发送的文本、工具与参数。':'更新后这个入口尚无请求记录。下一次调用会自动记录，不为查看提示词额外调用模型。';
  $('prompt-record').value=latest?JSON.stringify(latest.request,null,2):'';
}
async function refreshPromptView(){promptView=await api('prompts');renderPromptView();}
async function loadPersona(){
  personaRevision='';promptView=undefined;codexDefaults=undefined;$('persona-error').textContent='';$('persona-saved').textContent='';$('persona-loading').hidden=false;$('persona-retry').hidden=true;
  $('persona-save').disabled=true;
  for(const [name,panel] of personaTabs){$('persona-'+name+'-tab').disabled=true;$(panel).hidden=true;}
  try{
    const [config,prompts]=await Promise.all([api('persona'),api('prompts')]);
    personaRevision=config.revision;promptView=prompts;$('persona-blocks').replaceChildren();config.blocks.forEach(addPersonaBlock);$('persona-appearance').value=config.appearance;
    $('persona-voice-examples').value=config.voiceExamples??'';
    codexDefaults=config.codexDefaults;
    fillCodexPrompts(config);
    renderPromptView();personaTab('edit');$('persona-save').disabled=false;
    for(const [name] of personaTabs)$('persona-'+name+'-tab').disabled=false;
  }catch(e){$('persona-error').textContent='人格与提示词未加载：'+explain(e.message);$('persona-retry').hidden=false;}
  finally{$('persona-loading').hidden=true;}
}
$('persona-button').onclick=()=>{closeDrawers(false);$('persona-dialog').showModal();$('persona-dialog').scrollTop=0;void loadPersona();};
$('persona-retry').onclick=loadPersona;
function fillCodexPrompts(config){
  $('persona-codex-vision').value=config.codexVisionPrompt??'';
  $('persona-codex-image').value=config.codexImageGuidance??'';
}
$('persona-edit-tab').onclick=()=>personaTab('edit');
$('persona-view-tab').onclick=()=>{personaTab('view');void refreshPromptView().catch(e=>{$('persona-error').textContent=explain(e.message);});};
$('persona-codex-tab').onclick=()=>personaTab('codex');
$('persona-knowledge-tab').onclick=()=>{personaTab('knowledge');void loadKnowledge();};
$('persona-experience-tab').onclick=()=>{personaTab('experience');void window.loadExperiences?.();};
$('persona-codex-reset-vision').onclick=()=>{$('persona-codex-vision').value=codexDefaults?.codexVisionPrompt??'';};
$('persona-codex-reset-image').onclick=()=>{$('persona-codex-image').value=codexDefaults?.codexImageGuidance??'';};
$('persona-add').onclick=()=>addPersonaBlock();$('prompt-channel').onchange=renderPromptView;
$('prompt-refresh').onclick=async()=>{try{await refreshPromptView();}catch(e){$('persona-error').textContent=explain(e.message);}};
async function copyPrompt(id){const text=$(id);try{if(navigator.clipboard?.writeText)await navigator.clipboard.writeText(text.value);else{text.focus();text.select();if(!document.execCommand('copy'))throw Error();}toast('已复制');}catch{text.focus();text.select();toast('已选中文字，可长按复制');}}
$('prompt-copy').onclick=()=>copyPrompt('prompt-system');$('prompt-record-copy').onclick=()=>copyPrompt('prompt-record');
function renderKnowledge(knowledge){
  $('knowledge-usage').textContent=`${knowledge.tokens} / ${knowledge.limit}`;
  $('knowledge-threshold-value').textContent=knowledge.remindThreshold||'已关闭';
  $('knowledge-count').textContent=knowledge.lines.length;
  $('knowledge-version').textContent=knowledge.version;
  const reminder=knowledge.remindThreshold===0?'整理提醒已关闭。':knowledge.needsOrganize?'已超过整理提醒阈值。':'当前用量低于或等于整理提醒阈值。';
  $('knowledge-reminder').textContent=reminder+(knowledge.organize?.running?'后台正在整理知识库。':'');
  $('knowledge-limit').value=knowledge.limit;
  $('knowledge-threshold').value=knowledge.remindThreshold;
  $('knowledge-threshold').max=knowledge.limit;
  $('knowledge-content').value=knowledge.content;
}
let knowledgeLoading=false;
async function loadKnowledge(settings){
  if(knowledgeLoading)return;
  knowledgeLoading=true;
  $('knowledge-settings-save').disabled=true;$('knowledge-refresh').disabled=true;
  $('knowledge-error').textContent='';$('knowledge-feedback').textContent=settings?'保存中…':'加载中…';
  try{
    renderKnowledge(settings?await api('knowledge/settings',settings):await api('knowledge'));
    $('knowledge-feedback').textContent=settings?'知识库设置已保存。':'';
  }catch(error){
    $('knowledge-feedback').textContent='';
    $('knowledge-error').textContent=error.message==='KNOWLEDGE_SETTINGS_INVALID'?'请填写 1000～20000 的整数上限，以及 0 至上限之间的整数阈值。':explain(error.message);
  }finally{
    knowledgeLoading=false;$('knowledge-settings-save').disabled=false;$('knowledge-refresh').disabled=false;
  }
}
$('knowledge-limit').oninput=()=>{$('knowledge-threshold').max=$('knowledge-limit').value||'20000';};
$('knowledge-refresh').onclick=()=>loadKnowledge();
$('knowledge-copy').onclick=()=>copyPrompt('knowledge-content');
$('knowledge-settings-form').onsubmit=e=>{
  e.preventDefault();
  void loadKnowledge({limit:$('knowledge-limit').valueAsNumber,remindThreshold:$('knowledge-threshold').valueAsNumber});
};
$('persona-form').onsubmit=async e=>{
  e.preventDefault();const button=$('persona-save');button.disabled=true;$('persona-error').textContent='';$('persona-saved').textContent='';
  try{
    const blocks=[...$('persona-blocks').children].map(box=>({title:box.querySelector('input').value,text:box.querySelector('textarea')?.value??'',kind:box.dataset.kind}));
    const result=await api('persona',{revision:personaRevision,blocks,appearance:$('persona-appearance').value,voiceExamples:$('persona-voice-examples').value,
      codexVisionPrompt:$('persona-codex-vision').value,codexImageGuidance:$('persona-codex-image').value});
    personaRevision=result.revision;fillCodexPrompts(result);$('persona-saved').textContent='已保存，下次调用生效。';await refreshPromptView();
  }
  catch(err){$('persona-error').textContent=explain(err.message);}finally{button.disabled=false;}
};


(function sortableFeatures(){
  const list=$('sidebar-features');
  const key='fish-sidebar-features';
  const rows=()=>Array.from(list.children);
  const id=row=>row.querySelector('.sidebar-action').id;
  const saved=new Map(rows().map(row=>[id(row),row]));
  try{
    const order=JSON.parse(localStorage.getItem(key)||'[]');
    if(Array.isArray(order)){
      const selected=[...new Set(order)].filter(name=>saved.has(name));
      list.append(...selected.map(name=>saved.get(name)),...rows().filter(row=>!selected.includes(id(row))));
    }
  }catch{}
  const save=()=>{try{localStorage.setItem(key,JSON.stringify(rows().map(id)));}catch{}};
  let drag;
  function move(){
    if(!drag?.moving)return;
    const bounds=list.getBoundingClientRect();
    if(drag.y<bounds.top+25)list.scrollTop-=8;
    if(drag.y>bounds.bottom-25)list.scrollTop+=8;
    const target=rows().find(row=>row!==drag.row&&drag.y<row.getBoundingClientRect().top+row.offsetHeight/2)??null;
    if(drag.row.nextElementSibling!==target)list.insertBefore(drag.row,target);
    drag.frame=requestAnimationFrame(move);
  }
  function end(commit){
    if(!drag)return;
    const {row,pointer,moving,frame,original}=drag;
    drag=undefined;
    cancelAnimationFrame(frame);
    row.classList.remove('is-moving');
    if(list.hasPointerCapture(pointer))list.releasePointerCapture(pointer);
    if(moving&&commit)save();
    if(moving&&!commit)list.append(...original);
  }
  list.addEventListener('pointerdown',event=>{
    const handle=event.target.closest('.sidebar-grip');
    if(!handle||drag||event.button!==0)return;
    list.setPointerCapture(event.pointerId);
    drag={pointer:event.pointerId,row:handle.parentElement,start:event.clientY,y:event.clientY,original:rows()};
  });
  list.addEventListener('pointermove',event=>{
    if(drag?.pointer!==event.pointerId)return;
    drag.y=event.clientY;
    if(drag.moving||Math.abs(drag.start-drag.y)<5)return;
    drag.moving=true;
    drag.row.classList.add('is-moving');
    move();
  });
  list.addEventListener('pointerup',event=>{if(drag?.pointer===event.pointerId)end(true);});
  list.addEventListener('pointercancel',()=>end(false));
  list.addEventListener('lostpointercapture',()=>end(false));
  list.addEventListener('keydown',event=>{
    const handle=event.target.closest('.sidebar-grip');
    if(!handle||!['ArrowUp','ArrowDown'].includes(event.key))return;
    event.preventDefault();
    const row=handle.parentElement,adjacent=event.key==='ArrowUp'?row.previousElementSibling:row.nextElementSibling;
    if(!adjacent)return;
    if(event.key==='ArrowUp')list.insertBefore(row,adjacent);
    else list.insertBefore(adjacent,row);
    handle.focus();
    row.scrollIntoView({block:'nearest'});
    save();
  });
})();
