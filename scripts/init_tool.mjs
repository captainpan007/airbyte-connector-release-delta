#!/usr/bin/env node
import {readFile,writeFile,realpath,rename,unlink,lstat} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';

const usage='Usage: node scripts/init_tool.mjs <tool-name> <pay-per-event-name> "<short English description>" <https://tool.example.com>';
async function init(){
  const [name,event,description,defaultDomain]=process.argv.slice(2);
  if(process.argv.length!==6||!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name??'')||name.length>54||
    !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(event??'')||event.length>60||
    !/^[ -~]{12,99}$/.test(description??'')||description.trim()!==description||!/[A-Za-z]/.test(description))
    throw new Error(usage);
  let url;
  try{url=new URL(defaultDomain);}catch{throw new Error(usage);}
  if(url.protocol!=='https:'||url.username||url.password||url.pathname!=='/'||url.search||url.hash||url.port||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(url.hostname))
    throw new Error('Domain must be a bare HTTPS DNS origin, without a port or path.');
  const root=await realpath(resolve(dirname(fileURLToPath(import.meta.url)),'..'));
  const entries=[
    'service.json','package.json','package-lock.json','wrangler.toml','server.json','apify-wrapper/package.json',
    'apify-wrapper/package-lock.json','apify-wrapper/.actor/actor.json','apify-wrapper/.actor/pay_per_event.json','apify-wrapper/src/main.ts',
  ];
  const raw=new Map();
  for(const f of entries){
    const path=join(root,f);
    if(!(await lstat(path)).isFile()||await realpath(path)!==path) throw new Error('Refusing non-regular template path '+f);
    raw.set(f,await readFile(path,'utf8'));
  }
  const output=new Map(raw);
  const editJson=(file,change)=>{
    const obj=JSON.parse(raw.get(file));
    change(obj);
    output.set(file,JSON.stringify(obj,null,2)+'\n');
  };
  const line=(file,patt,replacement)=>{
    const input=output.get(file);
    if(input.split('\n').filter(s=>patt.test(s)).length!==1) throw new Error('Unexpected startup format in '+file);
    output.set(file,input.replace(patt,()=>replacement));
  };
  editJson('service.json',j=>Object.assign(j,{name,description,domain:url.origin,apifyEvent:event}));
  for(const f of ['package.json','package-lock.json','apify-wrapper/package.json','apify-wrapper/package-lock.json']){
    editJson(f,j=>{
      j.name=f.startsWith('apify-wrapper/') ? name+'-apify-wrapper' : name;
      if(j.packages) j.packages[''].name=j.name;
    });
  }
  line('wrangler.toml',/^name = "[a-z0-9-]+"$/m,'name = "'+name+'"');
  line('wrangler.toml',/^database_name = "[a-z0-9-]+"$/m,'database_name = "'+name+'-db"');
  editJson('server.json',j=>Object.assign(j,{
    name:url.hostname.split('.').reverse().join('.')+'/'+name,title:name,description,
    remotes:j.remotes.map(remote=>Object.assign(remote,{url:url.origin+'/mcp'})),
  }));
  editJson('apify-wrapper/.actor/actor.json',j=>Object.assign(j,{name,title:name,description}));
  editJson('apify-wrapper/.actor/pay_per_event.json',j=>{
    if(j.events?.length!==1) throw new Error('The template requires exactly one explicit charge event.');
    j.events[0].name=event;
  });
  line('apify-wrapper/src/main.ts',/^export const CHARGE_EVENT_NAME='[a-z0-9-]+';$/m,"export const CHARGE_EVENT_NAME='"+event+"';");
  line('apify-wrapper/src/main.ts',/^export const DEFAULT_WORKERS_BASE_URL='https:\/\/[^']+';$/m,
    "export const DEFAULT_WORKERS_BASE_URL='"+url.origin+"';");
  const nonce=randomUUID();
  const staged=[];
  try {
    for(const [f,data] of output){
      const dest=join(root,f),temp=dest+'.init-'+nonce;
      await writeFile(temp,data,{flag:'wx',mode:(await lstat(dest)).mode});
      staged.push({dest,temp});
    }
    for(const {dest,temp} of staged) await rename(temp,dest);
  } finally {
    await Promise.all(staged.map(({temp})=>unlink(temp).catch(()=>undefined)));
  }
  console.log('Initialized '+name+' • '+event+' • '+url.origin);
}
init().catch(error=>{console.error(error instanceof Error?error.message:usage);process.exitCode=1;});
