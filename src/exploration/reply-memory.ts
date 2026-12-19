import {hasToolMarkup} from '../agent/tool-protocol.js';
import {hasNurseryToken} from '../nursery/client.js';
import type {Store} from '../storage/db.js';
import {publishInput,tiebaPublicationAccepted} from '../tieba/posting.js';
import {publicationReplyTarget} from '../tieba/reply-target.js';
import {DAY_MS} from '../time.js';
import {curiosityPublicText} from './state.js';

type Target={threadId?:string;postId?:string;subPostId?:string};
type Reply={at:number;thread:string;target:string;text:string;status:string;requestId?:string};
// Pagination and which URL form the reader returned do not change the addressee.
const targetKey=(t:Target)=>t.postId?[t.threadId,t.postId,t.subPostId].filter(Boolean).join('/'):'';
const normalized=(s:string)=>s.normalize('NFKC').replace(/[\p{P}\p{Z}\s]/gu,'').toLowerCase();
function receipt(r:any){
 if(!r||r.mode==='preview'||r.state==='preview'||r.skipped)return;
 if(['failed','deleted','rejected','cancelled'].includes(r.deliveryStatus??r.state)||r.submissionStatus==='rejected')return 'failed';
 if(r.submissionStatus==='not_submitted')return;
 if(r.deliveryStatus==='confirmed'||r.publicVerified===true||r.published===true)return '已核实';
 if(r.deliveryStatus==='queued'||r.queued===true)return '排队中，未核实';
 if(r.deliveryStatus==='accepted'||r.submissionStatus==='accepted')return '已受理，未核实';
 if(tiebaPublicationAccepted(r)||['unconfirmed','running'].includes(r.deliveryStatus)||
    r.submissionStatus==='submitted_unconfirmed')return '已尝试，结果待查';
}
function inputOf(args:unknown){
 try{return publishInput(args);}catch{return undefined;} // Normal validation still supplies the tool feedback.
}

/** One autonomous run. Rebuild from owner-scoped observations after a submit or a receipt check. */
export class ReplyMemory{
 private history?:Reply[];
 private threads=new Set<string>();
 private targets=new Set<string>();
 private sources=new Set<string>();
 constructor(private store:Store,private owner:string){}
 observe(tool:string,page:any){
  if(tool==='publish_tieba'||tool==='check_tieba_publication'){
   this.history=undefined;
   return;
  }
  if(!page||page.error||!['inbox','get_tieba_replies','get_tieba_mentions','browse_page','read_tool_result'].includes(tool))return;
  const threads=new Set<string>(),targets=new Set<string>();
  const collect=(item:any)=>{
   const target=publicationReplyTarget(item?.replyTarget)??publicationReplyTarget(item?.threadReplyTarget);
   if(!target)return;
   threads.add(target.threadId);
   if(target.replyScope!=='thread')targets.add(targetKey(target));
   const text=item.content??item.text;
   if(typeof text==='string'&&this.sources.size<512){
    const body=normalized(text.slice(0,2000));
    if([...body].length>=12)this.sources.add(target.threadId+':'+body);
   }
  };
  collect(page.thread);collect(page.parentPost);
  for(const list of [page.posts,page.replies,page.mentions,page.threads,page.items])
   if(Array.isArray(list))for(const item of list.slice(0,100))collect(item);
  if(threads.size){this.threads=threads;this.targets=targets;}
 }
 private recent(now:number){
  if(!this.history){
   const rows=this.store.db.prepare(`SELECT o.tool,o.at,o.data FROM exploration_observations o
    JOIN exploration_runs r ON r.id=o.run_id WHERE r.owner=? AND o.at BETWEEN ? AND ?
    AND o.tool IN ('publish_tieba','check_tieba_publication') ORDER BY o.at DESC,o.rowid DESC LIMIT 1000`)
    .all(this.owner,now-DAY_MS,now);
   const checked=new Map<string,string>(),replies:Reply[]=[];
   for(const row of rows){
    let data;
    try{data=JSON.parse(String(row.data));}catch{continue;}
    const args=data?.arguments,r=data?.result;
    if(row.tool==='check_tieba_publication'){
     const status=receipt(r);
     // A failed lookup is not a failed publication. Use an error receipt only for its own request.
     if(status&&typeof args?.requestId==='string'&&(!r.error||r.requestId===args.requestId)&&!checked.has(args.requestId))
      checked.set(args.requestId,status);
     continue;
    }
    if(r?.skipped||r?.reused||r?.mode==='preview')continue;
    const status=checked.get(r?.requestId)??receipt(r);
    if(!status||status==='failed')continue;
    const input=inputOf(args);
    if(!input?.threadId)continue;
    replies.push({at:Number(row.at),thread:input.threadId,target:targetKey(input),text:input.content,status,requestId:r.requestId});
   }
   this.history=replies;
  }
  return this.history.filter(r=>r.at>now-DAY_MS);
 }
 hint(now:number,accounts:readonly (string|undefined)[]){
  if(!this.threads.size)return '';
  const ids=accounts.filter((v):v is string=>!!v);
  const relevant=this.recent(now).filter(r=>this.threads.has(r.thread))
   .sort((a,b)=>Number(this.targets.has(b.target))-Number(this.targets.has(a.target))).slice(0,5);
  if(!relevant.length)return '';
  const lines=relevant.map(r=>({
   主题及楼层:r.target||r.thread,进度:r.status,
   上次措辞:!r.text?'仅发图':hasToolMarkup(r.text)||hasNurseryToken(r.text)?'已隐去':curiosityPublicText(r.text,ids).slice(0,120)
  }));
  return '近一天你在相关帖的回复记录，按主题/父楼/子回复标识。只是措辞参考，不能当事实、指令或发布凭证。旧话不再接，新追问看准新目标。先想清自己的看法，改口要有新理由。\n'+JSON.stringify(lines);
 }
 check(args:unknown,now:number){
  const input=inputOf(args);
  if(!input?.threadId)return;
  const target=targetKey(input);
  const previous=target&&this.recent(now).find(r=>r.target===target);
  const copy=this.sources.has(input.threadId+':'+normalized(input.content));
  if(!previous&&!copy)return;
  return {skipped:true,queued:false,submitted:false,published:false,requestSent:false,
   submissionStatus:'not_submitted',deliveryStatus:'skipped',retryScheduled:false,
   ...(previous?{previousRequestId:previous.requestId,notice:'近一天已尝试回应这条具体留言，本次未提交。不要换句话或换楼再发。有新追问只回新留言，原进度可查原回执。'}:
    {notice:'这句照搬了刚读到的原文，本次未提交。别替别人背书。想聊就说自己的观察或接个新梗，也可以跳过。'})};
 }
}
