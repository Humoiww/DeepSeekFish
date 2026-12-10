'use strict';
(()=>{
 const dialog=$('people-dialog'),layout=$('people-layout'),editor=$('people-editor'),directory=$('people-list');
 const settings=$('people-settings'),dailyLimit=$('people-daily-limit'),saveLimit=settings.querySelector('button');
 const organize=$('people-organize');
 const fields=['impression','relationship','relationshipNote','recentTopic'];
 const kinds={read:'阅读',received:'收到',sent:'发出'},sources={manual:'人工',auto:'后台整理',model:'肥鱼手记'};
 const errors={
  EXTERNAL_PERSON_PROFILE_INVALID:'请检查字段长度，至少填写一项侧写内容。',
  EXTERNAL_PERSON_NOT_FOUND:'这位熟人已不在当前主人的记录中。',
  EXTERNAL_PEOPLE_QUERY_INVALID:'请检查平台与搜索条件。',
  EXTERNAL_PEOPLE_PROFILE_LIMIT_INVALID:'每日上限须为 0～50 的整数。',
  EXTERNAL_PERSON_PROFILE_LOCKED:'这份侧写已锁定。请先取消锁定并保存。',
  EXTERNAL_PERSON_PROFILE_BUSY:'已有侧写正在整理，请稍后再试。',
  EXTERNAL_PERSON_PROFILE_NO_EVIDENCE:'这位熟人至少需要一条互动或阅读记录。',
  EXTERNAL_PERSON_PROFILE_CHANGED:'整理期间记录已变更，请刷新详情后再试。',
  EXTERNAL_PERSON_PROFILE_MODEL_UNAVAILABLE:'当前模型无法整理侧写。',
 };
 const pageSize=20,formatTime=new Intl.DateTimeFormat('zh-HK',{timeZone:'Asia/Hong_Kong',dateStyle:'short',timeStyle:'short'});
 let selected=null,offset=0,nextOffset=null,query='',platform='',status='all',listRequest=0,detailRequest=0,dirty=false,saving=false;
 let limitDirty=false,limitSaving=false,limitLoaded=false;
 const platformName=person=>person.platform==='tieba'?'贴吧':'X';
 const identity=person=>({platform:person.platform,uid:person.uid});
 const personKey=person=>person.platform+':'+person.uid;
 const notify=text=>{$('people-message').textContent=text;};
 const report=error=>notify(errors[error.message]||explain(error.message));
 const mayNavigate=()=>!saving&&(!dirty||confirm('放弃尚未保存的侧写？'));
 const date=value=>Number.isFinite(value)?''+formatTime.format(value):'';

 function select(person){
  selected=person;dirty=false;
  $('people-detail').hidden=!person;
  layout.classList.toggle('people-selected',!!person);
  for(const button of directory.querySelectorAll('button[data-person]'))
   button.setAttribute('aria-current',String(!!person&&button.dataset.person===personKey(person)));
  if(!person)return;
  $('people-name').textContent=person.name||person.handle||'未记录昵称';
  const facts=$('people-facts');
  const traits=person.speakingStyle.signals;
  const profile=person.profile;
  const factsData=[
   ['身份',[platformName(person),'UID '+person.uid,person.handle?'@'+person.handle:''].filter(Boolean).join(' · ')],
   ['曾用名',person.aliases.join('、')||'暂无'],
   ['基础定性',person.basic.label+' · '+person.basic.summary],
   ['发言特征',traits.length?traits.join('、')+'（'+person.speakingStyle.samples+' 个样本）':person.speakingStyle.basis],
   ['初次 / 最近遇见',[date(person.firstSeenAt),date(person.lastSeenAt)].filter(Boolean).join(' / ')],
   ['侧写来源',profile?[sources[profile.source],date(profile.updatedAt),profile.manualLocked?'已锁定':''].filter(Boolean).join(' · '):'暂无侧写'],
  ];
  facts.replaceChildren(...factsData.flatMap(([label,value])=>[node('dt','',label),node('dd','',value)]));
  for(const field of fields)editor.elements[field].value=profile?.[field]??'';
  editor.elements.manualLocked.checked=profile?.manualLocked===true;
  $('people-clear').hidden=!profile;
  organize.disabled=saving||!!profile?.manualLocked;
  organize.title=profile?.manualLocked?'请先取消锁定并保存。':'';
  const timeline=$('people-timeline');
  timeline.replaceChildren();
  for(const event of person.events){
   const item=node('li','people-event');
   const title=[kinds[event.kind],event.forum,event.topic,date(Date.parse(event.publishedAt)||event.seenAt)].filter(Boolean).join(' · ');
   item.append(node('strong','',title));
   if(event.text)item.append(node('p','',event.text));
   try{
    const url=new URL(event.ref),allowed=url.hostname===(person.platform==='tieba'?'tieba.baidu.com':'x.com');
    if(allowed&&url.protocol==='https:'&&!url.username&&!url.password&&!url.port){
     const link=node('a','','查看原文');link.href=url.href;link.target='_blank';link.rel='noopener noreferrer';item.append(link);
    }
   }catch{/* Old records may lack a source URL. */}
   timeline.append(item);
  }
  if(!person.events.length)timeline.append(node('li','hint','暂无互动记录。'));
 }

 async function detail(person){
  const request=++detailRequest;
  const data=await api('people/detail?'+new URLSearchParams(identity(person)));
  if(request===detailRequest&&dialog.open)select(data);
 }

 async function list(){
  const request=++listRequest;
  const filters=new URLSearchParams({query,status,offset:String(offset),limit:String(pageSize)});
  if(platform)filters.set('platform',platform);
  $('people-prev').disabled=$('people-next').disabled=true;
  const data=await api('people?'+filters);
  if(request!==listRequest||!dialog.open)return;
  showProgress(data.organize);
  nextOffset=data.nextOffset;
  directory.replaceChildren();
  for(const person of data.people){
   const row=node('li',''),button=node('button','quiet-button people-row');
   button.type='button';button.dataset.person=personKey(person);
   button.setAttribute('aria-current',String(!!selected&&personKey(selected)===personKey(person)));
   button.append(node('strong','',person.name||person.handle||'未记录昵称'),
    node('small','',[platformName(person),person.handle?'@'+person.handle:'UID '+person.uid,person.profile?.relationship].filter(Boolean).join(' · ')),
    node('small','',person.basic.label+' · '+person.basic.summary));
   button.onclick=()=>{if(mayNavigate()){notify('');detail(person).catch(report);}};
   row.append(button);directory.append(row);
  }
  if(!data.people.length)directory.append(node('li','hint','暂无符合条件的熟人。'));
  $('people-page').textContent='第 '+(Math.floor(offset/pageSize)+1)+' 页';
  $('people-prev').disabled=offset===0;
  $('people-next').disabled=nextOffset===null;
 }

 function showProgress(progress){
  limitLoaded=true;
  if(!limitDirty&&!limitSaving)dailyLimit.value=progress.dailyLimit;
  saveLimit.disabled=limitSaving;
  $('people-runs').textContent='今日自动整理 '+progress.runs+' / '+progress.dailyLimit+(progress.running?' · 正在整理':'');
 }

 function changePage(next){
  if(!mayNavigate())return;
  ++detailRequest;select(null);offset=next;notify('');
  list().catch(report);
 }

 async function write(route,payload,message){
  if(!selected||saving)return;
  const person=selected;
  saving=true;++detailRequest;
  const fieldset=[...editor.elements];
  for(const control of fieldset)control.disabled=true;
  notify(route==='organize'?'正在整理侧写…':'');
  try{
   await api('people/'+route,{...identity(person),...payload});
   await Promise.all([detail(person),list()]);
   notify(message);
  }catch(error){report(error);}
  finally{saving=false;for(const control of fieldset)control.disabled=false;organize.disabled=!!selected?.profile?.manualLocked;}
 }

 $('people-button').onclick=()=>{
  dialog.showModal();notify('');select(null);limitDirty=false;list().catch(report);
 };
 dialog.addEventListener('close',()=>{++listRequest;++detailRequest;});
 $('people-search').onsubmit=event=>{
  event.preventDefault();
  if(!mayNavigate())return;
  query=$('people-query').value.trim();platform=$('people-platform').value;status=$('people-status').value;
  ++detailRequest;select(null);offset=0;notify('');list().catch(report);
 };
 dailyLimit.oninput=()=>{limitDirty=true;};
 settings.onsubmit=async event=>{
  event.preventDefault();
  if(!limitLoaded||limitSaving)return;
  limitSaving=true;dailyLimit.disabled=saveLimit.disabled=true;
  try{
   const progress=await api('people/settings',{dailyLimit:dailyLimit.valueAsNumber});
   limitDirty=false;dailyLimit.value=progress.dailyLimit;showProgress(progress);
   notify('已保存每日自动整理上限。');
   await list();
  }catch(error){report(error);}
  finally{limitSaving=false;dailyLimit.disabled=saveLimit.disabled=false;}
 };
 $('people-prev').onclick=()=>changePage(Math.max(0,offset-pageSize));
 $('people-next').onclick=()=>{if(nextOffset!==null)changePage(nextOffset);};
 $('people-back').onclick=()=>{if(mayNavigate()){++detailRequest;select(null);directory.querySelector('button')?.focus();}};
 editor.oninput=()=>{dirty=true;};
 editor.onsubmit=event=>{
  event.preventDefault();
  const payload=Object.fromEntries(fields.map(field=>[field,editor.elements[field].value.trim()]));
  void write('profile',{...payload,manualLocked:editor.elements.manualLocked.checked},'已保存侧写。');
 };
 $('people-clear').onclick=()=>{if(selected&&confirm('清空这份侧写？公开互动记录会保留。'))void write('delete-profile',{},'已清空侧写。');};
 organize.onclick=()=>{if(mayNavigate())void write('organize',{},'已整理侧写。');};
})();
