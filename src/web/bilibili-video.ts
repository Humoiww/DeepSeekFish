import {randomUUID} from 'node:crypto';
import {BilibiliVideoService} from '../bilibili/video-service.js';
import {BilibiliVideoStore,videoDefaults} from '../bilibili/video-store.js';
import type {Store} from '../storage/db.js';
import {FishError} from '../types.js';
import {expectFields,ownerPattern} from '../windows-workspace/protocol.js';
import {validVideoId,videoPage} from '../windows-workspace/video-protocol.js';
import type {PublicReader} from '../search/public-web.js';
import {defaultWindowsSocket,WindowsWorkspaceClient,type WindowsVideoClient} from '../windows-workspace/client.js';

function readOffset(params:URLSearchParams){
 const raw=params.get('offset')??'0',offset=Number(raw);
 if(!/^\d{1,9}$/.test(raw)||!Number.isSafeInteger(offset))throw new FishError('BILIBILI_VIDEO_QUERY_INVALID');
 return offset;
}
export function bilibiliVideoPanel(store:Store,owner:()=>string,mock:boolean,reader:PublicReader,client?:WindowsVideoClient){
 const data=new BilibiliVideoStore(store);
 const service=new BilibiliVideoService(data,client??(mock?undefined:new WindowsWorkspaceClient(process.env.FISH_WINDOWS_WORKSPACE_SOCKET||defaultWindowsSocket)),reader);
 const query=(params:URLSearchParams,allowed:string[])=>{
  for(const key of params.keys())if(!allowed.includes(key)||params.getAll(key).length!==1)throw new FishError('BILIBILI_VIDEO_QUERY_INVALID');
 };
 return {
  async overview(params:URLSearchParams){
   query(params,['offset']);
   const user=owner();
   return {...data.overview(user,readOffset(params)),windows:await service.bridge(AbortSignal.timeout(3200),user)};
  },
  timeline(params:URLSearchParams){
   query(params,['bvid','page','offset']);
   const bvid=params.get('bvid'),page=videoPage(Number(params.get('page')??1));
   if(!validVideoId(bvid))throw new FishError('BILIBILI_VIDEO_QUERY_INVALID');
   return data.timeline(owner(),bvid,page,readOffset(params));
  },
  settings:()=>({settings:data.settings(),defaults:videoDefaults}),
  save:(input:unknown)=>({ok:true,settings:data.save(input),defaults:videoDefaults}),
  action(name:'bilibili_follow'|'video_prepare',input:unknown){
   return service.execute(name,input,owner(),'owner',false,'video-web:'+randomUUID(),AbortSignal.timeout(4000));
  },
  async status(input:unknown){
   const {jobId,bvid}=expectFields(input,['jobId','bvid']);
   const user=owner();
   if(!ownerPattern.test(user))throw new FishError('BILIBILI_VIDEO_OWNER_REQUIRED');
   return service.status(user,jobId,AbortSignal.timeout(4000),bvid);
  },
 };
}
