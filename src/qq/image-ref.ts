import {diagnosticSafe} from '../diagnostics.js';

export type ImageRefCandidate={id:string;ref?:string;label?:string};
export type ImageRefSuggestion={id:string;ref?:string;label?:string};
export const imageRefHint='可使用完整 ID、短号 ref（M12、G8、A1、character），或至少 8 位且唯一的 ID 前缀；抄错时请从 didYouMean 重新选择，不自动替换。';
const shortRef=(prefix:string,n:number)=>{if(!Number.isSafeInteger(n)||n<1)throw new RangeError('INVALID_IMAGE_REF');return prefix+n;};
export const mediaShortRef=(rowid:number)=>shortRef('M',rowid);
export const generatedShortRef=(rowid:number)=>shortRef('G',rowid);
export const assetShortRef=(index1Based:number)=>shortRef('A',index1Based);
const category=(id:string)=>/^(media|generated|asset)-/i.exec(id)?.[1].toLowerCase()??(/^m\d+$/i.test(id)?'media':/^g\d+$/i.test(id)?'generated':/^a\d+$/i.test(id)?'asset':undefined);
const suffix=(id:string)=>id.replace(/^(?:media|generated|asset)-/i,'');
/** Banded edit distance. Long IDs differing by more than three characters
 * never allocate a full quadratic matrix or become an implicit selection. */
function distance(a:string,b:string,limit=3){
 if(Math.abs(a.length-b.length)>limit)return limit+1;
 let previous=Array.from({length:b.length+1},(_,i)=>i);
 for(let i=1;i<=a.length;i++){
  const next=new Array<number>(b.length+1).fill(limit+1);next[0]=i;let best=limit+1;
  for(let j=Math.max(1,i-limit);j<=Math.min(b.length,i+limit);j++){
   next[j]=Math.min(previous[j]+1,next[j-1]+1,previous[j-1]+Number(a[i-1]!==b[j-1]));best=Math.min(best,next[j]);
  }
  if(best>limit)return limit+1;previous=next;
 }
 return previous[b.length];
}
const safeLabel=(value:string)=>String(diagnosticSafe(value))
 .replace(/https?:\/\/[^\s<>"']+/gi,raw=>{try{const url=new URL(raw);url.username='';url.password='';url.search='';url.hash='';return url.href;}catch{return '[链接省略]';}})
 .replace(/((?:token|rkey|skey|p_skey)\s*[:=]\s*)[^\s,;&]+/gi,'$1[凭据省略]')
 .replace(/(?:(?<!\w)[a-z]:[\\/]|(?<![:/\w])\/(?:home|srv|root|tmp|var|etc)\/)[^\s"'<>]+/gi,'[路径省略]')
 .replace(/[\u0000-\u001f\u007f]/g,' ').slice(0,80);
export function imageRefSuggestions(value:unknown):ImageRefSuggestion[]{
 if(!Array.isArray(value))return [];
 return value.slice(0,4).flatMap(row=>{
  if(!row||typeof row.id!=='string'||!row.id||row.id.length>180||!/^[a-z0-9-]+$/i.test(row.id))return [];
  const ref=typeof row.ref==='string'&&/^(?:[mga][1-9]\d*|character)$/i.test(row.ref)?row.ref:undefined;
  return [{id:String(diagnosticSafe(row.id)).slice(0,180),...(ref?{ref}:{}),...(typeof row.label==='string'?{label:safeLabel(row.label)}:{})}];
 });
}
/** Candidates are supplied by the already authorized conversation catalog. */
export function resolveImageRef<T extends ImageRefCandidate>(input:string,candidates:readonly T[]):
 {ok:true;id:string;candidate:T}|{ok:false;ambiguous:boolean;didYouMean:ImageRefSuggestion[]}{
 if(!input||input.length>180)return {ok:false,ambiguous:false,didYouMean:[]};
 const rows=[...new Map(candidates.map(row=>[row.id,row])).values()];
 const exact=rows.find(row=>row.id===input);if(exact)return {ok:true,id:exact.id,candidate:exact};
 const lower=input.toLowerCase(),refs=/^(?:[mga][1-9]\d*|character)$/i.test(input)?rows.filter(row=>(row.ref??(row.id==='character'?'character':undefined))?.toLowerCase()===lower):[];
 if(refs.length===1)return {ok:true,id:refs[0].id,candidate:refs[0]};
 const group=category(input),typed=/^(media|generated|asset)-([a-f0-9][a-f0-9-]{7,})$/i.exec(input);
 const prefix=typed?.[2]??(/^[a-f0-9][a-f0-9-]{7,}$/i.test(input)?input:undefined);
 const matches=prefix?rows.filter(row=>(typed?category(row.id)===group:['media','generated','asset'].includes(category(row.id)??''))&&suffix(row.id).toLowerCase().startsWith(prefix.toLowerCase())):[];
 if(matches.length===1)return {ok:true,id:matches[0].id,candidate:matches[0]};
 const ambiguous=refs.length>1||matches.length>1,preferred=refs.length>1?refs:matches;
 const nearby=rows.filter(row=>!group||category(row.id)===group).map(row=>({row,distance:Math.min(distance(lower,row.id.toLowerCase()),
  row.ref?distance(lower,row.ref.toLowerCase()):4,!group&&/^[a-f0-9-]+$/i.test(input)?distance(lower,suffix(row.id).toLowerCase()):4)}))
  .filter(item=>item.distance<=3).sort((a,b)=>a.distance-b.distance||a.row.id.localeCompare(b.row.id)).map(item=>item.row);
 return {ok:false,ambiguous,didYouMean:imageRefSuggestions([...new Map([...preferred,...nearby].map(row=>[row.id,row])).values()].slice(0,3))};
}
/** The trusted broker checks uniqueness; the client verifies the returned
 * descriptor still matches the exact ref/prefix that it requested. */
export function matchesResolvedImageRef(requested:string,candidate:ImageRefCandidate){
 return !!candidate&&typeof candidate.id==='string'&&(candidate.ref===undefined||typeof candidate.ref==='string')&&resolveImageRef(requested,[candidate]).ok;
}
