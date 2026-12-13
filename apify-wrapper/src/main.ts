import {pathToFileURL} from 'node:url';
export const CHARGE_EVENT_NAME='airbyte-release-check';
export const DEFAULT_WORKERS_BASE_URL='https://airbyte-connector-release-delta.xiongmaopan7.workers.dev';
export const UPSTREAM_DEADLINE_MS=5000;
type ErrorBody={ok:false;billable:false;error_code:string;message:string;fix_hint:string;retryable:boolean};
type Breaking={v:string;deadline:string;sha256:string};
type Check={ok:true;billable:true;connector:string;source:string;state:'baseline'|'changed'|'unchanged';current_version:string;previous_version:string|null;added:Breaking[];modified:Breaking[];removed:string[];truncated:boolean;observed_at:string};
type WorkerBody=ErrorBody|Check;
type ChargeResult={chargedCount?:number};
export interface ApifyPassthroughDeps {
  input:unknown;
  workersBaseUrl:string;
  apifySharedSecret:string;
  userId:string;
  timeoutMs?:number;
  fetchImpl?:typeof fetch;
  charge:(params:{eventName:string;count:number})=>Promise<ChargeResult>;
  pushData:(data:WorkerBody)=>Promise<void>;
}
const failure=(error_code:string,message:string,fix_hint:string,retryable=false):ErrorBody=>
  ({ok:false,billable:false,error_code,message,fix_hint,retryable});
const badUpstream=()=>failure('UPSTREAM_RESPONSE','Worker returned an unexpected response.','Check the pinned Worker base URL, response shape and Worker health.',true);
const isRecord=(x:unknown):x is Record<string,unknown>=>Boolean(x&&typeof x==='object'&&!Array.isArray(x));
const allowedErrorCodes=new Set(['INVALID_INPUT','UNAUTHORIZED','ORIGIN_FORBIDDEN','PAYLOAD_TOO_LARGE','QUOTA_EXCEEDED','PAYMENT_UNAVAILABLE','METHOD_NOT_ALLOWED','NOT_FOUND','INTERNAL_ERROR','REQUEST_ABORTED','REQUEST_TIMEOUT','UPSTREAM_SCHEMA','UPSTREAM_TOO_LARGE','UPSTREAM_BLOCKED','UPSTREAM_UNAVAILABLE','UPSTREAM_TIMEOUT','UPSTREAM_NOT_FOUND','UPSTREAM_RATE_LIMITED','WATCH_CONFLICT','WATCH_LIMIT']);
const connectorPattern=/^source-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const keyPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const textual=(v:unknown):v is string=>typeof v==='string'&&/^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/.test(v)&&v.length<=64;
const dates=(v:unknown):v is string=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&!isNaN(Date.parse(v))&&new Date(v).toISOString().slice(0,10)===v;
const breaking=(v:unknown):v is Breaking=>isRecord(v)&&textual(v.v)&&dates(v.deadline)&&typeof v.sha256==='string'&&/^[a-f0-9]{64}$/.test(v.sha256);
const clean=(v:unknown,success:boolean,connector:string):WorkerBody=>{
  const source='https://connectors.airbyte.com/files/metadata/airbyte/'+connector+'/latest/metadata.yaml';
  if(isRecord(v)&&success&&v.ok===true&&v.billable===true&&v.connector===connector&&v.source===source&&
     (v.state==='baseline'||v.state==='changed'||v.state==='unchanged')&&textual(v.current_version)&&
     (v.previous_version===null||textual(v.previous_version))&&Array.isArray(v.added)&&Array.isArray(v.modified)&&Array.isArray(v.removed)&&
     v.added.length+v.modified.length+v.removed.length<=8&&v.added.every(breaking)&&v.modified.every(breaking)&&v.removed.every(textual)&&
     typeof v.truncated==='boolean'&&typeof v.observed_at==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v.observed_at)){
    const safe=(b:Breaking)=>({v:b.v,deadline:b.deadline,sha256:b.sha256});
    return {ok:true,billable:true,connector,source,state:v.state,current_version:v.current_version,previous_version:v.previous_version,
      added:v.added.map(safe),modified:v.modified.map(safe),removed:v.removed,truncated:v.truncated,observed_at:v.observed_at};
  }
  if(isRecord(v)&&v.ok===false&&v.billable===false&&typeof v.error_code==='string'&&allowedErrorCodes.has(v.error_code))
    return failure(v.error_code,'Worker declined to complete the tool call.','Check the published schema, service status and authorization.',v.retryable===true);
  return badUpstream();
};
async function decode(response:Response):Promise<unknown>{
  if(!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type')??'')) return null;
  const reader=response.body?.getReader();
  if(!reader) return null;
  const bytes=new Uint8Array(8192);
  let length=0;
  try {
    for(;;){
      const chunk=await reader.read();
      if(chunk.done) break;
      if(length+chunk.value.length>bytes.length){void reader.cancel().catch(()=>undefined);return null;}
      bytes.set(chunk.value,length);length+=chunk.value.length;
    }
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,length))) as unknown;
  } finally {reader.releaseLock();}
}
export async function runApifyPassthrough(deps:ApifyPassthroughDeps):Promise<{status:number;charged:boolean;result:WorkerBody}>{
  const {input}=deps;
  let result:WorkerBody;
  let status:number=400;
  const safe=async (body:WorkerBody,status:number)=>{
    try{await deps.pushData(body);}
    catch{return {status:503,charged:false,result:failure('DATASET_UNAVAILABLE','Result storage did not accept the output.','Check Actor dataset availability before retrying.',true)};}
    return {status,charged:false,result:body};
  };
  if(!isRecord(input)||Object.keys(input).some(k=>k!=='connector'&&k!=='watch_key')||typeof input.connector!=='string'||
     input.connector.length>64||!connectorPattern.test(input.connector)||typeof input.watch_key!=='string'||!keyPattern.test(input.watch_key))
    return safe(failure('INVALID_INPUT','Expected an Airbyte source slug and random lowercase UUID v4 watch key.','Provide connector and watch_key only.'),400);
  const {connector,watch_key}=input;
  let url:URL;
  try {
    url=new URL(deps.workersBaseUrl);
    if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||url.pathname!=='/') throw new Error('Invalid configuration');
    if(!deps.apifySharedSecret||!/^[-\w]{1,96}$/.test(deps.userId)) throw new Error('Missing private authentication');
  } catch {
    return safe(failure('CONFIGURATION','Worker routing or private Actor authentication is unavailable.','Set the HTTPS Worker origin and Actor secrets.'),503);
  }
  const abort=new AbortController();
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{
    const task=(async()=>{
      const upstream=await (deps.fetchImpl??fetch)(new URL('/v1/check',url),{
        method:'POST',redirect:'error',signal:abort.signal,
        headers:{'content-type':'application/json','x-internal-apify-secret':deps.apifySharedSecret,'x-caller-scope':'apify:'+deps.userId},
        body:JSON.stringify({connector,watch_key}),
      });
      return {status:upstream.status,body:clean(await decode(upstream),upstream.ok,connector)};
    })();
    const deadline=new Promise<never>((_,reject)=>{
      timer=setTimeout(()=>{abort.abort();reject(new Error('Upstream deadline'));},deps.timeoutMs??UPSTREAM_DEADLINE_MS);
    });
    const out=await Promise.race([task,deadline]);
    result=out.body;status=out.status;
  } catch {
    status=abort.signal.aborted?504:502;
    result=failure(abort.signal.aborted?'UPSTREAM_TIMEOUT':'UPSTREAM_RESPONSE',
      'The Worker did not return an accepted result.','Check service health and retry.',true);
  } finally {if(timer!==undefined) clearTimeout(timer);}
  if(!result.ok && status<400) status=502;
  const written=await safe(result,status);
  if(written.result.ok!==true||written.result.billable!==true) return written;
  try{
    const charged=(await deps.charge({eventName:CHARGE_EVENT_NAME,count:1})).chargedCount===1;
    if(charged) return {status,charged:true,result};
    return {status:402,charged:false,result:failure('CHARGE_DECLINED','The charge was not accepted.','Verify the Actor payable-event limit.')};
  } catch {
    // A lost acknowledgement can leave payment status unknown. Never automatically replay the event.
    return {status:503,charged:false,result:failure('CHARGE_UNCONFIRMED','The charge could not be confirmed.','Check the platform event ledger before any retry.')};
  }
}
async function main(){
  const {Actor}=await import('apify');
  await Actor.main(async()=>{
    let input:unknown;
    try{input=await Actor.getInput();}catch{input=undefined;}
    const {APIFY_SHARED_SECRET,WORKERS_BASE_URL}=process.env;
    const outcome=await runApifyPassthrough({
      input,workersBaseUrl:WORKERS_BASE_URL??DEFAULT_WORKERS_BASE_URL,apifySharedSecret:APIFY_SHARED_SECRET??'',
      userId:Actor.getEnv().userId??'',
      charge:(params)=>Actor.charge(params),
      pushData:(data)=>Actor.pushData(data),
    });
    if(!outcome.result.ok && ['CHARGE_UNCONFIRMED','CHARGE_DECLINED','DATASET_UNAVAILABLE'].includes(outcome.result.error_code)) {
      throw new Error(outcome.result.error_code + ': ' + outcome.result.fix_hint);
    }
  });
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) void main();
