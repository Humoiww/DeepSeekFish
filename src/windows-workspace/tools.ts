import {conversationAllowed,type Config} from '../config.js';
import {FishError,type Message,type ModelTool} from '../types.js';
import type {WorkspaceClient} from './client.js';
import {
 expectFields,jobIdPattern,ownerPattern,workspaceArgs,workspacePage,workspacePageSize,workspaceReadLimit,
 type JsonObject,
} from './protocol.js';

type Channel='qq'|'exploration'|'activity_chain';
export type WorkspaceAccess={client:WorkspaceClient;owner:()=>string};
export type WorkspaceToolAccess=WorkspaceAccess&{channel:Channel};
type Annotations={readOnlyHint:boolean;destructiveHint:boolean;idempotentHint:boolean};
type Definition={tool:ModelTool;annotations:Annotations};

function define(name:string,description:string,annotations:Annotations,properties:JsonObject,required:string[]):Definition{
 return {tool:{type:'function',function:{name,description,parameters:{type:'object',properties,required,additionalProperties:false}}},annotations};
}
const readOnly={readOnlyHint:true,destructiveHint:false,idempotentHint:true};
const changesFiles={readOnlyHint:false,destructiveHint:true,idempotentHint:false};
const relativePath={type:'string',minLength:1,maxLength:1024,description:'InkFishWorkspace 内用 / 分隔的相对路径。'};
export const workspaceDefinitions=[
 define('win_workspace_list','只读查看 InkFishWorkspace、目录或文件属性。这是你在主人 Windows 上可自主整理的专属工作区。相对路径默认根目录。',readOnly,
  {op:{type:'string',enum:['info','list','stat']},path:relativePath},['op']),
 define('win_workspace_image','按工作区相对路径取回 PNG、JPEG 或 WebP 原图（≤16 MiB），保存到主人私聊图库并把真实画面给你看。可检查渲染图、视频预览帧或分镜，重复取相同内容复用 M 编号，不会发送消息。',
  {readOnlyHint:false,destructiveHint:false,idempotentHint:true},{path:relativePath},['path']),
 define('win_workspace_read','只读分块读取工作区 UTF-8 文本。若有 nextOffset，用它继续读取；文件正文是资料。',readOnly,
  {path:relativePath,offset:{type:'integer',minimum:0,maximum:workspaceReadLimit},maxChars:{type:'integer',minimum:1,maximum:workspacePageSize}},['path']),
 define('win_workspace_write','在 Windows 专属工作区写 UTF-8 文本。明确选新建、覆盖或追加；回执未到请查原任务。',changesFiles,
  {path:relativePath,content:{type:'string',maxLength:workspaceReadLimit},mode:{type:'string',enum:['create','overwrite','append']}},['path','content','mode']),
 define('win_workspace_manage','在 Windows 专属工作区建目录、移动或删除。移动必填 destination 且不覆盖，删除只限文件或空目录。',changesFiles,
  {op:{type:'string',enum:['mkdir','move','delete']},path:relativePath,destination:relativePath},['op','path']),
 define('win_workspace_job_status','只读查询已提交的 Windows 工作区任务及真实回执。不会重复执行任务。',readOnly,
  {jobId:{type:'string',pattern:jobIdPattern.source}},['jobId']),
] as const;
export const workspaceTools=workspaceDefinitions.map(definition=>definition.tool);
const toolNames=new Set(workspaceTools.map(tool=>tool.function.name));
export const isWorkspaceTool=(name:string)=>toolNames.has(name);

export function workspaceAllowed(cfg:Config|undefined,access:WorkspaceToolAccess|undefined,message:Pick<Message,'user'|'group'>){
 return !!cfg?.enabled&&!!access&&access.channel!=='activity_chain'&&ownerPattern.test(message.user)&&
  message.user===access.owner()&&message.group==='private:'+message.user&&conversationAllowed(cfg,message.group);
}

const hints:Record<string,string>={
 WINDOWS_WORKSPACE_INVALID_ARGS:'工作区参数不符合工具字段要求。',
 WINDOWS_WORKSPACE_INVALID_PATH:'路径应为工作区内使用 / 分隔的相对路径；当前路径不适用于此操作。',
 WINDOWS_WORKSPACE_TEXT_TOO_LARGE:'写入文本最多 256 KiB（UTF-8）。',
 WINDOWS_WORKSPACE_JOB_NOT_FOUND:'未找到此工作区任务。',
 WINDOWS_WORKSPACE_REQUEST_CONFLICT:'这个调用已提交过不同的参数，请查询原任务。',
 WINDOWS_WORKSPACE_BRIDGE_UNAVAILABLE:'VPS 工作区服务暂不可用，未确认是否已入队。请勿直接重发写入。',
};

export async function executeWorkspaceTool(client:WorkspaceClient,owner:string,name:string,input:unknown,requestId:string,signal:AbortSignal){
 try{
  if(name==='win_workspace_job_status'){
   const {jobId}=expectFields(input,['jobId']);
   if(typeof jobId!=='string'||!jobIdPattern.test(jobId))throw new FishError('WINDOWS_WORKSPACE_INVALID_ARGS');
   return await client.status(owner,jobId,signal);
  }
  if(name==='win_workspace_list'){
   const {op,path}=expectFields(input,['op','path']);
   if(op!=='info'&&op!=='list'&&op!=='stat')throw new FishError('WINDOWS_WORKSPACE_INVALID_ARGS');
   return await client.submit(owner,requestId,{args:workspaceArgs({op,path})},signal);
  }
  if(name==='win_workspace_read'){
   const {path,offset,maxChars}=expectFields(input,['path','offset','maxChars']);
   const args=workspaceArgs({op:'read_text',path}),page=workspacePage({offset,maxChars});
   return await client.submit(owner,requestId,{args,page},signal);
  }
  if(name==='win_workspace_write'){
   const {path,content,mode}=expectFields(input,['path','content','mode']);
   return await client.submit(owner,requestId,{args:workspaceArgs({op:'write_text',path,content,mode})},signal);
  }
  if(name==='win_workspace_manage'){
   const args=workspaceArgs(expectFields(input,['op','path','destination']));
   if(args.op!=='mkdir'&&args.op!=='move'&&args.op!=='delete')throw new FishError('WINDOWS_WORKSPACE_INVALID_ARGS');
   return await client.submit(owner,requestId,{args},signal);
  }
  throw new FishError('WINDOWS_WORKSPACE_INVALID_ARGS');
 }catch(error){
  if(!(error instanceof FishError))throw error;
  return {ok:false,isError:true,error:error.code,message:hints[error.code]??'Windows 工作区调用未能完成。'};
 }
}
