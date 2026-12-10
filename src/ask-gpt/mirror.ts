import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {FishError} from '../types.js';

const directories=['src','docs','personas','prompts'];
const files=['README.md','package.json'];
const omitted=new Set(['runtime','config','deploy','node_modules','dist']);
const maxFile=512*1024;
const maxMirror=64*1024*1024;

export function sourcePath(value:unknown):value is string{
 if(typeof value!=='string'||value.length>240||/[%:?#\\\s\p{C}]/u.test(value))return false;
 const parts=value.split('/');
 if(parts.some(part=>!part||part.startsWith('.')||omitted.has(part.toLowerCase())))return false;
 return parts.length===1?files.includes(value):directories.includes(parts[0]);
}

function snapshot(root:string){
 const entries=new Map<string,Buffer>();
 let bytes=0;
 const read=(relative:string)=>{
  if(!sourcePath(relative)&&!directories.includes(relative))return;
  const file=path.join(root,relative),st=fs.lstatSync(file,{throwIfNoEntry:false});
  if(!st||st.isSymbolicLink()||fs.realpathSync(file)!==file)return;
  if(st.isDirectory()){
   if(files.includes(relative))return;
   for(const child of fs.readdirSync(file).sort())read(relative+'/'+child);
  }else if(st.isFile()&&st.nlink===1&&st.size<=maxFile&&sourcePath(relative)){
   const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
   try{
    const live=fs.fstatSync(fd);
    if(!live.isFile()||live.dev!==st.dev||live.ino!==st.ino||live.nlink!==1||live.size>maxFile||fs.realpathSync(file)!==file)return;
    const buffer=Buffer.alloc(live.size+1);
    const length=fs.readSync(fd,buffer,0,buffer.length,0);
    // Recheck because a working checkout may be updated during a request.
    const current=fs.fstatSync(fd);
    if(current.size!==live.size||current.mtimeMs!==live.mtimeMs||length!==live.size)
     throw new FishError('ASK_GPT_MIRROR_CHANGED');
    const value=buffer.subarray(0,length);
    bytes+=value.length;
    if(bytes>maxMirror||entries.size>=8192)throw new FishError('ASK_GPT_MIRROR_LIMIT');
    entries.set(relative,value);
   }finally{fs.closeSync(fd);}
  }
 };
 for(const name of [...directories,...files].sort())read(name);
 return entries;
}

function removeDirectory(target:string){
 const st=fs.lstatSync(target,{throwIfNoEntry:false});
 if(!st?.isDirectory())return;
 fs.chmodSync(target,0o700);
 for(const name of fs.readdirSync(target))removeDirectory(path.join(target,name));
 fs.rmSync(target,{recursive:true});
}

export function syncAskGptMirror(appRoot:string,destination:string){
 const root=fs.realpathSync(appRoot),base=path.resolve(destination);
 const inside=path.relative(root,base).split(path.sep)[0];
 if(root===base||directories.includes(inside)||files.includes(inside))throw new FishError('ASK_GPT_MIRROR_PATH_INVALID');
 const entries=snapshot(root);
 const hash=createHash('sha256');
 for(const [name,value] of entries)hash.update(name+'\0'+value.length+'\0').update(value);
 const revision=hash.digest('hex').slice(0,12);
 fs.mkdirSync(base,{recursive:true,mode:0o700});
 if(fs.realpathSync(base)!==base)throw new FishError('ASK_GPT_MIRROR_PATH_INVALID');
 const cwd=path.join(base,revision),existing=fs.lstatSync(cwd,{throwIfNoEntry:false});
 if(existing){
  if(!existing.isDirectory()||(existing.mode&0o222)!==0)throw new FishError('ASK_GPT_MIRROR_PATH_INVALID');
  return {cwd,revision,entries,copied:false};
 }
 const staging=path.join(base,'.stage-'+randomUUID());
 const dirs=new Set([staging]);
 fs.mkdirSync(staging,{mode:0o700});
 try{
  for(const [name,value] of entries){
   const file=path.join(staging,name),parent=path.dirname(file);
   fs.mkdirSync(parent,{recursive:true,mode:0o700});
   for(let dir=parent;dir!==staging;dir=path.dirname(dir))dirs.add(dir);
   fs.writeFileSync(file,value,{flag:'wx',mode:0o444});
   fs.chmodSync(file,0o444);
  }
  for(const dir of dirs)fs.chmodSync(dir,0o555);
  fs.renameSync(staging,cwd);
 }finally{removeDirectory(staging);}
 return {cwd,revision,entries,copied:true};
}

export function pruneAskGptMirrors(cwd:string){
 const base=path.dirname(cwd);
 for(const name of fs.readdirSync(base)){
  const dir=path.join(base,name);
  if(dir!==cwd&&/^[a-f0-9]{12}$/.test(name))removeDirectory(dir);
 }
}
