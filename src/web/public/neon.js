'use strict';
(function(){
  const dialog=$('neon-dialog'),list=$('neon-list'),detail=$('neon-detail');
  const tabs=[...dialog.querySelectorAll('[data-neon-tab]')];
  const labels={triage:'Neon 分诊',codex:'Codex 改码',codex_retry:'Codex 返工',verify:'独立验证',review:'Neon Review',
    code:'正在开发',candidate:'候选编译',deploy:'部署切换',live:'上线核对',done:'已完成',blocked:'遇到问题',cancelled:'已打断'};
  const role={owner:'主人',astra:'Astra',user:'对话输入',assistant:'助手',tool:'工具',bridge:'桥接器回执'};
  const formatter=new Intl.DateTimeFormat('zh-HK',{timeZone:'Asia/Hong_Kong',dateStyle:'short',timeStyle:'medium',hour12:false});
  const date=at=>at?formatter.format(new Date(at)):'';
  const stop=$('neon-stop'),astraReset=$('astra-reset-conversation'),reset=$('neon-reset-conversation'),feedback=$('neon-feedback');
  let snapshot,tab='astra',selected,request,timer,pending,monitorVersion,listVersion,detailVersion,patchTaskId;

  let resetRequest,resetPosting=false;
  const backendForm=$('neon-backend-form'),backendKey=$('neon-backend-key');
  const backendFields={
    provider:$('neon-backend-provider'),fallbackToApi:$('neon-backend-fallback'),
    geminiModel:$('neon-backend-model'),geminiEffort:$('neon-backend-effort'),geminiBaseUrl:$('neon-backend-url'),
  };
  const backendErrors={
    DEV_AGY_BUSY:'Neon 正在运行，请稍后重试。',
    DEV_AGY_BRIDGE_UNAVAILABLE:'暂时无法连接 Neon 桥接器。',
    DEV_AGY_GEMINI_KEY_REQUIRED:'请先填写 Google AI API Key。',
    DEV_AGY_GEMINI_KEY_INVALID:'API Key 格式无效。',
    DEV_AGY_GEMINI_URL_INVALID:'API Base URL 无效，仅允许公网 HTTPS 或本机 HTTP。',
    DEV_AGY_GEMINI_MODEL_INVALID:'模型 ID 格式无效。',
    DEV_AGY_GEMINI_HTTP_400:'API 拒绝请求，请检查 Base URL、模型和密钥。',
    DEV_AGY_GEMINI_HTTP_401:'API 密钥未通过认证。',
    DEV_AGY_GEMINI_HTTP_403:'API 拒绝访问，请核对密钥权限。',
    DEV_AGY_GEMINI_HTTP_404:'找不到该模型或 API 路径。',
    DEV_AGY_GEMINI_HTTP_429:'API 额度不足或请求过快。',
    DEV_AGY_GEMINI_TIMEOUT:'API 连通性测试超时。',
    DEV_AGY_GEMINI_NETWORK:'无法建立 API 连接。',
    DEV_AGY_GEMINI_REDIRECT:'API 返回重定向，请填写最终 Base URL。',
    DEV_AGY_CONFIG_EXPIRED:'后台未及时处理，请重试。',
  };
  let backendDirty=false,backendPosting=false,backendRequest;
  const backendActions={
    save:{path:'neon/config',receipt:'neonConfigReceipt',pending:'正在等待后台应用配置…'},
    test:{path:'neon/config/test',receipt:'neonTestReceipt',pending:'正在等待 API 测试回执…'},
    models:{path:'neon/models',receipt:'neonModelsReceipt',pending:'正在拉取 Google AI 模型…'},
  };

  function backendNotice(message){
    const feedback=$('neon-backend-feedback');
    feedback.textContent=message;
    feedback.hidden=!message;
  }

  function fillBackend(backend){
    for(const [name,field] of Object.entries(backendFields)){
      if(name==='fallbackToApi')field.checked=backend[name];
      else field.value=backend[name];
    }
  }

  function backendFailure(result){
    return [backendErrors[result.error]??result.error,result.errorDetail].filter(Boolean).join(' · ');
  }

  function renderBackend(){
    const bridge=snapshot?.bridge,backend=bridge?.backend;
    if(backendRequest){
      const {id,kind,until}=backendRequest;
      const receipt=snapshot?.[backendActions[kind].receipt];
      if(receipt?.id===id){
        backendRequest=undefined;
        if(receipt.error)backendNotice(backendErrors[receipt.error]??receipt.error);
        else if(kind==='test'){
          const probe=receipt.test;
          backendNotice(probe.ok?'连通成功 · '+probe.model+' · '+probe.latencyMs+' ms':
            '连接失败 · '+backendFailure(probe)+' · '+probe.latencyMs+' ms');
        }else if(kind==='models'){
          const result=receipt.models;
          if(result.ok){
            $('neon-backend-models').replaceChildren(...result.models.map(({id,displayName})=>new Option(displayName,id)));
            backendNotice('已加载 '+result.models.length+' 个模型'+(result.truncated?'（列表已截断）':''));
          }else backendNotice('模型列表获取失败 · '+backendFailure(result));
        }else{
          backendDirty=false;
          backendNotice('配置已生效。');
        }
      }else if(Date.now()>until){
        backendRequest=undefined;
        backendNotice('暂未收到后台回执，请刷新确认。');
      }
    }
    const saved=snapshot?.neonConfigReceipt;
    const current=backend&&saved?.backend&&saved.at>bridge.updatedAt?saved.backend:backend;
    const effective=bridge?.activeProvider??current?.provider;
    $('neon-backend-current').textContent=!current?'通道暂不可读':
      effective==='gemini_api'?'通道：Google AI API · '+current.geminiModel+(current.provider==='agy'?'（本轮回退）':''):'通道：Antigravity';
    const toggle=$('neon-backend-switch');
    toggle.textContent=current?.provider==='gemini_api'?'切到 Antigravity':'切到 Google AI API';
    const pending=backendPosting||!!backendRequest;
    $('neon-backend-fields').disabled=!current||pending;
    $('neon-backend-save').disabled=!!snapshot?.busy;
    $('neon-backend-clear').disabled=!!snapshot?.busy||!current?.apiKeyConfigured;
    toggle.disabled=pending||backendDirty||!!snapshot?.busy||!current||
      (!current.apiKeyConfigured&&current.provider!=='gemini_api');
    if(!current)return;
    if(!backendDirty)fillBackend(current);
    backendKey.placeholder=current.apiKeyConfigured?'已配置 ('+(current.apiKeyHint??'')+')，留空保持不变':'输入 AIza...';
  }

  function backendInput(){
    return {
      provider:backendFields.provider.value,fallbackToApi:backendFields.fallbackToApi.checked,
      geminiModel:backendFields.geminiModel.value.trim(),geminiEffort:backendFields.geminiEffort.value,
      geminiBaseUrl:backendFields.geminiBaseUrl.value.trim(),apiKey:backendKey.value.trim(),
    };
  }

  async function sendBackend(input,kind='save'){
    if(backendPosting||backendRequest)return;
    backendPosting=true;
    renderBackend();
    try{
      const action=backendActions[kind];
      const {requestId}=await api(action.path,input);
      backendRequest={id:requestId,kind,until:Date.now()+30000};
      backendNotice(action.pending);
      if(kind==='save')backendKey.value='';
    }catch(error){
      backendNotice(backendErrors[error.message]??error.message);
    }finally{
      backendPosting=false;
      renderBackend();
      void refresh();
    }
  }

  function notice(message=''){
    feedback.hidden=!message;
    feedback.textContent=message;
  }
  function eventNodes(steps){
    return steps.map(step=>{
      const row=node('li','neon-event'),heading=node('b','',step.title);
      row.dataset.role=step.role;
      row.append(heading,node('small','muted',[date(step.at),role[step.role]??step.role,
        step.exitCode==null?'':'退出码 '+step.exitCode].filter(Boolean).join(' · ')));
      if(step.text)row.append(node('pre','neon-text',step.text));
      return row;
    });
  }
  function renderMonitor(){
    const bridge=snapshot.bridge,current=snapshot.active[0];
    const session=id=>id?'会话 '+id.slice(0,8):bridge?'待首次对话':'状态暂不可读';
    $('astra-conversation').textContent=['astra龙姐',bridge?.astraModel,bridge?.astraEffort,session(bridge?.astraThreadId)].filter(Boolean).join(' · ');
    $('neon-conversation').textContent='Neon小猫 · '+session(bridge?.mainConversation?.conversationId);
    const receipt=snapshot.conversationReset;
    if(resetRequest&&receipt?.id===resetRequest&&(receipt.error||bridge?.updatedAt>=receipt.at)){
      resetRequest=undefined;
      notice(receipt.error?'重置请求未确认 · '+receipt.error:(receipt.target==='astra'?'Astra':'Neon')+' 将在下次联系时新开对话。');
    }
    const astra=(bridge?.activeTarget??current?.target)==='astra';
    reset.disabled=!bridge||resetPosting||!!resetRequest||(snapshot.busy&&!astra);
    astraReset.disabled=!bridge?.astraModel||resetPosting||!!resetRequest||(snapshot.busy&&astra);
    const phase=['candidate','deploy','live'].includes(current?.phase)?current.phase:bridge?.stage??current?.agyStage??current?.phase;
    const start=bridge?.startedAt??current?.createdAt;
    const job=astra&&phase==='codex'&&bridge?.recentEvents?.findLast(step=>step.role==='bridge'&&/^Windows (?:正在执行|已排队|已取消|执行成功|执行失败|状态待核对)/.test(step.title));
    const stage=job&&['Windows 正在执行','Windows 已排队'].includes(job.title)?'Astra · '+job.title:astra&&['code','triage','codex'].includes(phase)?'astra龙姐正在处理':labels[phase]??'正在开发';
    $('neon-stage').textContent=snapshot.busy?stage:'空闲';
    const seconds=start?Math.max(0,Math.floor((Date.now()-start)/1000)):0;
    $('neon-elapsed').textContent=start&&snapshot.busy?'已用 '+Math.floor(seconds/60)+' 分 '+seconds%60+' 秒':'';
    const events=bridge?.recentEvents??[],key=JSON.stringify(events);
    if(key!==monitorVersion){
      const target=$('neon-events');
      const atBottom=target.scrollHeight-target.scrollTop-target.clientHeight<20;
      target.replaceChildren(...eventNodes(events));
      target.hidden=!events.length;
      if(atBottom)target.scrollTop=target.scrollHeight;
      monitorVersion=key;
    }
    if(pending&&!snapshot.active.some(task=>task.id===pending)&&bridge?.activeTaskId!==pending){
      const task=snapshot.tasks.find(item=>item.id===pending);
      pending=undefined;
      notice(task?.phase==='cancelled'?'当前开发任务已打断。':'该任务已结束，请查看执行记录。');
    }
    stop.disabled=!!pending||!snapshot.active.some(task=>task.interruptible);
    stop.textContent=pending?'正在打断…':job&&snapshot.busy?'停止 Astra 和本轮 Windows 作业':'手动打断当前工作';
    $('neon-badge').hidden=!snapshot.busy;
    renderBackend();
  }
  const entryName=entry=>tab==='tasks'?(entry.target==='astra'?'astra龙姐 · ':entry.backend==='agy'?'Neon小猫 · ':'')+(entry.goal||entry.id):entry.id;
  const detailKey=entry=>tab+':'+entry.id+':'+entry.updatedAt+':'+(entry.bytes??'');
  function renderList(){
    const entries=tab==='tasks'?snapshot.tasks:snapshot.records.filter(entry=>{
      if(tab==='astra')return entry.kind==='codex'&&entry.target==='astra';
      return entry.kind===tab&&entry.target!=='astra';
    });
    if(!entries.some(entry=>entry.id===selected))selected=entries[0]?.id;
    const key=JSON.stringify([tab,selected,entries]);
    if(listVersion!==key){
      const buttons=entries.map(entry=>{
        const button=node('button','neon-row'+(entry.id===selected?' selected':''),entryName(entry));
        button.type='button';
        button.setAttribute('aria-pressed',String(selected===entry.id));
        button.append(node('small','muted',[labels[entry.phase],date(entry.updatedAt)].filter(Boolean).join(' · ')));
        button.onclick=()=>{selected=entry.id;renderList();};
        return button;
      });
      list.replaceChildren(...(buttons.length?buttons:[node('p','muted','暂无记录')]));
      listVersion=key;
    }
    const entry=entries.find(row=>row.id===selected);
    if(!entry){
      detailVersion=undefined;
      detail.replaceChildren();
    }else if(detailVersion!==detailKey(entry)){
      detailVersion=detailKey(entry);
      patchTaskId=undefined;
      if(tab==='tasks')renderTask(entry);
      else void loadRecord(entry);
    }else if(entry.kind==='codex')refreshPatch();
  }
  function renderTask(task){
    const fields=[['状态',labels[task.phase]],['任务 ID',task.id],['最近更新',date(task.updatedAt)],
      ['上线版本',task.deployedRevision],['上线时间',date(task.deployedAt)],['最近步骤',task.codexStep],
      ['原因',task.reason],['回执',task.report],['交付说明',task.codexHandoff]];
    const values=node('dl','neon-fields');
    for(const [name,value] of fields)if(value)values.append(node('dt','muted',name),node('dd','',value));
    detail.replaceChildren(node('h3','',task.goal||'开发任务'),values);
  }
  async function loadRecord(entry){
    const version=detailKey(entry);
    detail.replaceChildren(node('p','muted','正在读取实际记录…'));
    try{
      const query=new URLSearchParams({kind:entry.kind,id:entry.id});
      const record=await api('neon/record?'+query);
      if(detailVersion!==version||!dialog.open)return;
      const events=node('ol','neon-history');
      events.append(...eventNodes(record.steps));
      detail.replaceChildren(node('h3','',entry.id),
        node('p','muted',date(record.record.updatedAt)+(record.record.taskId?' · 任务 '+record.record.taskId:'')),
        record.steps.length?events:node('p','muted','没有可显示的事件'));
      if(record.truncated)detail.append(node('p','muted','较长的记录已截断。'));
      if(entry.kind==='codex'){
        patchTaskId=record.record.taskId;
        refreshPatch();
      }
    }catch(error){
      if(detailVersion===version&&dialog.open){
        detail.replaceChildren(node('p','form-error','读取记录失败 · '+error.message));
        detailVersion=undefined;
      }
    }
  }
  function refreshPatch(){
    if(!patchTaskId||detail.querySelector('.neon-patch'))return;
    const patch=snapshot.records.find(item=>item.kind==='patch'&&item.id===patchTaskId);
    if(!patch)return;
    const panel=node('details','neon-patch');
    panel.append(node('summary','','改动补丁'));
    panel.addEventListener('toggle',async()=>{
      if(!panel.open||panel.dataset.loaded)return;
      panel.dataset.loaded='1';
      try{
        const result=await api('neon/record?'+new URLSearchParams({kind:'patch',id:patch.id}));
        panel.append(node('pre','neon-text',result.patch||'补丁为空'));
        if(result.truncated)panel.append(node('p','muted','补丁已截断。'));
      }catch(error){panel.append(node('p','form-error','读取补丁失败 · '+error.message));}
    });
    detail.append(panel);
  }
  async function refresh(){
    if(!dialog.open||request)return;
    clearTimeout(timer);
    const controller=new AbortController();
    request=controller;
    try{
      const next=await api('neon',undefined,controller.signal);
      if(request!==controller)return;
      snapshot=next;
      if(feedback.textContent.startsWith('读取失败'))notice();
      renderMonitor();
      renderList();
    }catch(error){
      if(!controller.signal.aborted)notice('读取失败 · '+error.message);
    }finally{
      if(request===controller){
        request=undefined;
        if(dialog.open&&(snapshot?.busy||pending||resetRequest||backendRequest))timer=setTimeout(refresh,2000);
      }
    }
  }
  $('neon-button').onclick=()=>{
    closeDrawers(false);
    dialog.showModal();
    void refresh();
  };
  $('neon-close').onclick=()=>dialog.close();
  $('neon-refresh').onclick=()=>void refresh();
  dialog.addEventListener('close',()=>{
    clearTimeout(timer);
    request?.abort();
    request=undefined;
    detailVersion=undefined;
    backendKey.value='';
    backendDirty=false;
  });
  backendForm.oninput=()=>{backendDirty=true;renderBackend();};
  backendForm.onsubmit=event=>{event.preventDefault();void sendBackend(backendInput());};
  $('neon-backend-test').onclick=()=>{if(backendForm.reportValidity())void sendBackend(backendInput(),'test');};
  $('neon-backend-refresh-models').onclick=()=>{
    if(!backendFields.geminiBaseUrl.reportValidity())return;
    const {geminiBaseUrl,apiKey}=backendInput();
    void sendBackend({geminiBaseUrl,apiKey},'models');
  };
  $('neon-backend-clear').onclick=()=>void sendBackend({clearApiKey:true});
  $('neon-backend-switch').onclick=()=>{
    const provider=snapshot?.bridge?.backend?.provider;
    if(provider)void sendBackend({provider:provider==='agy'?'gemini_api':'agy'});
  };
  window.addEventListener('fish-neon-status',event=>{
    if(event.detail&&dialog.open&&!snapshot?.busy)void refresh();
  });
  for(const button of tabs)button.onclick=()=>{
    tab=button.dataset.neonTab;
    selected=undefined;
    for(const other of tabs)other.setAttribute('aria-pressed',String(button===other));
    if(snapshot)renderList();
  };
  astraReset.onclick=()=>resetConversation('astra');
  reset.onclick=()=>resetConversation('neon');
  async function resetConversation(target){
    if(resetPosting||resetRequest)return;
    resetPosting=true;
    reset.disabled=astraReset.disabled=true;
    try{
      const result=await api('neon/reset-conversation',{target});
      resetRequest=result.requestId;
      notice('已请求重置，正在等待后台确认。');
    }catch(error){notice('重置失败 · '+error.message);}
    finally{
      resetPosting=false;
      if(snapshot)renderMonitor();
      await refresh();
    }
  }
  stop.onclick=async()=>{
    const target=snapshot?.active.find(task=>task.interruptible);
    if(!target||pending)return;
    pending=target.id;
    renderMonitor();
    notice('已请求打断，正在等待后台确认。');
    try{await api('neon/interrupt',{taskId:target.id});}
    catch(error){pending=undefined;notice('打断失败 · '+error.message);renderMonitor();}
    await refresh();
  };
})();
