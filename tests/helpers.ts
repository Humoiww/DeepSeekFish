import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { prepare, defaults, type Config } from '../src/config.js';
import { Store } from '../src/storage/db.js';
import { Ledger } from '../src/budget/ledger.js';
const fixtureBase=os.tmpdir();
export function fixture(overrides:Partial<Config>={}){
  const root=fs.mkdtempSync(path.join(fixtureBase,'fish-case-'));
  const envKeys=['TMPDIR','TMP','TEMP','XDG_CACHE_HOME'];
  const previousEnv=envKeys.map(key=>[key,process.env[key]] as const);
  const previousUmask=process.umask();
  prepare(root);
  let cfg:Config={...defaults,groups:['g','g2'],admins:['admin'],quietHours:[0,0],...overrides};
  const store=new Store(root),ledger=new Ledger(store,()=>cfg);
  return {root,store,ledger,cfg:()=>cfg,set:(c:Partial<Config>)=>{cfg={...cfg,...c};},cleanup:()=>{
    store.close();
    for(const [key,value] of previousEnv){
      if(value===undefined)delete process.env[key];
      else process.env[key]=value;
    }
    if(process.platform!=='win32')process.umask(previousUmask);
    fs.rmSync(root,{recursive:true,force:true});
  }};
}
