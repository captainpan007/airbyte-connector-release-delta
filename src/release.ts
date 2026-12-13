import {isAlias,isMap,isNode,isPair,isScalar,isSeq,parseAllDocuments} from 'yaml';
import {AppError} from './contracts.js';
import {sha256Hex,type Auth,FREE_DAILY_LIMIT} from './db/quota.js';

const BASE='https://connectors.airbyte.com/files/metadata/airbyte/';
export const CONNECTOR_PATTERN='^source-[a-z0-9]+(?:-[a-z0-9]+)*$';
export const WATCH_PATTERN='^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
const VERSION=/^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/;
const CAP=32768;
const DELTA_CAP=8;
const MAX_WATCHES=32;
const MAX_BREAKING=64;
export const DEADLINE_MS=4000;
type Breaking={v:string;deadline:string;sha256:string};
type Snapshot={version:string;breaking:Breaking[]};
export type Check={ok:true;billable:true;connector:string;source:string;state:'baseline'|'changed'|'unchanged';current_version:string;previous_version:string|null;added:Breaking[];modified:Breaking[];removed:string[];truncated:boolean;observed_at:string};
export type Status={ok:true;billable:false;status:'available';watches:{watch_key:string;connector:string;current_version:string;last_state:'baseline'|'changed'|'unchanged';observed_at:string}[]};
const malformed=()=>new AppError('UPSTREAM_SCHEMA',502,'Official metadata did not match the accepted publication schema.','Verify the connector on Airbyte and retry using a valid source slug.');
const limited=()=>new AppError('UPSTREAM_TOO_LARGE',502,'Official metadata exceeded the byte limit.','Use a different connector; this check did not update the baseline.');
const blocked=()=>new AppError('UPSTREAM_BLOCKED',502,'Official metadata returned unexpected content or a redirect.','Check Airbyte availability. Redirects and HTML are not accepted.',true);
const network=()=>new AppError('UPSTREAM_UNAVAILABLE',502,'Could not read the official registry.','Retry after verifying Airbyte service availability.',true);
const timedOut=()=>new AppError('UPSTREAM_TIMEOUT',504,'Official metadata did not arrive before the deadline.','Retry after the provider recovers.',true);
export function endpoint(slug:string):string {
  if(slug.length>64||!new RegExp(CONNECTOR_PATTERN).test(slug)) throw new AppError('INVALID_INPUT',400,'Expected an Airbyte source slug.','Use source- followed by the official connector identifier, not a URL.');
  return BASE+slug+'/latest/metadata.yaml';
}
const isRecord=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==='object'&&!Array.isArray(v);
function scalarVersion(v:unknown):v is string {return typeof v==='string'&&v.length<=64&&VERSION.test(v);}
function dateOnly(v:unknown):v is string {
  if(typeof v!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d=new Date(v+'T00:00:00Z');
  return !isNaN(d.getTime())&&d.toISOString().slice(0,10)===v;
}
export async function normalize(text:string,slug:string):Promise<Snapshot> {
  if(/^\s*</u.test(text)) throw blocked();
  let raw:unknown;
  try {
    const ds=parseAllDocuments(text,{schema:'core',strict:true,uniqueKeys:true,version:'1.2'});
    if(ds.length!==1||ds[0].errors.length||ds[0].warnings.length) throw malformed();
    const todo:{node:unknown;depth:number}[]=[{node:ds[0].contents,depth:0}];let count=0;
    while(todo.length){
      const {node,depth}=todo.pop()!;
      if(++count>4000||depth>24||isAlias(node)||(isNode(node)&&('tag' in node&&node.tag||'anchor' in node&&node.anchor))) throw malformed();
      if(isMap(node)||isSeq(node)) for(const child of node.items) todo.push({node:child,depth:depth+1});
      if(isPair(node)){
        if(!isScalar(node.key)||typeof node.key.value!=='string'||['__proto__','constructor','prototype','<<'].includes(node.key.value))throw malformed();
        todo.push({node:node.value,depth:depth+1});
      }
    }
    raw=ds[0].toJS({mapAsMap:false,maxAliasCount:0});
  } catch(e){ if(e instanceof AppError) throw e;throw malformed(); }
  if(!isRecord(raw)||!isRecord(raw.data)||!scalarVersion(raw.data.dockerImageTag)||raw.data.dockerRepository!=='airbyte/'+slug) throw malformed();
  const {releases}=raw.data;
  if(releases!==undefined&&releases!==null&&!isRecord(releases)) throw malformed();
  const breakingChanges=isRecord(releases)?releases.breakingChanges:undefined;
  if(breakingChanges!==undefined&&breakingChanges!==null&&!isRecord(breakingChanges)) throw malformed();
  const pairs=Object.entries(breakingChanges??{}).sort(([a],[b])=>a<b?-1:a>b?1:0);
  if(pairs.length>MAX_BREAKING) throw malformed();
  const breaking:Breaking[]=await Promise.all(pairs.map(async ([v,value])=>{
    if(!scalarVersion(v)||!isRecord(value)||!dateOnly(value.upgradeDeadline)||typeof value.message!=='string'||!value.message.trim()||value.message.length>8192) throw malformed();
    return {v,deadline:value.upgradeDeadline,sha256:await sha256Hex(value.message)};
  }));
  return {version:raw.data.dockerImageTag,breaking};
}
export async function fetchSnapshot(slug:string,signal:AbortSignal,deadlineMs=DEADLINE_MS):Promise<Snapshot> {
  const url=endpoint(slug);
  const controller=new AbortController();
  let timer:ReturnType<typeof setTimeout>|undefined;
  const abort=()=>controller.abort();
  signal.addEventListener('abort',abort,{once:true});
  if(signal.aborted) abort();
  const timeout=new Promise<never>((_,reject)=>{timer=setTimeout(()=>{reject(timedOut());abort();},deadlineMs);});
  const task=(async()=>{
    let response:Response;
    try{response=await fetch(url,{redirect:'manual',signal:controller.signal,headers:{accept:'application/yaml, text/yaml, text/plain'}});}
    catch {throw network();}
    if(response.status>=300&&response.status<400) throw blocked();
    if(response.status===404) throw new AppError('UPSTREAM_NOT_FOUND',404,'Airbyte did not publish metadata for this connector.','Check the official connector identifier.');
    if(response.status===429) throw new AppError('UPSTREAM_RATE_LIMITED',503,'Airbyte rate-limited the read.','Retry later without changing your baseline.',true);
    if([401,403].includes(response.status)) throw blocked();
    if(response.status!==200) throw network();
    if(!/^(?:application\/(?:x-)?yaml|text\/(?:x-)?yaml|text\/plain)(?:\s*;|$)/i.test(response.headers.get('content-type')??'')) throw blocked();
    const length=response.headers.get('content-length');
    if(length!==null&&/^\d+$/.test(length)&&BigInt(length)>BigInt(CAP)) throw limited();
    const reader=response.body?.getReader();
    if(!reader)throw malformed();
    const bytes=new Uint8Array(CAP);let count=0;
    try {
      for(;;){
        const row=await reader.read();
        if(row.done)break;
        if(count+row.value.length>CAP){void reader.cancel().catch(()=>undefined);throw limited();}
        bytes.set(row.value,count);count+=row.value.length;
      }
      return await normalize(new TextDecoder('utf-8',{fatal:true,ignoreBOM:false}).decode(bytes.subarray(0,count)),slug);
    } catch(e) {if(e instanceof AppError)throw e; throw malformed();}
    finally{reader.releaseLock();}
  })();
  try{return await Promise.race([task,timeout]);}
  finally{if(timer!==undefined)clearTimeout(timer);signal.removeEventListener('abort',abort);}
}
type Row={connector:string;snapshot:string;request_id:string};
const quota=()=>new AppError('QUOTA_EXCEEDED',429,'No credits remain.','Wait until 00:00 UTC for free quota or obtain API credits.');
const concurrent=()=>new AppError('WATCH_CONFLICT',409,'This watch changed during the request.','Retry after the parallel check completes.',true);
const watchLimit=()=>new AppError('WATCH_LIMIT',409,'Caller watch limit reached.','Reuse a watch already configured for this same connector.');
async function commit(db:D1Database,auth:Auth,watch:string,connector:string,snapshot:Snapshot,checked:Check,prior:Row|null,start:number){
  const date=new Date(start).toISOString().slice(0,10);
  const idem=crypto.randomUUID();
  const key=[auth.digest,watch];
  const credit=auth.mode==='free'
    ? {sql:'COALESCE((SELECT used_count FROM free_quota WHERE caller_fingerprint=? AND quota_date=?),0)<?',args:[auth.digest,date,FREE_DAILY_LIMIT]}
    : auth.mode==='api_key'
      ? {sql:'EXISTS(SELECT 1 FROM api_keys WHERE key_hash=? AND enabled=1 AND credits_remaining>0)',args:[auth.keyHash]}
      : {sql:'1=1',args:[]};
  const compare=prior
    ? {sql:'EXISTS(SELECT 1 FROM release_watches WHERE actor_digest=? AND watch_key=? AND request_id=?)',args:[...key,prior.request_id]}
    : {sql:'NOT EXISTS(SELECT 1 FROM release_watches WHERE actor_digest=? AND watch_key=?) AND (SELECT COUNT(*) FROM release_watches WHERE actor_digest=?)<?',args:[...key,auth.digest,MAX_WATCHES]};
  const mutation=db.prepare(`INSERT INTO release_watches(actor_digest,watch_key,connector,snapshot,current_version,last_state,observed_at,request_id)
    SELECT ?,?,?,?,?,?,?,? WHERE (${credit.sql}) AND (${compare.sql})
    ON CONFLICT(actor_digest,watch_key) DO UPDATE SET snapshot=excluded.snapshot,current_version=excluded.current_version,last_state=excluded.last_state,observed_at=excluded.observed_at,request_id=excluded.request_id RETURNING request_id`)
    .bind(...key,connector,JSON.stringify(snapshot),snapshot.version,checked.state,checked.observed_at,idem,...credit.args,...compare.args);
  const mark='EXISTS(SELECT 1 FROM release_watches WHERE actor_digest=? AND watch_key=? AND request_id=?)';
  const debit=auth.mode==='free'
    ? db.prepare(`INSERT INTO free_quota(caller_fingerprint,quota_date,used_count) SELECT ?,?,1 WHERE ${mark}
      ON CONFLICT(caller_fingerprint,quota_date) DO UPDATE SET used_count=used_count+1 RETURNING used_count`).bind(auth.digest,date,...key,idem)
    : auth.mode==='api_key'
      ? db.prepare(`UPDATE api_keys SET credits_remaining=credits_remaining-1 WHERE key_hash=? AND ${mark} RETURNING credits_remaining`).bind(auth.keyHash,...key,idem)
      : null;
  // A changed snapshot and its required debit are in the same transaction.
  const tx=await db.batch(debit?[mutation,debit]:[mutation]);
  if(tx.some(r=>!r.success)) throw new Error('Snapshot transaction failed.');
  if(tx[0]?.results?.length===1){
    if(debit&&tx[1]?.results?.length!==1)throw new Error('Snapshot accounting invariant failed.');
    return auth.mode==='apify'?0 as const:1 as const;
  }
  const current=await readRow(db,auth,watch);
  if((current?.request_id??null)!==(prior?.request_id??null))throw concurrent();
  if(!prior&&((await db.prepare('SELECT COUNT(*) AS n FROM release_watches WHERE actor_digest=?').bind(auth.digest).first<number>('n'))??0)>=MAX_WATCHES)throw watchLimit();
  throw quota();
}
const readRow=(db:D1Database,auth:Auth,key:string)=>db.prepare('SELECT connector,snapshot,request_id FROM release_watches WHERE actor_digest=? AND watch_key=?').bind(auth.digest,key).first<Row>();
export async function runCheck(db:D1Database,auth:Auth,connector:string,watch:string,signal:AbortSignal,start:number):Promise<{body:Check;debit:0|1}> {
  const prior=await readRow(db,auth,watch);
  if(prior&&prior.connector!==connector)throw new AppError('WATCH_CONFLICT',409,'This watch already belongs to a different connector.','Generate a new watch ID for the second connector.');
  const next=await fetchSnapshot(connector,signal);
  const old=prior?JSON.parse(prior.snapshot) as Snapshot:null;
  const oldMap=new Map(old?.breaking.map(x=>[x.v,x])??[]);
  const nextMap=new Map(next.breaking.map(x=>[x.v,x]));
  const added=next.breaking.filter(x=>!oldMap.has(x.v));
  const modified=next.breaking.filter(x=>{const p=oldMap.get(x.v);return !!p&&(p.deadline!==x.deadline||p.sha256!==x.sha256);});
  const removed=old?.breaking.filter(x=>!nextMap.has(x.v)).map(x=>x.v)??[];
  const changes=added.length+modified.length+removed.length;
  const state=!old?'baseline':old.version!==next.version||changes?'changed':'unchanged';
  const body:Check={
    ok:true,billable:true,connector,source:endpoint(connector),state,
    current_version:next.version,previous_version:old?.version??null,
    added:added.slice(0,DELTA_CAP),
    modified:modified.slice(0,Math.max(0,DELTA_CAP-added.length)),
    removed:removed.slice(0,Math.max(0,DELTA_CAP-added.length-modified.length)),
    truncated:changes>DELTA_CAP,observed_at:new Date().toISOString(),
  };
  JSON.stringify(body);
  if(signal.aborted)throw new AppError('REQUEST_ABORTED',408,'Request ended before completion.','Retry with a complete request.',true);
  return {body,debit:await commit(db,auth,watch,connector,next,body,prior,start)};
}
export async function runStatus(db:D1Database,auth:Auth,watch:string|undefined):Promise<Status> {
  const q=watch
    ? db.prepare('SELECT watch_key,connector,current_version,last_state,observed_at FROM release_watches WHERE actor_digest=? AND watch_key=?').bind(auth.digest,watch)
    : db.prepare('SELECT watch_key,connector,current_version,last_state,observed_at FROM release_watches WHERE actor_digest=? ORDER BY watch_key LIMIT ?').bind(auth.digest,MAX_WATCHES);
  const rows=await q.all<Status['watches'][number]>();
  if(!rows.success)throw new Error('Watch listing failed.');
  return {ok:true,billable:false,status:'available',watches:rows.results};
}
