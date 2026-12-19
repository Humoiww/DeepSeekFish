import {gifParameters} from '../image/options.js';
import {MAX_IMAGE_REFERENCES} from '../image/limits.js';
import type { ModelTool } from '../types.js';
import { imageFields } from '../web/images.js';
import { knowledgeUpdateParameters } from '../memory/knowledge.js';
import {OUTBOUND_VOICE_HINT} from '../character.js';
import {imageRefHint} from './image-ref.js';

const remark={type:'string',description:'想顺口对朋友说的话，可省略。'+OUTBOUND_VOICE_HINT,maxLength:180};
export const sendQQMessage:ModelTool={type:'function',function:{
  name:'send_message',description:'给当前 QQ 私聊发一条你想先说或补充的话。可以连续调用，或发完接着用其他工具，无需等对方回话。想结束本次问答时用 reply，已经说完可以用 reply 的空文字收尾。',
  parameters:{type:'object',properties:{text:{type:'string',description:OUTBOUND_VOICE_HINT}},required:['text'],additionalProperties:false}
}};
export function qqChatTools(profile:boolean,image:boolean,qzone=false,channel:'qq'|'background'='qq'):ModelTool[]{
  const imageMessage=channel==='qq'?{messageToQQ:{type:'string',description:'可选。想在开画前直接对当前 QQ 聊天里的人说话时才填，文字会原样发送。给画师的要求写在画面字段里。'+OUTBOUND_VOICE_HINT,maxLength:180}}:{};
  return [
    {type:'function',function:{name:'reply',description:'发消息并结束这一轮。只发表情包或图片时，先调用 send_meme 或 send_image，再用 reply({text:""}) 收尾，空正文不会另发消息。memory 可同时后台保存你想长期记住的内容。',parameters:{type:'object',properties:{text:{type:'string',description:OUTBOUND_VOICE_HINT},keepImage:{type:'boolean',description:'本轮生成图只留在图库、暂不发给对方时填 true。'},memory:knowledgeUpdateParameters},required:['text'],additionalProperties:false}}},
    {type:'function',function:{name:'get_quota',description:channel==='qq'?'读取当前心情、耐力（companion）以及每日 API 费用额度和生图次数。':'读取每日 API 费用额度和生图次数。',parameters:{type:'object',properties:{},additionalProperties:false}}},
    ...(profile?[{type:'function' as const,function:{name:'get_person',description:'查看对方 QQ 头像和资料。',parameters:{type:'object',properties:{view:{type:'string',enum:['avatar','profile']},remark},required:['view'],additionalProperties:false}}}]:[]),
    ...(qzone?[{type:'function' as const,function:{name:'get_qzone',description:'看指定账号的QQ空间说说。target=self是你（肥鱼）自己的空间，speaker是当前说话人，其他人填QQ号；1最新、2上一条。结果和附件标明所属账号。',parameters:{type:'object',properties:{target:{type:'string',description:'self / speaker / 明确的QQ号'},index:{type:'integer',minimum:1,maximum:10000},count:{type:'integer',minimum:1,maximum:10},remark},required:['target','index','count'],additionalProperties:false}}}]:[]),
    ...(image?[{type:'function' as const,function:{name:'generate_image',description:'请 GPT 小姐画图，成图存入图库并返回 catalogId，QQ 聊天中用 send_image 发送。换装或改图时附上参考图，只写本次目标服装和要保留的特征，以参考图和最新定稿为准。画面字段至少填一项。',parameters:{type:'object',
      properties:{
        referenceIds:{type:'array',items:{type:'string'},maxItems:MAX_IMAGE_REFERENCES,description:'按顺序附上最多 5 张图库原图。改图填底图短号如 ["G79"]，画肥鱼本人填 ["character"]，无需参考时明确填 []。'+imageRefHint},
        withoutReference:{type:'boolean',description:'已确认从零画，不附任何参考图时填 true，配合 referenceIds=[]。'},
        referenceNotes:{type:'string',maxLength:300,description:'可选，按顺序写明参考图分工，例如第 1 张是底图，第 2 张参考脸和画风。'},
        ...Object.fromEntries(Object.entries(imageFields).map(([key,label])=>[key,{type:'string',description:label,maxLength:300}])),
        ...imageMessage,gif:gifParameters
      },
      anyOf:Object.keys(imageFields).map(key=>({required:[key]})),
      required:['referenceIds'],additionalProperties:false}}}]:[])
  ];
}
export function imageLibraryTools():ModelTool[]{return [
  {type:'function',function:{name:'send_image',description:'将下载图、参考图或生成图等图库图片发到当前对话。只发图时，QQ 对话中送达后用 reply({text:""}) 收尾。生成图重复调用查询已有送达结果，reused=true且submittedNow=false表示本次没有新发送。未确认的发送不重复投递。',parameters:{type:'object',properties:{imageId:{type:'string',description:'download_image/list_images/view_images返回的ID或生成图catalogId'+imageRefHint}},required:['imageId'],additionalProperties:false}}},
  {type:'function',function:{name:'list_images',description:'图库：设定图、收到的图片/空间配图/头像、收藏表情、生成图、网页下载图。找旧图用 query 输入完整特征（含作者、动作、项目），找龙姐成品或视频分镜可选 workspace。fallback=true 是近似候选，缺失的特征可用 view_images 看图核对。生成图按新到旧排列，position=1 是最新；可收藏或交给GPT。',parameters:{type:'object',properties:{source:{type:'string',enum:['all','character','qzone','avatar','generated','received','collected','web','workspace']},query:{type:'string',minLength:1,maxLength:300},offset:{type:'integer',minimum:0,maximum:1000}},additionalProperties:false}}},
  {type:'function',function:{name:'view_images',description:'查看所选ID的原图，可作为GPT生图参考。'+imageRefHint,parameters:{type:'object',properties:{imageIds:{type:'array',items:{type:'string'},minItems:1,maxItems:3}},required:['imageIds'],additionalProperties:false}}}
];}
export function fileTools():ModelTool[]{return [
 {type:'function',function:{name:'list_files',description:'查找当前对话可发送的文件，例如已备好的倒计时视频、图库原图或开发产物。用结果中的ID发送所选文件。',parameters:{type:'object',properties:{offset:{type:'integer',minimum:0,maximum:10000}},additionalProperties:false}}},
 {type:'function',function:{name:'send_file',description:'将已有文件（包括MP4视频）作为QQ附件原样发送。fileId取自list_files或图库。以送达回执为准。'+imageRefHint,parameters:{type:'object',properties:{fileId:{type:'string'}},required:['fileId'],additionalProperties:false}}}
];}
