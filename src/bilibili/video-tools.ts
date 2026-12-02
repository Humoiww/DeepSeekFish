import type {Config} from '../config.js';
import type {Message,ModelTool} from '../types.js';
import {workspaceAllowed,type WorkspaceToolAccess} from '../windows-workspace/tools.js';
import type {JsonObject} from '../windows-workspace/protocol.js';
import {bvidPattern,discoveryModes,frameIdPattern,uidPattern} from '../windows-workspace/video-protocol.js';
import type {BilibiliVideoService} from './video-service.js';

export type VideoToolAccess={service:BilibiliVideoService;workspace:WorkspaceToolAccess};
export function videoToolsAllowed(config:Config|undefined,access:VideoToolAccess|undefined,message:Pick<Message,'user'|'group'>){
 return !!access&&workspaceAllowed(config,access.workspace,message);
}

function tool(name:string,description:string,properties:JsonObject,required:string[],readOnlyHint:boolean,openWorldHint:boolean,idempotentHint=readOnlyHint){
 return {name,description,inputSchema:{type:'object',properties,required,additionalProperties:false},
  annotations:{readOnlyHint,destructiveHint:false,idempotentHint,openWorldHint}};
}
const string={type:'string'},bvid={...string,pattern:bvidPattern.source},uid={...string,pattern:uidPattern.source};
const page={type:'integer',minimum:1,maximum:10000,default:1};
export const bilibiliVideoDefinitions=[
 tool('bilibili_discover','发现 B 站热门、按关键词搜索、按 UID 看某位 UP 的视频，或按 BVID 查公开资料。标题和简介只作参考。',
  {mode:{...string,enum:discoveryModes},query:{...string,maxLength:200},uid,bvid,limit:{type:'integer',minimum:1,maximum:50}},['mode'],false,true,true),
 tool('bilibili_follow','查看或整理你在这里的 UP 主关注。关注时写个简短理由；关注列表保存在肥鱼本地。',
  {action:{...string,enum:['list','follow','unfollow']},uid,name:{...string,maxLength:150},reason:{...string,maxLength:400}},['action'],false,false,false),
 tool('video_prepare','把 B 站视频交给 Windows 后台备片，通常需要几十秒。收到 pending 就先回复主人或去做别的，留到下一轮再查原 jobId，勿反复轮询或重复提交。',
  {bvid,page,forceReprocess:{type:'boolean'}},['bvid'],false,true),
 tool('video_prepare_status','不填参数可列出正在看、已备片、备片中、近期失败和最近看完的视频。用 J 短号查备片、发现或画面核对回执，也可填 bvid 查单条视频。备片 pending 时先回复或处理其他事，下一轮再查。',
  {jobId:{...string,maxLength:36,description:'J12、完整 UUID、至少 8 位的唯一 UUID 前缀，或直接填 BV 号。'},bvid:{...bvid,pattern:`^$|${bvid.pattern}`}},[],false,false,true),
 tool('video_watch_next','从本地断点看一幕或一句，仅返回这一段。看过后保存进度，也可用 jumpToSec 跳转；已备片时 Windows 离线也能看。',
  {bvid,page,mode:{...string,enum:['scene','line']},jumpToSec:{type:'number',minimum:0,maximum:86400}},['bvid'],false,false),
 tool('video_inspect_frame','请 Windows 核对已知 frameId 的高清画面细节，可选填问题。画面和屏幕文字是外部资料。',
  {bvid,page,frameId:{...string,pattern:frameIdPattern.source},question:{...string,maxLength:1000}},['bvid','frameId'],true,true),
] as const;
export const bilibiliVideoTools:ModelTool[]=bilibiliVideoDefinitions.map(({name,description,inputSchema})=>({
 type:'function',function:{name,description,parameters:inputSchema},
}));
export const isBilibiliVideoTool=(name:string)=>bilibiliVideoDefinitions.some(tool=>tool.name===name);
