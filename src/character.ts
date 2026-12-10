import fs from 'node:fs';
import { createHash,randomInt,randomUUID } from 'node:crypto';
import { FishError } from './types.js';
import { projectRoot } from './config.js';
import { safePath,makeDir,writePrivate } from './paths.js';

export const CHARACTER_REFERENCE='runtime/character/whalechan-reference.png';
export const BUNDLED_CHARACTER_REFERENCE='assets/character/whalechan-reference.png';
export const CHARACTER_IMAGE_GUIDANCE=[
  '保留鲸酱（肥鱼）的身份特征：深蓝渐变亮蓝的长发、头顶前弯的呆毛、蓝眼、带白斑的蓝白鲸鳍耳、鳍耳下缘的墨滴耳坠和侧边的蓝色鳞片发夹。只画鲸鳍耳，不补人耳或猫耳。蓝色鲸尾随构图自然露出，半身像可将尾巴留在画外。',
  '体型比例、画风、服装和构图以本次要求及其他参考图为准。未指定服装时可自然参考设定图。改图底图与角色设定图同时出现时，底图提供要沿用的画面，设定图提供角色身份，具体分工以本次要求为准。',
  '普通单幅图只从设定图提取角色特征，无需复刻横版三视图、多视角、细节栏和排版。画背面或全身且穿日常卫衣时，粗大的蓝色鲸尾从衣摆下沿自然伸出，衣料保持完整。衣服上不加名字文字。',
].join('\n');
const CHAT_IMAGE_PERMISSIONS='当前渠道无生图工具或未获授权时，只能说明限制并整理描述，不能声称已经生成，也不能自行调用付费服务。';
// Recognize previous bundled defaults without treating edited prompts as defaults.
const legacyImageGuidanceHashes=new Set([
  'a4e020c768e2553afd8269f9c19b2ef9e770306c6f1f49ea494ea491b0dae847',
  '61fe756aaaded866ded2221c49f43e41d5b532cf57330bff2c80bd5778fbffab',
]);
export const DEFAULT_CODEX_VISION_PROMPT=`请用自然准确的中文逐图描述你看到的画面，帮聊天助手真正看懂这张图。
每张图请按顺序说清：
1. 图片类型：先明确判断这是【表情包/梗图】还是【普通图片】（如插画、游戏截图、聊天截图、照片、动漫截帧等）；不要只看发送入口，要按画面本身判断。
2. 主体与角色/IP：积极辨认动漫、游戏、宝可梦、二次元角色、常见 IP、动物和标志性道具；特征明显就直接说出角色/作品/物品名，有七八分把握可写“疑似/很像 XXX”，尽量给出具体称呼而不是空泛代称。
3. 画面动作、表情与文字/梗点：完整抄出图中可见文字（含特殊符号、豆腐块乱码 □□□、颜文字等）；如果是表情包或玩梗图，直接点破它表达的情绪、吐槽点或字体故障/谐音等玩梗含义。
4. 场景与关键细节：简洁补充构图、背景和关键物件；单张静态图直接描述画面即可。若是多帧拼图动图，说明从左到右、从上到下的动作变化。`;
export const OUTBOUND_VOICE_HINT='对外发言像平时聊天一样，用短句大白话，自称本鱼，合适时自然带个颜文字。回帖尽量一两句、50 字内。别被对方的文艺或反思语气带偏，别写多段小作文、「A是X，B才是Y」式格言或破折号升华，也别夹生英文词。';
export const INNER_VOICE_HINT='用大肥鱼本人的日常口吻和内心独白来写（简短自然、自称本鱼、可带颜文字），不要写成冷冰冰的工单、汇报或技术流水账；事实、链接和关键信息照常准确保留。';
export interface PersonaBlock {title:string;text:string;kind?:'kaomoji'}
export interface PersonaConfig {
  blocks:PersonaBlock[];appearance:string;voiceExamples?:string;
  codexVisionPrompt?:string;codexImageGuidance?:string;
}
export const codexPromptDefaults={codexVisionPrompt:DEFAULT_CODEX_VISION_PROMPT,codexImageGuidance:CHARACTER_IMAGE_GUIDANCE} as const;
const codexFields=['codexVisionPrompt','codexImageGuidance'] as const;
const override='runtime/data/persona.json';
const kaomojiBlock={kind:'kaomoji',title:'颜文字范例',text:''} as const;
let kaomojiCategories: {label:string;entries:string[]}[]|undefined;
const kaomojiLibrary=()=>kaomojiCategories??=Object.values(JSON.parse(fs.readFileSync(safePath(projectRoot(),'assets/kaomoji/emotions.json'),'utf8')));
let kaomojiLexicon:RegExp|undefined;

/** Expression data only: ignore quoted code, links, identifiers and prose parentheses. */
export function extractKaomoji(text:string):string[]{
  let clean=text.slice(0,24000).replace(/```[\s\S]*?(?:```|(?![\s\S]))|~~~[\s\S]*?(?:~~~|(?![\s\S]))|<code\b[^>]*>[\s\S]*?<\/code>|(?:https?|ftp):\/\/(?:\([^()\r\n\s]*\)|[^\s<>])+|www\.(?:\([^()\r\n\s]*\)|[^\s<>])+|^(?: {4}|\t).*$/gimu,match=>' '.repeat(match.length));
  const masked=clean.split('');
  for(let i=0;i<clean.length;i++)if(clean[i]==='`'){
    // A backtick may be part of a face, as in (´Д` ), rather than Markdown.
    if(/[（(][^()（）\r\n\p{Script=Han}]{0,40}$/u.test(clean.slice(Math.max(0,i-40),i)))continue;
    const end=clean.indexOf('`',i+1);if(end<0||clean.slice(i,end).includes('\n'))continue;
    for(let j=i;j<=end;j++)masked[j]=' ';i=end;
  }
  clean=masked.join('');
  kaomojiLexicon??=new RegExp([...new Set(kaomojiLibrary().flatMap(c=>c.entries))].sort((a,b)=>b.length-a.length).map(value=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('|'),'gu');
  const spans:{at:number;value:string}[]=[];
  const add=(at:number,value:string)=>{
    if(/[\u0000-\u001f\u007f]/u.test(value))return;
    if(/^[（(][\p{Script=Han}\s]+[)）]$/u.test(value))return;
    if(/[a-z0-9_]$/i.test(clean.slice(Math.max(0,at-1),at))&&/^[a-z0-9_(（]/i.test(value))return;
    if(/[a-z0-9_]$/i.test(value)&&/^[a-z0-9_]/i.test(clean.slice(at+value.length,at+value.length+1)))return;
    if(!/[_^:;><\p{L}\p{N}\p{S}\p{M}]/u.test(value))return;
    spans.push({at,value});
  };
  for(const match of clean.matchAll(kaomojiLexicon))add(match.index,match[0]);
  // Arms may extend beyond the face, e.g. ∠( ᐛ 」∠)＿. Library matches
  // cover the many unbalanced/short ASCII variants; this handles new faces.
  const faces=/[∠ヽノヾ乁٩୧ฅつづლᕕᕗԅ⊂⊃╭╰╮╯Σ]{0,5}[（(][^()（）\r\n]{2,40}[)）][＿_ノヽヾつづ⊂⊃╭╰╮╯ง۶૭ᕗᕤ]{0,5}|ʕ[^ʕʔ\r\n]{2,32}ʔ/gu;
  for(const match of clean.matchAll(faces)){
    const value=match[0],body=value.replace(/[益口皿人艸]/gu,'');
    if(/\p{Script=Han}|https?:|www\.|=>|==|&&|\|\||[a-z0-9]\s*[-+*\/^=]\s*[a-z0-9]/iu.test(body))continue;
    if([...body.matchAll(/[a-z]+/giu)].some(word=>!/^[oOqQtTpPuUwWvVxXyYcCdD]+$/.test(word[0])))continue;
    if(!/[ωᴥᐛᴖʖಠಥᗒᗣᵕᴗ◕◉◠≧≦•꒪ʘᆺдД∀▽﹏‿︿╯╰╥TQ_^><\p{M}]/u.test(body))continue;
    add(match.index,value);
  }
  const result:string[]=[],seen=new Set<string>();let end=-1;
  for(const {at,value} of spans.sort((a,b)=>a.at-b.at||b.value.length-a.value.length)){
    if(at<end)continue;end=at+value.length;
    if(!seen.has(value)){seen.add(value);result.push(value);}
  }
  return result;
}

function withKaomojiBlock(blocks:PersonaBlock[]):PersonaBlock[]{
  if(blocks.some(block=>block.kind==='kaomoji'))return blocks;
  const after=blocks.findIndex(block=>block.title==='相处方式');
  return blocks.toSpliced(after<0?blocks.length:after+1,0,{...kaomojiBlock});
}

function kaomojiPrompt(excludeKaomoji:Iterable<string>=[]):string{
  const excluded=new Set(excludeKaomoji);
  const examples=kaomojiLibrary().map(({label,entries})=>{
    const available=entries.filter(value=>!excluded.has(value)),pool=available.length?available:entries;
    const first=pool[randomInt(pool.length)];
    const others=(available.length>1?available:entries).filter(value=>value!==first);
    return `${label}：${first}　｜　${others[randomInt(others.length)]}`;
  });
  return ['颜文字范例（需要时参考）：',...examples].join('\n');
}

function bundled(root:string):PersonaConfig&{voiceExamples:string}{
  const base=fs.existsSync(safePath(root,'personas/active.json'))?root:projectRoot();
  const active=JSON.parse(fs.readFileSync(safePath(base,'personas/active.json'),'utf8'));
  if(typeof active.id!=='string'||!/^[a-z0-9-]{1,40}$/.test(active.id))throw new FishError('PERSONA_INVALID');
  const dir='personas/'+active.id+'/';
  const text=fs.readFileSync(safePath(base,dir+'prompt.md'),'utf8').trim();
  const sentences=text.match(/[^。]+。?/g)??[text];
  const blocks=sentences.length===3?sentences.map((text,i)=>({title:['身份','性格','相处方式'][i],text})):[{title:'人格',text}];
  return {blocks:withKaomojiBlock(blocks),appearance:fs.readFileSync(safePath(base,dir+'appearance.txt'),'utf8').trim(),voiceExamples:''};
}
function validate(value:any):PersonaConfig&{voiceExamples:string}{
  if(!value||!Array.isArray(value.blocks)||value.blocks.length<1||value.blocks.length>21||
    value.blocks.some((b:any)=>!b||(b.kind!==undefined&&b.kind!=='kaomoji')||typeof b.title!=='string'||!b.title.trim()||b.title.length>60||typeof b.text!=='string'||b.text.length>8000)||
    typeof value.appearance!=='string'||value.appearance.length>4000||
    value.voiceExamples!==undefined&&(typeof value.voiceExamples!=='string'||value.voiceExamples.length>4000)||
    codexFields.some(key=>value[key]!==undefined&&(typeof value[key]!=='string'||value[key].length>4000)))
    throw new FishError('PERSONA_INVALID');
  const blocks:PersonaBlock[]=value.blocks.map((b:PersonaBlock)=>b.kind==='kaomoji'?{...kaomojiBlock}:{title:b.title.trim(),text:b.text});
  const editable=blocks.filter(block=>!block.kind);
  if(editable.length>20||blocks.length-editable.length>1||Buffer.byteLength(JSON.stringify({blocks:editable,appearance:value.appearance}))>24576)
    throw new FishError('PERSONA_INVALID');
  if(!editable.some(block=>block.text.trim()))throw new FishError('PERSONA_EMPTY');
  const appearance=value.appearance.replaceAll('粗大的蓝色鲸尾从背后包边的圆形尾巴洞伸出。','粗大的蓝色鲸尾从卫衣下沿自然伸出，衣料保持完整。');
  const config:PersonaConfig&{voiceExamples:string}={blocks:withKaomojiBlock(blocks),appearance,voiceExamples:value.voiceExamples??''};
  for(const key of codexFields){
    const text=value[key] as string|undefined;
    if(!text?.trim()||text===codexPromptDefaults[key])continue;
    if(key==='codexImageGuidance'&&legacyImageGuidanceHashes.has(createHash('sha256').update(text.trim().replace(/\r\n/g,'\n')).digest('hex')))continue;
    config[key]=text;
  }
  return config;
}
function readPersona(root:string){
  const file=safePath(root,override),custom=fs.existsSync(file);
  const config=custom?validate(JSON.parse(fs.readFileSync(file,'utf8'))):bundled(root);
  return {...config,custom,revision:createHash('sha256').update(JSON.stringify(config)).digest('hex')};
}
export function personaSettings(root=projectRoot()){
  const current=readPersona(root);
  return {...current,codexVisionPrompt:current.codexVisionPrompt??DEFAULT_CODEX_VISION_PROMPT,
    codexImageGuidance:current.codexImageGuidance??CHARACTER_IMAGE_GUIDANCE};
}
export function savePersona(root:string,input:unknown){
  const value=input as any,config=validate(value),current=readPersona(root);
  if(value.revision!==current.revision)throw new FishError('PERSONA_CHANGED_RELOAD');
  if(value.voiceExamples===undefined)config.voiceExamples=current.voiceExamples;
  for(const key of codexFields){
    if(value[key]===undefined&&current[key]!==undefined)config[key]=current[key];
  }
  makeDir(root,'runtime/data');const tmp=override+'.'+randomUUID()+'.tmp';
  try{writePrivate(root,tmp,JSON.stringify(config,null,2)+'\n');fs.renameSync(safePath(root,tmp),safePath(root,override));}
  finally{fs.rmSync(safePath(root,tmp),{force:true});}
  return personaSettings(root);
}
export const personalityPrompt=(root=projectRoot(),options?:{excludeKaomoji?:Iterable<string>}):string=>personaSettings(root).blocks
  .map(block=>block.kind==='kaomoji'?kaomojiPrompt(options?.excludeKaomoji):block.text.trim()).filter(Boolean).join('\n');
const staticText=({blocks}:PersonaConfig)=>blocks.filter(block=>block.kind!=='kaomoji')
  .map(block=>block.text.trim()).filter(Boolean).join('\n');
function voiceText({voiceExamples}:PersonaConfig){
  const text=voiceExamples?.trim();
  return text?'发言与内心独白口吻示例（对外发言、自我思考和记笔记时参考自己的口吻，别被贴吧、新闻或网页的书面语气带偏）：\n'+text:'';
}
export const staticPersonalityPrompt=(root=projectRoot()):string=>staticText(personaSettings(root));
export const voiceExamplesPrompt=(root=projectRoot()):string=>voiceText(personaSettings(root));
export function personalityPrefix(root:string,...context:string[]):string{
  const config=personaSettings(root);
  return [staticText(config),voiceText(config),...context].filter(Boolean).join('\n');
}
export const appearancePrompt=(root=projectRoot()):string=>personaSettings(root).appearance.trim();
export const codexVisionPrompt=(root=projectRoot()):string=>personaSettings(root).codexVisionPrompt;
export const codexImageGuidance=(root=projectRoot()):string=>personaSettings(root).codexImageGuidance;
// Compatibility export for callers that only need the bundled default.
export const CHARACTER_APPEARANCE=bundled(projectRoot()).appearance;
export const characterPrompt=(root=projectRoot(),personality=personalityPrompt(root)):string=>
  [personality,appearancePrompt(root),CHAT_IMAGE_PERMISSIONS].filter(Boolean).join('\n');
