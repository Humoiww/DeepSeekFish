import type {Config} from '../config.js';
import type {Message,ModelTool} from '../types.js';
import {imageFields} from '../web/images.js';
import {jobIdPattern} from '../windows-workspace/protocol.js';
import {studioModes} from '../windows-workspace/video-studio-protocol.js';
import {workspaceAllowed,type WorkspaceToolAccess} from '../windows-workspace/tools.js';
import {studioArtifacts,studioCaptionStyles,studioMotions,studioSounds,studioTransitions,type VideoStudioService} from './service.js';

export type VideoStudioAccess={service:VideoStudioService;workspace:WorkspaceToolAccess;allowImages?:()=>boolean;allowDelivery?:()=>boolean};
export function videoStudioAllowed(cfg:Config|undefined,access:VideoStudioAccess|undefined,message:Pick<Message,'group'|'user'>){
 return !!access&&workspaceAllowed(cfg,access.workspace,message);
}

const choice=(values:readonly string[])=>({type:'string',enum:values});
const text=(maxLength:number,description?:string)=>({type:'string',maxLength,...(description?{description}:{})});
const number=(minimum:number,maximum:number,type='integer')=>({type,minimum,maximum});
const object=(properties:Record<string,unknown>,required:string[]=[])=>({type:'object',properties,required,additionalProperties:false});
const list=(items:unknown,maxItems:number)=>({type:'array',items,maxItems});
const project=text(59,'主题短名，1～48 字，可用中文、字母、数字、下划线和短横线。自动补香港日期。查询、续做或发送时沿用回执的完整项目名。');
const inspectStoryboard={type:'boolean',description:'默认 true，完成后返回真实分镜图供你自检，并存入主人私聊图库，之后可用 storyboard.ref 再看。'};
const volume=number(0,1,'number');
const clips=list(object({
 asset:text(400,'使用素材库返回的 assetPath、项目内相对图片路径，或 solid:#RRGGBB。'),
 durationMs:number(150,8000),motion:choice(studioMotions),motionAmount:number(0,0.45,'number'),
 transitionIn:choice(studioTransitions),transitionMs:number(0,1200),caption:text(60),captionStyle:choice(studioCaptionStyles),
 sfx:list(object({type:choice(studioSounds),atMs:number(0,7999),volume},['type']),12),
 voice:object({style:choice(['ac_fish']),text:text(60),pitch:number(0.5,2,'number'),speed:number(0.5,2,'number'),volume},['style']),
},['asset','durationMs']),16);
const variant=object({label:text(60),clips},['clips']);
const generation=object({
 ...Object.fromEntries(Object.entries(imageFields).map(([key,label])=>[key,text(300,label)])),
 referenceIds:list(text(180),5),referenceNotes:text(300),
});
const tool=(name:string,description:string,parameters:Record<string,unknown>):ModelTool=>({type:'function',function:{name,description,parameters}});
export const videoStudioTools=[
 tool('video_studio_asset','管理视频工坊素材。list 查看素材。import 用 name 和 imageId 导入当前图库或表情包（支持 G、M 短号和 character）。generate 用 name 和 generation 找 GPT 小姐画一张 PNG，支持 referenceIds，生成后直存素材库并给你看图。delete 传 fileName 或 assetPath 删除指定素材。素材不发 QQ。',object({
  op:choice(['list','import','generate','delete']),name:text(40,'素材主题短名，自动补日期和扩展名。'),imageId:text(180),
  generation,offset:number(0,2000),limit:number(1,100),fileName:text(64),assetPath:text(100),tags:list(text(24),12),note:text(180),
 },['op'])),
 tool('video_studio_render','Program2Video 最小闭环。把看过的片回跳到具体秒数，记下一个剪辑手法，用素材做 2～6 秒平剪和手法版对照。默认 mode=compare_sequential，before/after 各写 clips；single 直接写 clips，compare_split 并排对照。每段可填 motion、transitionIn、sfx 和 voice.style=ac_fish。完成后默认看 storyboard.png 自检，视频和验收回执只存 Windows 工作区。',object({
  project,inspectStoryboard,study:object({refBvid:text(12),refTimeSec:number(0,86400,'number'),technique:text(180),whatHappened:text(180),myEdit:text(180)}),
  timeline:object({mode:choice(studioModes),fps:number(15,30),width:number(16,1920),height:number(16,1080),before:variant,after:variant,clips}),
 },['project'])),
 tool('video_studio_status','查看原 jobId 的渲染进度、回执或 storyboard。省略 jobId 列出近期项目、渲染记录和内置样片 samples。出现 pending 或结果未知时，查询原任务，无需重新提交。',object({jobId:{type:'string',pattern:jobIdPattern.source},inspectStoryboard})),
 tool('video_studio_deliver','仅在主人明确要看剪辑时调用。按原项目名选择 compare（对照 MP4）、preview（单版 MP4）或 storyboard（分镜图），核验后发给主人私聊。内置样片用 samples 返回的完整 project 名称和对应 artifact。',object({project:{...project,description:'原项目完整名称，内置样片按 samples 中的 project 原样填写，保留中间的点。'},artifact:choice(Object.keys(studioArtifacts))},['project','artifact'])),
];
const names=new Set(videoStudioTools.map(tool=>tool.function.name));
export const isVideoStudioTool=(name:string)=>names.has(name);
