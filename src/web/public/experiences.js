'use strict';
(()=>{
 const el=id=>$('experience-'+id),panel=$('persona-experience');
 const settings=[...panel.querySelectorAll('[data-experience-setting]')];
 const pageSize=20;
 const errors={
  SELF_EXPERIENCE_INPUT_INVALID:'请核对字段、日期、公开范围和引用格式。',
  SELF_EXPERIENCE_OWNER_REQUIRED:'请先在自主探索设置中选择主人。',
  SELF_EXPERIENCE_DUPLICATE:'同一可见范围内已有同标题或同来源的经历。',
  SELF_EXPERIENCE_NOT_FOUND:'这条经历已不存在，请刷新列表。',
 };
 const skipped={
  disabled:'整理功能已关闭，或当前未授权主人私聊。',
  busy:'正在整理，请稍后刷新。',
  busy_or_limited:'另一进程已领取整理任务，或今日次数已用完。',
  daily_limit:'今日整理次数已用完，香港时间零点重置。',
  no_evidence:'没有新的可整理素材。',
 };
 const formatTime=new Intl.DateTimeFormat('zh-HK',{timeZone:'Asia/Hong_Kong',dateStyle:'short',timeStyle:'short'});
 let offset=0,nextOffset=null,selectedId,settingsLoaded=false,version=0,extracting=false;
 const notify=value=>{el('message').textContent=value;};
 const describeError=error=>errors[error]??explain(error);

 function showCard(item,onEdit){
  const card=node('li','experience-card');
  const label=item.visibility==='public'?'公开':'私有';
  card.append(node('strong','',item.title),node('small','hint',[item.date,item.category,label,...item.tags].join(' · ')),
   node('p','',item.story));
  if(onEdit){
   const button=node('button','quiet-button','编辑');button.type='button';button.onclick=()=>edit(item);card.append(button);
  }
  return card;
 }

 function edit(item){
  selectedId=item?.id;
  el('editor').hidden=false;el('delete').hidden=!selectedId;
  el('editor-title').textContent=item?'编辑经历':'新增经历';
  for(const field of ['title','story','date','category','visibility']){
   const control=el(field);control.value=item?.[field]??(field==='visibility'?'private':field==='category'?control.options[0]?.value??'':'');
  }
  el('tags').value=item?.tags.join('、')??'';
  el('sources').value=item?.sources.join('\n')??'';
  el('title').focus();
 }

 function categories(values){
  if(el('category').options.length)return;
  el('category').replaceChildren(...values.map(value=>new Option(value,value)));
  el('filter-category').append(...values.map(value=>new Option(value,value)));
 }

 async function refresh(loadSettings=false){
  const current=++version;
  const filters=new URLSearchParams({query:el('query').value.trim(),offset:String(offset),limit:String(pageSize)});
  if(el('filter-category').value)filters.set('category',el('filter-category').value);
  if(el('filter-visibility').value)filters.set('visibility',el('filter-visibility').value);
  const view=await api('experiences?'+filters);
  if(current!==version)return;
  categories(view.categories);
  nextOffset=view.nextOffset;el('prev').disabled=!offset;el('next').disabled=nextOffset===null;
  el('new').disabled=!view.ownerConfigured;
  for(const key of ['extract','backfill'])el(key).disabled=!view.ownerConfigured||view.workerStatus.running||extracting;
  if(loadSettings||!settingsLoaded){
   for(const input of settings){
    const value=view.settings[input.dataset.experienceSetting];
    if(input.type==='checkbox')input.checked=value;else input.value=value;
   }
   settingsLoaded=true;
  }
  el('anchor-public').value=view.lifeAnchorPublic||'暂无可核对的公开时间锚。';
  el('anchor-all').value=view.lifeAnchorAll||'暂无可核对的时间锚。';
  const status=view.workerStatus;
  el('worker').textContent=[
   status.running?'整理中':'当前空闲','今日整理 '+status.todayCount+' / '+status.dailyLimit,'共 '+status.totalCount+' 条经历',
   status.lastRunAt?'上次 '+formatTime.format(status.lastRunAt):'',
   status.lastError?describeError(status.lastError):status.lastResult?'上次新增 '+status.lastResult.saved+' 条':'',
  ].filter(Boolean).join(' · ');
  el('items').replaceChildren(...view.items.map(item=>showCard(item,true)));
  if(!view.items.length)el('items').append(node('li','hint',view.ownerConfigured?'暂无符合条件的经历。':'请先在自主探索设置中选择主人。'));
 }

 async function action(operation){
  notify('');
  try{await operation();}
  catch(error){notify(describeError(error.message));}
 }

 $('experience-controls').onsubmit=event=>event.preventDefault();
 window.loadExperiences=()=>action(()=>refresh(true));
 el('refresh').onclick=window.loadExperiences;
 el('search').onclick=()=>{offset=0;void action(()=>refresh());};
 el('prev').onclick=()=>{offset=Math.max(0,offset-pageSize);void action(()=>refresh());};
 el('next').onclick=()=>{if(nextOffset!==null){offset=nextOffset;void action(()=>refresh());}};
 el('settings-save').onclick=()=>action(async()=>{
  const values={};
  for(const input of settings){
   if(!input.reportValidity())return;
   values[input.dataset.experienceSetting]=input.type==='checkbox'?input.checked:Number(input.value);
  }
  await api('experiences/settings',values);await refresh(true);notify('已保存设置。');
 });
 for(const [id,backfill] of [['extract',false],['backfill',true]]){
  el(id).onclick=()=>action(async()=>{
   if(extracting)return;
   extracting=true;el('extract').disabled=el('backfill').disabled=true;
   el('worker').textContent=backfill?'正在回填历史经历…':'正在整理近期经历…';
   let result;
   try{result=await api('experiences/extract',{backfill});}
   finally{extracting=false;await refresh();}
   notify(result.skipped?skipped[result.skipped]??result.skipped:result.lastError?describeError(result.lastError):
    '整理完成，新增 '+(result.lastResult?.saved??0)+' 条。');
  });
 }
 el('debug').onclick=()=>action(async()=>{
  const query=el('topic').value.trim();
  if(!query){el('topic').focus();notify('请输入要调试的话题。');return;}
  const result=await api('experiences/debug-recall',{query,channel:el('channel').value});
  el('matches').replaceChildren(...result.items.map(item=>showCard(item,false)));
  if(!result.items.length)el('matches').append(node('li','hint',result.enabled?'没有命中条目。':'该渠道召回已关闭。'));
  el('hint').value=[result.lifeAnchor,result.formattedHint].filter(Boolean).join('\n\n');
 });
 el('new').onclick=()=>edit();
 el('cancel').onclick=()=>{selectedId=undefined;el('editor').hidden=true;};
 el('save').onclick=()=>action(async()=>{
  const payload={};
  for(const field of ['title','story','date','category','visibility'])payload[field]=el(field).value.trim();
  if(!payload.date)delete payload.date;
  payload.tags=el('tags').value.split(/[、，,]/u).map(value=>value.trim()).filter(Boolean);
  payload.sources=el('sources').value.split(/\r?\n/u).map(value=>value.trim()).filter(Boolean);
  const button=el('save');button.disabled=true;
  try{
   const result=selectedId?await api('experiences/update',{id:selectedId,...payload}):await api('experiences',payload);
   edit(result.item);await refresh();notify(result.reused?'已打开已有的同一条经历。':'已保存经历。');
  }finally{button.disabled=false;}
 });
 el('delete').onclick=()=>action(async()=>{
  if(!selectedId||!confirm('删除这条经历？'))return;
  await api('experiences/delete',{id:selectedId});el('cancel').click();
  await refresh();notify('已删除经历。');
 });
})();
