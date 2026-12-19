import {diagnosticSafe,ProviderError} from '../diagnostics.js';

export interface ImageRequestText {withoutReference?:boolean;referenceNotes?:string;context?:string}

export function safeImageText(text:string,maxLength:number):string{
 return String(diagnosticSafe(text))
  .replace(/\bfish_[A-Za-z0-9_-]{8,}/g,'[凭据省略]')
  .replace(/((?:token|authorization)\s*[:=]\s*["']?)[^"'\s,;<>]+/gi,'$1[凭据省略]')
  .replace(/(?:(?<!\w)[a-z]:[\\/]|(?<![:/\w])\/(?:home|srv|root|tmp|var|etc)\/)[^\s"'<>，。]+/gi,'[路径省略]')
  .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g,' ').trim().slice(0,maxLength).replace(/[\uD800-\uDBFF]$/,'');
}

export function optionalImageText(value:unknown,field:'referenceNotes'|'context'){
 const maxLength=field==='context'?600:300;
 if(value===undefined)return;
 if(typeof value!=='string'||value.length>maxLength){
  throw new ProviderError('INVALID_TOOL_ARGS',{field,reason:`请填写最多 ${maxLength} 字的文本，或省略此字段。`});
 }
 return safeImageText(value,maxLength)||undefined;
}

const referenceMention=/上一张|上张图|这张图|刚才那张|参考(?:原)?图|原图|原设定|设定图|设定集|\bcharacter\b|按这张|在这张[^。！？；\n]{0,60}基础|上一版|微调|重画[^。！？；\n]{0,40}部分|\b[GM]\d+\b|自画像|自拍|画(?:你|我)自己|画[^。！？；\n]{0,12}(?:鲸酱|大肥鱼(?!吧)|肥鱼本人)/i;
const noReference=/(?:不用|不必|无需|不需要|不要|别)(?:(?:再)?(?:使用|附上|带上|参考|用))?\s*(?:任何)?\s*(?:参考(?:原)?图|原图|原设定|设定图|设定集|上一张(?:图)?|上张图|这张图|刚才那张|上一版|character|\b[GM]\d+\b)|(?:不要|别|不用|无需|不必)参考(?:它|之前的图)?/gi;
const freshDrawing=/(?:从零|全新(?:创作|画)|不(?:参考|用|需要|要)(?:任何)?(?:参考(?:原)?图|上一张|原图|上一版)|(?:不用|无需|不要)参考)/;

function mentionsReference(text:string){
 return referenceMention.test(text.replace(noReference,''));
}

export function needsImageReference(request:string,plan:Partial<Record<'subject'|'scene'|'style'|'details',string>>,context?:string){
 if(mentionsReference(request)||[plan.subject,plan.scene,plan.style,plan.details].some(text=>typeof text==='string'&&mentionsReference(text)))return true;
 return !!context&&!freshDrawing.test(request)&&mentionsReference(context);
}

const drawingTopic=/画|生图|立绘|自拍|构图|配色|服装|换装|卫衣|兜帽|帽子|发箍|围裙|袖子|裙子|手指|发型/;
export const imageTopic=(text:string)=>drawingTopic.test(text)||mentionsReference(text);
