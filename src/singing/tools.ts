import type {Config} from '../config.js';
import type {Message,ModelTool} from '../types.js';
import {workspaceAllowed,type WorkspaceToolAccess} from '../windows-workspace/tools.js';
import type {SingingService} from './service.js';

export type SingingAccess={service:SingingService;workspace:WorkspaceToolAccess};
export const singingAllowed=(cfg:Config|undefined,access:SingingAccess|undefined,message:Pick<Message,'user'|'group'>)=>
 !!access&&workspaceAllowed(cfg,access.workspace,message);
const string=(maxLength:number)=>({type:'string',minLength:1,maxLength});
const reference={...string(36),description:'唱歌任务的 S 短号或 UUID。'};
const path={...string(1024),description:'InkFishWorkspace 内的相对音频路径，使用 / 分隔。'};
const title=string(200),lyrics=string(16000),engine={...string(80),description:'可省略，采用 Windows Worker 为当前模式选择的引擎。'};
const autoSend={type:'boolean',default:true,description:'默认唱完并同步后自动发给主人。只想先生成素材，例如准备再翻唱，可填 false，稍后手动发送。'};
const pending='异步提交后先回复或做别的事。唱完会按 autoSend 发给主人，不要在同一回合反复查 sing_status。';
const tool=(name:string,description:string,properties:Record<string,unknown>,required:string[]):ModelTool=>({
 type:'function',function:{name,description,parameters:{type:'object',properties,required,additionalProperties:false}},
});
export const singingTools=[
 tool('sing_original','用自写歌词生成一首原唱。'+pending,
  {title,lyrics,style:string(2000),durationSec:{type:'number',minimum:10,maximum:240},engine,refAudioPath:path,seed:{type:'integer'},autoSend},['title','lyrics']),
 tool('sing_cover','用已有歌曲或工作区音频做翻唱。sourceSongId 和 sourceAudioPath 必须二选一。'+pending,
  {title,sourceSongId:reference,sourceAudioPath:path,refAudioPath:path,engine,lyrics,pitchShift:{type:'number',minimum:-12,maximum:12},separateVocals:{type:'boolean'},autoSend},['title']),
 tool('sing_status','按 S 短号或 UUID 查看唱歌及投递回执，省略 songId 查看近期任务。处理中的同一首歌和全待处理总览在同一回合只查一次。',{songId:reference},[]),
 tool('send_song','把 ready 的歌曲发给主人。auto 优先发语音条，语音不支持或明确被拒绝时用 MP3 文件。也可指定 voice 或 file。结果未确认时请查询原回执，勿重发。',
  {songId:reference,delivery:{type:'string',enum:['auto','voice','file'],default:'auto'}},['songId']),
];
export const isSingingTool=(name:string)=>singingTools.some(tool=>tool.function.name===name);
