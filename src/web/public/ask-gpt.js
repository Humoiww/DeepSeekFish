'use strict';
(()=>{
 const dialog=$('ask-gpt-dialog'),settings=$('ask-gpt-settings'),editor=$('ask-gpt-editor'),modelList=$('ask-gpt-model-list');
 const switches=['enabled','allowPrivate','allowGroup','allowExploration','allowWeb','autoSaveNote','cacheEnabled'];
 const limits=['maxCallsPerTurn','dailyLimit','timeoutSec','maxAnswerChars'];
 const errors={ASK_GPT_BROKER_UNAVAILABLE:'源码查证服务离线，仍可管理技术笔记。',ASK_GPT_BUSY:'查证服务繁忙，请稍后再试。',
  ASK_GPT_TIMEOUT:'本次查证超时。可缩小问题范围或调长超时设置。',ASK_GPT_DAILY_LIMIT:'今日查证次数已用完，香港时间 00:00 恢复。',
  ASK_GPT_DISABLED:'请先启用工具及网页助手渠道。',ASK_GPT_SANDBOX_MISMATCH:'Codex 未确认只读环境，本次查证已中止。',
  ASK_GPT_CODEX_FAILED:'Codex 未能完成查证，请核对可用模型和推理力度。',TECH_NOTE_NOT_FOUND:'这条笔记已不存在。',
  INVALID_TOOL_ARGS:'请检查字段格式、长度和取值范围。'};
 let id=null,offset=0,next=null,search='',loadSequence=0,modelSequence=0,dirty=false;
 const fields=form=>form.elements;
 const notify=text=>{$('ask-gpt-notice').textContent=text;};
 const report=error=>notify(errors[error.message]||explain(error.message));
 const staleLabel=note=>note.stale===true?' · 已过期':note.stale===null?' · 版本待确认':'';

 function tab(active,focus=false){
  for(const key of ['notes','settings']){
   const button=$('ask-gpt-'+key+'-tab'),selected=key===active;
   button.setAttribute('aria-selected',String(selected));button.tabIndex=selected?0:-1;
   $('ask-gpt-'+key+'-panel').hidden=!selected;
   if(selected&&focus)button.focus();
  }
 }
 for(const key of ['notes','settings']){
  const button=$('ask-gpt-'+key+'-tab');
  button.onclick=()=>tab(key);
  button.onkeydown=event=>{if(['ArrowRight','ArrowLeft','Home','End'].includes(event.key)){
   event.preventDefault();tab(event.key==='Home'?'notes':event.key==='End'?'settings':key==='notes'?'settings':'notes',true);
  }};
 }
 function formModel(value){
  const listed=[...modelList.options].some(option=>option.value===value);
  modelList.value=listed?value:'@custom';
  fields(settings).model.value=value;
  $('ask-gpt-model-custom').hidden=listed;
 }
 function configure(value){
  formModel(value.model);fields(settings).effort.value=value.effort;fields(settings).customGuidance.value=value.customGuidance;
  for(const key of switches)fields(settings)[key].checked=value[key];
  for(const key of limits)fields(settings)[key].value=value[key];
 }
 async function status(resetForm=false){
  const data=await api('ask-gpt');
  $('ask-gpt-status').textContent=[data.available?'查证服务可用':'查证服务离线',data.revision?'源码 '+data.revision:'',
   '今日查证 '+data.used+' / '+data.settings.dailyLimit,'缓存 '+data.cached+' 条'].filter(Boolean).join(' · ');
  if(resetForm)configure(data.settings);
 }
 async function models(){
  const request=++modelSequence,button=$('ask-gpt-model-refresh');
  button.disabled=true;
  try{
   const data=await api('ask-gpt/models');if(request!==modelSequence)return;
   const selected=fields(settings).model.value;
   modelList.replaceChildren(new Option('原生默认模型',''),...data.models.map(item=>new Option(item.label===item.id?item.id:item.label+' · '+item.id,item.id)),new Option('自定义模型','@custom'));
   formModel(selected);
   $('ask-gpt-model-source').textContent=data.source==='codex'?'来自 Codex 模型目录':'已显示候选模型，实际可用性以 Codex 回执为准。';
  }finally{if(request===modelSequence)button.disabled=false;}
 }
 function edit(note){
  id=note?.id??null;dirty=false;editor.hidden=false;
  $('ask-gpt-editor-title').textContent=note?note.id+staleLabel(note):'新增笔记';
  for(const key of ['topic','summary','details'])fields(editor)[key].value=note?.[key]??'';
  fields(editor).files.value=note?.files.join('\n')??'';
  $('ask-gpt-delete').hidden=!id;
  for(const row of $('ask-gpt-note-list').querySelectorAll('[data-note-id]'))row.setAttribute('aria-current',String(row.dataset.noteId===id));
 }
 const mayEdit=()=>!dirty||confirm('放弃当前未保存的笔记编辑？');
 async function list(){
  const request=++loadSequence;
  const byId=/^T[1-9]\d*$/i.test(search);
  const query=new URLSearchParams(byId?{id:search.toUpperCase()}:{query:search,offset:String(offset)});
  const data=await api('ask-gpt/notes?'+query);if(request!==loadSequence)return;
  const notes=data.note?[data.note]:data.notes;
  next=data.nextOffset??null;
  const container=$('ask-gpt-note-list');container.replaceChildren();
  if(!notes.length)container.append(node('p','hint','暂无匹配的技术笔记。'));
  for(const entry of notes){
   const row=node('button','quiet-button ask-gpt-note-row');row.type='button';row.dataset.noteId=entry.id;row.setAttribute('aria-current',String(entry.id===id));
   row.append(node('strong','',entry.topic),node('small',entry.stale?'ask-gpt-stale':'',entry.id+staleLabel(entry)),node('span','',entry.summary));
   row.onclick=async()=>{if(!mayEdit())return;const request=++loadSequence;try{
    const found=await api('ask-gpt/notes?id='+encodeURIComponent(entry.id));if(request===loadSequence)edit(found.note);
   }catch(error){report(error);}};container.append(row);
  }
  $('ask-gpt-prev').disabled=offset===0;$('ask-gpt-next').disabled=next===null;
 }
 async function action(button,operation){
  button.disabled=true;notify('');
  try{await operation();}catch(error){report(error);}
  finally{button.disabled=false;}
 }
 $('ask-gpt-button').onclick=async()=>{
  dialog.showModal();notify('');tab('notes');
  try{await Promise.all([status(true),list()]);await models();}catch(error){report(error);}
 };
 $('ask-gpt-model-refresh').onclick=()=>models().catch(report);
 modelList.onchange=()=>{
  const custom=modelList.value==='@custom';$('ask-gpt-model-custom').hidden=!custom;
  if(custom)fields(settings).model.focus();else fields(settings).model.value=modelList.value;
 };
 $('ask-gpt-search').onsubmit=event=>{event.preventDefault();search=$('ask-gpt-query').value.trim();offset=0;list().catch(report);};
 $('ask-gpt-prev').onclick=()=>{offset=Math.max(0,offset-10);list().catch(report);};
 $('ask-gpt-next').onclick=()=>{if(next===null)return;offset=next;list().catch(report);};
 $('ask-gpt-new').onclick=()=>{if(mayEdit()){++loadSequence;edit();fields(editor).topic.focus();}};
 editor.oninput=()=>{dirty=true;};
 editor.onsubmit=event=>{
  event.preventDefault();void action(event.submitter,async()=>{
   const data=fields(editor),payload={topic:data.topic.value,summary:data.summary.value,details:data.details.value,
    files:data.files.value.split('\n').map(line=>line.trim()).filter(Boolean)};
   const saved=await api(id?'ask-gpt/notes/update':'ask-gpt/notes',id?{...payload,id}:payload);
   const result=await api('ask-gpt/notes?id='+encodeURIComponent(saved.id));edit(result.note);
   search='';offset=0;$('ask-gpt-query').value='';await list();notify('已保存 '+saved.id);
  });
 };
 $('ask-gpt-delete').onclick=event=>{if(!id||!confirm('删除技术笔记 '+id+'？'))return;void action(event.currentTarget,async()=>{
  await api('ask-gpt/notes/delete',{id});id=null;dirty=false;editor.hidden=true;
  offset=0;search='';$('ask-gpt-query').value='';await list();notify('已删除笔记');
 });};
 settings.onsubmit=event=>{
  event.preventDefault();void action(event.submitter,async()=>{
   const data=fields(settings),value={model:data.model.value.trim(),effort:data.effort.value,customGuidance:data.customGuidance.value};
   for(const key of switches)value[key]=data[key].checked;
   for(const key of limits)value[key]=data[key].valueAsNumber;
   const result=await api('ask-gpt/settings',value);configure(result.settings);await status();notify('已保存设置');
  });
 };
 $('ask-gpt-cache-clear').onclick=event=>void action(event.currentTarget,async()=>{
  const result=await api('ask-gpt/cache/clear',{});await status();notify('已清除 '+result.cleared+' 条缓存');
 });
 $('ask-gpt-test').onsubmit=event=>{
  event.preventDefault();const box=$('ask-gpt-test-result');
  void action(event.submitter,async()=>{
   box.textContent='正在查证…';
   try{
    const answer=await api('ask-gpt/test',{question:fields(event.target).question.value,saveNote:false});
    box.textContent=[answer.topic,answer.summary,answer.details,answer.files.join('\n'),
     [answer.model,answer.effort,answer.revision,answer.cached?'缓存命中':''].filter(Boolean).join(' · ')].filter(Boolean).join('\n\n');
   }catch(error){box.textContent='';throw error;}finally{await status().catch(()=>{});}
  });
 };
})();
