'use strict';
(()=>{
 const dialog=$('media-dialog');if(!dialog)return;
 const grid=$('media-grid'),detail=$('media-detail'),body=$('media-body');
 const statusNames={ok:'正常',missing:'文件缺失',size_mismatch:'大小不符',invalid:'文件无效'},sourceNames={received:'QQ 收到',web:'网页下载',collected:'图库收藏','qq-generated':'QQ 生成','web-generated':'网页生成',character:'设定图'};
 const thumbnailUrls=new Set(),detailUrls=new Set();
 let tab='media',offset=0,data=null,selected=null,serial=0,detailSerial=0,listController,detailController,searchTimer;
 const note=text=>{$('media-status').textContent=text;};
 const bytes=value=>value<1024?value+' B':value<1048576?(value/1024).toFixed(1)+' KiB':(value/1048576).toFixed(1)+' MiB';
 const time=value=>value?new Date(value).toLocaleString('zh-CN'):'—';
 const revoke=urls=>{for(const url of urls)URL.revokeObjectURL(url);urls.clear();};
 function clearDetail(){detailSerial++;detailController?.abort();revoke(detailUrls);selected=null;body.classList.remove('has-selection');detail.replaceChildren(node('p','media-empty','选择一张图片，查看原图与详细信息。'));}
 function cleanup(){serial++;listController?.abort();clearTimeout(searchTimer);clearDetail();revoke(thumbnailUrls);grid.replaceChildren();}
 const errorText=error=>({MEDIA_NOT_FOUND:'图片文件已不存在，请刷新列表。',MEDIA_INVALID:'文件校验未通过，请在详情中查看文件状态。',LOCAL_AUTH_REQUIRED:'请先完成工作台认证。'})[error.message]||'读取失败，请刷新重试。';
 async function loadImage(item,preview,signal,urls,current){
  const params=new URLSearchParams({kind:item.kind,id:item.id,preview:preview?'1':'0'});
  const response=await fetch('/api/media/file?'+params,{headers:{Authorization:'Bearer '+token},signal});
  if(!response.ok){const result=await response.json().catch(()=>({}));throw new Error(result.error||'MEDIA_NOT_FOUND');}
  const blob=await response.blob();if(!current()||signal.aborted)return null;
  const url=URL.createObjectURL(blob);urls.add(url);return url;
 }
 function statsView(stats){
  const box=$('media-stats');box.replaceChildren();
  for(const text of ['QQ 存图 '+stats.total+' · 表情包 '+stats.memes+' · 普通图 '+stats.nonMemes,
   '网页 '+stats.web+' · 收藏 '+stats.collected+' · 收到 '+stats.received,
   '占用 '+bytes(stats.totalBytes)+' / '+bytes(stats.storageLimitBytes),
   '文件缺失 '+stats.missingFiles+' · 生成图 '+stats.generatedTotal+' · 设定图 '+stats.characterTotal])box.append(node('span','',text));
 }
 async function copyId(item,button){
  try{
   if(navigator.clipboard?.writeText)await navigator.clipboard.writeText(item.id);
   else{const input=node('textarea','media-copy-input');input.value=item.id;input.readOnly=true;dialog.append(input);try{input.select();if(!document.execCommand('copy'))throw new Error('COPY_FAILED');}finally{input.remove();}}
   button.textContent='已复制 ID';
  }catch{note('复制失败，可在详情中选中 ID 复制。');}
 }
 async function select(item){
  clearDetail();selected=item.id;body.classList.add('has-selection');
  for(const card of grid.children)card.setAttribute('aria-pressed',String(card.dataset.id===selected));
  const version=detailSerial;detailController=new AbortController();const signal=detailController.signal;
  const heading=node('div','media-detail-heading'),back=node('button','quiet-button media-back','← 返回列表'),copy=node('button','quiet-button','复制 ID');back.type=copy.type='button';back.onclick=()=>{clearDetail();for(const card of grid.children)card.setAttribute('aria-pressed','false');};copy.onclick=()=>void copyId(item,copy);
  heading.append(back,node('h3','',item.description||item.id),copy);
  const preview=node('div','media-full-preview'),previewNote=node('p','media-empty',item.fileStatus==='ok'?'正在读取原图…':statusNames[item.fileStatus]);preview.append(previewNote);
  const metadata=node('dl','media-metadata');
  const rows=[['ID',item.id],['来源',sourceNames[item.source]||item.source],['表情包',item.meme?'是':'否'],['标签',item.tags.join('、')||'—'],['描述',item.description||'—'],
   ['会话',item.conversationLabel+' · '+(item.conversation||'—')],['发送者',item.sender||'—'],['尺寸',item.width&&item.height?item.width+' × '+item.height:'未知'],
   ['帧数 / 时长',item.frames+' 帧 · '+item.durationMs+' ms'+(item.animated?' · 动图':'')],['格式',item.mime||'未知'],['记录大小',bytes(item.bytes)],['磁盘大小',bytes(item.actualBytes)],
   ['存入时间',time(item.observedAt)],['最近发送',time(item.lastSentAt)],['来源 URL',item.sourceUrl||'—'],['来源图片 ID',item.sourceImageId||'—'],['文件状态',statusNames[item.fileStatus]||item.fileStatus]];
  for(const [label,value] of rows)metadata.append(node('dt','',label),node('dd','',value));
  detail.replaceChildren(heading,preview,metadata);
  if(item.fileStatus!=='ok')return;
  try{
   const url=await loadImage(item,false,signal,detailUrls,()=>version===detailSerial&&dialog.open);if(!url)return;
   const image=node('img');image.alt=item.description||'完整原图';image.onload=()=>{if(version===detailSerial)previewNote.remove();};image.onerror=()=>{if(version===detailSerial)previewNote.textContent='浏览器无法显示该图片。';};preview.append(image);image.src=url;
  }catch(error){if(!signal.aborted&&version===detailSerial)previewNote.textContent=errorText(error);}
 }
 function cardsView(items,version,signal){
  grid.replaceChildren();const pending=[];
  if(!items.length)grid.append(node('p','media-empty','没有匹配的图片。可以更换分类、筛选或搜索词。'));
  for(const item of items){
   const card=node('button','media-card'),preview=node('div','media-thumbnail'),caption=node('span','media-thumbnail-note',statusNames[item.fileStatus]);card.type='button';card.dataset.id=item.id;card.setAttribute('aria-pressed','false');card.onclick=()=>void select(item);
   preview.append(caption);card.append(preview,node('strong','',item.description||item.id),node('small','',item.id),node('small','',
    (item.meme?'表情包 · ':'')+(sourceNames[item.source]||item.source)+(item.animated?' · 动图':'')+' · '+bytes(item.bytes)));
   if(item.fileStatus!=='ok'){card.classList.add('media-card-broken');caption.textContent=statusNames[item.fileStatus];}
   else pending.push(async()=>{
    try{
     const url=await loadImage(item,true,signal,thumbnailUrls,()=>version===serial&&dialog.open);if(!url)return;
     const image=node('img');image.alt=item.description||item.id;image.decoding='async';image.onload=()=>caption.remove();image.onerror=()=>{caption.textContent='预览不可用';};preview.append(image);image.src=url;
    }catch(error){if(!signal.aborted&&version===serial)caption.textContent=errorText(error);}
   });
   grid.append(card);
  }
  // Bound concurrent thumbnail downloads, including large original-image fallbacks.
  const worker=async()=>{while(pending.length&&!signal.aborted&&version===serial)await pending.shift()();};
  const workers=Math.min(4,pending.length);for(let i=0;i<workers;i++)void worker();
 }
 async function refresh(){
  clearTimeout(searchTimer);listController?.abort();clearDetail();revoke(thumbnailUrls);const version=++serial;listController=new AbortController();const signal=listController.signal;
  data=null;grid.replaceChildren(node('p','media-empty','正在检查图库与文件状态…'));grid.setAttribute('aria-busy','true');note('正在读取…');$('media-prev').disabled=$('media-next').disabled=true;
  const params=new URLSearchParams({tab,filter:$('media-filter').value,sort:$('media-sort').value,offset:String(offset),limit:'24'});
  if($('media-query').value.trim())params.set('q',$('media-query').value.trim());if($('media-conversation').value)params.set('conversation',$('media-conversation').value);
  try{
   const result=await api('media?'+params,undefined,signal);if(version!==serial||!dialog.open)return;
   if(offset&&offset>=result.total){offset=result.total?Math.floor((result.total-1)/24)*24:0;return refresh();}
   data=result;statsView(result.stats);const conversation=$('media-conversation'),current=conversation.value;conversation.replaceChildren(new Option('全部会话',''));
   for(const entry of result.conversations)conversation.add(new Option(entry.label,entry.id));conversation.value=current;
   if(current&&!conversation.value){conversation.add(new Option(current,current));conversation.value=current;}
   cardsView(result.items,version,signal);$('media-page').textContent=result.total?`${offset+1}–${offset+result.items.length} / ${result.total}`:'0 / 0';
   $('media-prev').disabled=offset===0;$('media-next').disabled=!result.hasMore;note('只读查看 · 当前匹配 '+result.total+' 张 · 点击图片查看完整原图与元数据。');
  }catch(error){if(version===serial&&!signal.aborted){grid.replaceChildren(node('p','media-empty','图库暂时无法读取。'));note(errorText(error));}}
  finally{if(version===serial)grid.setAttribute('aria-busy','false');}
 }
 function switchTab(value){
  tab=value;offset=0;$('media-filter').value='all';$('media-conversation').value='';
  for(const button of dialog.querySelectorAll('[data-media-tab]')){const active=button.dataset.mediaTab===tab;button.setAttribute('aria-selected',String(active));button.tabIndex=active?0:-1;}
  for(const option of $('media-filter').options)option.disabled=tab!=='media'&&!['all','image','broken'].includes(option.value);
  $('media-body').setAttribute('aria-labelledby','media-tab-'+tab);void refresh();
 }
 for(const button of dialog.querySelectorAll('[data-media-tab]')){
  button.onclick=()=>switchTab(button.dataset.mediaTab);
  button.onkeydown=event=>{const tabs=[...dialog.querySelectorAll('[data-media-tab]')],index=tabs.indexOf(button);let next;
   if(event.key==='ArrowRight')next=(index+1)%tabs.length;else if(event.key==='ArrowLeft')next=(index+tabs.length-1)%tabs.length;else if(event.key==='Home')next=0;else if(event.key==='End')next=tabs.length-1;else return;
   event.preventDefault();tabs[next].focus();switchTab(tabs[next].dataset.mediaTab);
  };
 }
 $('media-query').oninput=()=>{clearTimeout(searchTimer);searchTimer=setTimeout(()=>{offset=0;void refresh();},250);};
 for(const id of ['media-filter','media-conversation','media-sort'])$(id).onchange=()=>{offset=0;void refresh();};
 $('media-prev').onclick=()=>{offset=Math.max(0,offset-24);void refresh();};$('media-next').onclick=()=>{if(data?.hasMore){offset+=24;void refresh();}};
 $('media-refresh').onclick=()=>void refresh();$('media-button').onclick=()=>{closeDrawers(false);if(!dialog.open)dialog.showModal();void refresh();};
 dialog.addEventListener('close',cleanup);window.addEventListener('pagehide',cleanup);
})();
