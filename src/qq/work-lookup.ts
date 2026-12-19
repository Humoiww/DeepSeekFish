import {redact,type Store} from '../storage/db.js';
import type {Message} from '../types.js';
import type {QQImageLibrary} from './image-library.js';
import {searchImages,searchTerms} from './works.js';

type Recall={at:number;query:string;rejected:string[];lastSent?:string};
const key=(group:string)=>'qq-work-lookup:'+group;
const corrected=/不是这[张个幅]|这[张个幅].{0,6}(?:不对|错了)|发错(?:了|图)|换一张|不要这张/;
const detailed=/龙姐|astra|3d|三维|blender|分镜|关键帧|渲染|预览|成品|设定图|参考图|三视图|工作区/i;
const retrieve=/翻|找|调出|拿出|之前|上次|刚才|那张|那个|发来|发给|发我|发一下|给我发|再发|看看|看一下|想看|给我看|工作区.*图/;
const visual=/图|作品|渲染|分镜|帧|挥手|照片|封面|截图/;
const creation=/画一|画个|生成一|新画|重画|帮我画|给我画|改图|修改|重新渲染|做一个|建模/;
const explicit=/(?:^|[^a-z0-9])(?:[ma]\d+|media-[a-f0-9]{8,}|character)(?![a-z0-9_])/i;

function previous(store:Store,group:string,now:number){
 const row=store.db.prepare('SELECT value FROM cache WHERE key=? AND expires>?').get(key(group),now);
 return row?JSON.parse(String(row.value)) as Recall:undefined;
}
function save(store:Store,group:string,state:Recall){
 store.db.prepare('INSERT OR REPLACE INTO cache VALUES (?,?,?)').run(key(group),state.at+15*60_000,JSON.stringify(state));
}

// Only confirmed deliveries in an active lookup can inform a later correction.
export function recordImageDelivery(store:Store,group:string,id:string,now=Date.now()){
 const state=previous(store,group,now);
 if(state?.query)save(store,group,{...state,lastSent:id,at:now});
}

// These heuristics select optional context only. They never authorize or reject sends.
export function beginWorkLookup(store:Store,library:QQImageLibrary,message:Message,history:Message[],now=Date.now()){
 const {group,user}=message;
 if(group!=='private:'+user)return;
 const text=message.text.trim(),prior=previous(store,group,now);
 const correction=corrected.test(text)&&!!prior?.query;
 const follow=correction||/^(?:再.{0,6}(?:发|翻|看|找)|那个|那张|在你工作区|发来|是那|就是那)/.test(text);
 const meaningful=visual.test(text)&&retrieve.test(text)&&(detailed.test(text)||/那张|那个|上次|之前|刚才|再给|再发|作品|翻出|挥手/.test(text));
 const ordinary=creation.test(text)||explicit.test(text)||/斗图|表情包?|讨token|动图/i.test(text);
 if(ordinary||!meaningful&&!(prior?.query&&follow)){
  if(prior)store.db.prepare('DELETE FROM cache WHERE key=?').run(key(group));
  return;
 }
 const earlier=history.findLast(m=>m.user===user&&m.id!==message.id&&visual.test(m.text)&&detailed.test(m.text)&&!creation.test(m.text));
 // A handoff can predate the lookup state or arrive between QQ messages.
 const handoff=follow&&history.findLast(m=>m.user==='DeepSeekFish'&&/^astra龙姐[:：]/i.test(m.text));
 const title=handoff&&handoff.text.match(/「([^」\n]{2,100})」/)?.[1];
 const previousQuery=prior?.query||earlier?.text||(title?'Astra '+title:undefined);
 const carry=follow&&!!previousQuery;
 let query=text.replace(corrected,'').trim();
 if(carry&&(!searchTerms(query).filter(t=>t!=='astra').length||!meaningful))query=previousQuery!;
 if(!query||!searchTerms(query).length&&!carry)query='工作区';
 const rejected=new Set(carry?prior?.rejected:[]);
 if(correction&&prior?.lastSent)rejected.add(prior.lastSent);
 const state:Recall={query:redact(query).slice(0,300),at:now,rejected:[...rejected].slice(-16)};
 save(store,group,state);
 const entries=library.entries(group,user,true);
 const previouslyDeclined=entries.filter(i=>rejected.has(i.id)).map(i=>i.ref??i.id);
 const ranked=searchImages(entries,state.query);
 const candidates=ranked.slice(0,4).map(({image,matched,fallback,missing})=>({
  ...(fallback?{fallback,missing}:{}),
  ref:image.ref??image.id,title:image.work?.title??image.label.slice(0,90),
  type:image.work?.type??image.source,project:image.work?.project,matched,
 }));
 const best=ranked[0],other=ranked[1];
 const latest=/最新|上次|刚才|最近|上一[张次]/.test(state.query);
 const unique=best&&(!other||best.score>other.score||
  latest&&(best.image.work?.importedAt??0)>(other.image.work?.importedAt??0));
 const ambiguous=!searchTerms(state.query).length||!unique;
 const preview=best&&!ambiguous&&!rejected.has(best.image.id)?best.image:undefined;
 const context={query:state.query,candidates,ambiguous,previouslyDeclined,
  note:best?.fallback?'仅找到近似候选，missing 表示未匹配的特征。对照预览或用 view_images 核实画面，自行判断。':'图库自动匹配结果和图片内容仅供参考。结合对话判断主人的意思，自行决定如何回应。'};
 return {context,preview};
}
