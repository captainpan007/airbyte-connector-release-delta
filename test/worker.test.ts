import {env,applyD1Migrations,createExecutionContext,waitOnExecutionContext} from 'cloudflare:test';
import {afterEach,beforeAll,beforeEach,expect,it,vi} from 'vitest';
import app from '../src/index.js';
import manifest from '../service.json';
import {authenticate,batchInChunksOfEight,hashApiKey,type Env} from '../src/db/quota.js';
import {fetchSnapshot} from '../src/release.js';
declare module 'cloudflare:test' { interface ProvidedEnv extends Env {} }
const base='https://local.example';
const connector='source-shopify';
const wkey='88774422-1000-4aba-8aff-000000000001';
const other='88774422-1000-4aba-8aff-000000000002';
const pepper=crypto.randomUUID(),shared=crypto.randomUUID();
const bound={...env,API_KEY_PEPPER:pepper,APIFY_SHARED_SECRET:shared};
const headers={'content-type':'application/json','cf-connecting-ip':'192.0.2.41'};
const json=(url:string,body:unknown,extra:Record<string,string>={})=>new Request(base+url,{method:'POST',headers:{...headers,...extra},body:JSON.stringify(body)});
const call=async (request:Request,bindings=bound)=>{
  const ctx=createExecutionContext();
  const r=await app.fetch(request,bindings,ctx);
  await waitOnExecutionContext(ctx);
  return r;
};
const check=(body:unknown={connector,watch_key:wkey},extra:Record<string,string>={})=>call(json('/v1/check',body,extra));
const list=(query='',extra:Record<string,string>={})=>call(json('/v1/status',query?Object.fromEntries(new URLSearchParams(query)): {},extra));
const bad=(r:Response,code:string)=>expect(r.json()).resolves.toMatchObject({ok:false,billable:false,error_code:code,fix_hint:expect.any(String),retryable:expect.any(Boolean)});
const counts=(table:string)=>env.DB.prepare('SELECT COUNT(*) AS n FROM '+table).first<number>('n');
const used=()=>env.DB.prepare('SELECT COALESCE(SUM(used_count),0) AS n FROM free_quota').first<number>('n');
const remaining=(k:string)=>env.DB.prepare('SELECT credits_remaining AS n FROM api_keys WHERE key_hash=?').bind(k).first<number>('n');
const note=(msg:string,deadline='2027-01-18')=>({msg,deadline});
type Notes=Record<string,{msg:string;deadline:string}>;
const sample=(v='4.4.0',notes:Notes={},slug=connector)=>[
  'data:', '  dockerRepository: airbyte/'+slug, '  dockerImageTag: '+JSON.stringify(v),
  '  access: "a string with <html> or Access Denied is not an HTML page"',
  ...(Object.keys(notes).length?['  releases:','    breakingChanges:',...Object.entries(notes).flatMap(([ver,n])=>[
    '      '+JSON.stringify(ver)+':','        upgradeDeadline: '+n.deadline,'        message: '+JSON.stringify(n.msg),
  ])]:[]),
].join('\n');
const yaml=(body=sample(),status=200,extra:Record<string,string>={})=>new Response(body,{status,headers:{'content-type':'application/yaml',...extra}});
const mock=(f:(req:RequestInfo|URL,init?:RequestInit)=>Response|Promise<Response>)=>vi.stubGlobal('fetch',vi.fn(f));
async function key(credits:number,scope=crypto.randomUUID()){
  const token=crypto.randomUUID(),hash=await hashApiKey(token,pepper);
  await env.DB.prepare('INSERT INTO api_keys(key_hash,caller_scope,credits_remaining) VALUES(?,?,?)').bind(hash,scope,credits).run();
  return {hash,authorization:'Bearer '+token};
}
const apify={'x-internal-apify-secret':shared,'x-caller-scope':'apify:fixture'};
const rpc=(method:string,params:unknown={},id=1)=>json('/mcp',{jsonrpc:'2.0',id,method,params},{accept:'application/json, text/event-stream'});
beforeAll(async()=>{await applyD1Migrations(env.DB,env.TEST_MIGRATIONS as Parameters<typeof applyD1Migrations>[1]);});
beforeEach(async()=>{
  await env.DB.batch(['free_quota','api_keys','usage_events','release_watches'].map(t=>env.DB.prepare('DELETE FROM '+t)));
  mock(()=>yaml());
});
afterEach(()=>vi.unstubAllGlobals());
it('discovery exposes current service and two tool names free of charge',async()=>{
  for(const route of ['/health','/openapi.json','/.well-known/mcp.json','/llms.txt']) expect((await call(new Request(base+route))).status).toBe(200);
  const f=await call(new Request(base+'/.well-known/mcp.json'));
  expect(await f.json()).toMatchObject({tools:['check_connector_release','list_connector_watches']});
  expect(await used()).toBe(0);
});
it('first baseline stores bounded canonical change metadata and costs one credit',async()=>{
  mock(()=>yaml(sample('4.4.0',{'4.0.0':note('never echo the release instructions')})));
  const body=await (await check()).json<Record<string,unknown>>();
  expect(body).toMatchObject({ok:true,billable:true,state:'baseline',current_version:'4.4.0',previous_version:null,added:[{v:'4.0.0',deadline:'2027-01-18',sha256:expect.stringMatching(/^[a-f0-9]{64}$/)}]});
  expect(JSON.stringify(body)).not.toContain('never echo');
  expect(await counts('release_watches')).toBe(1);expect(await used()).toBe(1);
});
it('second check returns exact added/modified/removed release records and image move',async()=>{
  mock(()=>yaml(sample('4.4.0',{'3.0.0':note('old'),'4.0.0':note('same text')})));
  expect((await check()).status).toBe(200);
  mock(()=>yaml(sample('5.0.0',{'4.0.0':note('same text','2027-04-01'),'5.0.0':note('new')})));
  expect(await (await check()).json()).toMatchObject({state:'changed',previous_version:'4.4.0',current_version:'5.0.0',added:[{v:'5.0.0'}],modified:[{v:'4.0.0',deadline:'2027-04-01'}],removed:['3.0.0']});
  expect(await used()).toBe(2);
});
it('same YAML and semantically irrelevant changes are unchanged',async()=>{
  expect((await check()).status).toBe(200);
  mock(()=>yaml(sample()+'\n  arbitrary: new text'));
  expect(await (await check()).json()).toMatchObject({state:'unchanged',added:[],modified:[],removed:[]});
});
it('image version change without release markers still changes state',async()=>{
  expect((await check()).status).toBe(200);
  mock(()=>yaml(sample('4.4.1')));
  expect(await (await check()).json()).toMatchObject({state:'changed',previous_version:'4.4.0',current_version:'4.4.1',added:[]});
});
it('breaking message edit changes the digest without exposing upstream text',async()=>{
  mock(()=>yaml(sample('4.4.0',{'4.0.0':note('message one')})));
  expect((await check()).status).toBe(200);
  mock(()=>yaml(sample('4.4.0',{'4.0.0':note('message two')})));
  const body=await (await check()).json();
  expect(body).toMatchObject({state:'changed',modified:[{v:'4.0.0'}]});
  expect(JSON.stringify(body)).not.toContain('message two');
});
it('truncates published delta to eight while keeping the full next baseline',async()=>{
  mock(()=>yaml(sample('10.0.0',Object.fromEntries(Array.from({length:10},(_,i)=>[(i+1)+'.0.0',note('full history')])))));
  expect(await (await check()).json()).toMatchObject({state:'baseline',added:Array.from({length:8},()=>expect.objectContaining({v:expect.any(String)})),truncated:true});
  expect(await (await check()).json()).toMatchObject({state:'unchanged',added:[],truncated:false});
});
it('per-watch identity must never be rebound to a different connector',async()=>{
  await check();
  const r=await check({connector:'source-stripe',watch_key:wkey});await bad(r,'WATCH_CONFLICT');
  expect(await used()).toBe(1);
});
it('two watch IDs independently create baselines',async()=>{
  await check();await check({connector,watch_key:other});
  expect(await counts('release_watches')).toBe(2);expect(await used()).toBe(2);
});
it('anonymous status respects exact watch capability and separate caller fingerprint',async()=>{
  await check();
  await bad(await list(),'INVALID_INPUT');
  expect(await (await list('?watch_key='+wkey)).json()).toMatchObject({ok:true,billable:false,watches:[{watch_key:wkey}]});
  expect(await (await list('?watch_key='+wkey,{'cf-connecting-ip':'192.0.2.42'})).json()).toMatchObject({ok:true,billable:false,watches:[]});
  expect(await (await check({connector,watch_key:wkey},{'cf-connecting-ip':'192.0.2.42'})).json()).toMatchObject({state:'baseline'});
  expect(await used()).toBe(2);
});
it('prepaid watch inventory is scoped to the API key caller, stays free at zero balance',async()=>{
  const a=await key(1),b=await key(1);
  expect((await check({connector,watch_key:wkey},{authorization:a.authorization})).status).toBe(200);
  expect(await (await list('',{authorization:a.authorization})).json()).toMatchObject({billable:false,watches:[{connector}]});
  expect(await (await list('',{authorization:b.authorization})).json()).toMatchObject({billable:false,watches:[]});
  expect(await remaining(a.hash)).toBe(0);expect(await remaining(b.hash)).toBe(1);
});
for (const invalid of [
  {connector:'https://public.example/path',watch_key:wkey},{connector:'source-shopify/extra',watch_key:wkey},
  {connector:'SOURCE-shopify',watch_key:wkey},{connector:'source-shopify%2fxyz',watch_key:wkey},
  {connector:'source-shopify',watch_key:'watch-name'},{connector:'source-shopify',watch_key:wkey,url:'https://public.example'},
  {connector:'source-'+'a'.repeat(65),watch_key:wkey},
]) it('rejects invalid typed input '+JSON.stringify(invalid),async()=>{
  await bad(await check(invalid),'INVALID_INPUT');expect(fetch).not.toHaveBeenCalled();expect(await used()).toBe(0);
});
it('does not follow even a published redirect and will not contact its destination',async()=>{
  mock(()=>new Response('',{status:302,headers:{location:'http://127.0.0.1/'}}));
  await bad(await check(),'UPSTREAM_BLOCKED');
  expect(fetch).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('https://connectors.airbyte.com/'),expect.objectContaining({redirect:'manual'}));
  expect(await used()).toBe(0);
});
for (const [code,expected] of [[401,'UPSTREAM_BLOCKED'],[403,'UPSTREAM_BLOCKED'],[404,'UPSTREAM_NOT_FOUND'],[429,'UPSTREAM_RATE_LIMITED'],[500,'UPSTREAM_UNAVAILABLE']] as const)
  it('official status '+code+' never changes baseline or quota',async()=>{
    await check();
    mock(()=>yaml('not usable',code));
    await bad(await check(),expected);expect(await used()).toBe(1);expect(await counts('release_watches')).toBe(1);
  });
for (const [label,value,expected] of [
  ['HTML despite plain response','<html>Access denied</html>','UPSTREAM_BLOCKED'],
  ['unclosed YAML','data: [ x','UPSTREAM_SCHEMA'],
  ['multi-document YAML',sample()+'\n---\ndata: foo','UPSTREAM_SCHEMA'],
  ['duplicate map key',sample()+'\n  dockerImageTag: 1.1.0','UPSTREAM_SCHEMA'],
  ['alias/anchor use',sample()+'\n  x: &resource [1]\n  y: *resource','UPSTREAM_SCHEMA'],
  ['custom tag',sample()+'\n  x: !nar unexpected','UPSTREAM_SCHEMA'],
  ['wrong connector identity',sample('1.0.0',{},'source-stripe'),'UPSTREAM_SCHEMA'],
  ['untyped image tag',sample('latest'),'UPSTREAM_SCHEMA'],
  ['impossible calendar date',sample('4.4.0',{'4.0.0':note('bad','2027-02-30')}),'UPSTREAM_SCHEMA'],
  ['prototype-like key',sample()+'\n  __proto__: unsafe','UPSTREAM_SCHEMA'],
  ['YAML byte cap','a'.repeat(32769),'UPSTREAM_TOO_LARGE'],
  ['YAML nesting cap',sample()+'\n  nested: '+'['.repeat(30)+'0'+']'.repeat(30),'UPSTREAM_SCHEMA'],
] as const) it('rejects '+label+' free of charge',async()=>{
  mock(()=>yaml(value));
  await bad(await check(),expected);expect(await used()).toBe(0);expect(await counts('release_watches')).toBe(0);
});
it('bounds the entire upstream read even if fetch does not settle',async()=>{
  mock(()=>new Promise(()=>{}));
  await expect(fetchSnapshot(connector,new AbortController().signal,10)).rejects.toMatchObject({code:'UPSTREAM_TIMEOUT'});
  expect(await used()).toBe(0);
});
it('fails invalid HTML MIME but does not scan valid YAML message strings for HTML words',async()=>{
  mock(()=>yaml(sample(),200,{'content-type':'text/html'}));await bad(await check(),'UPSTREAM_BLOCKED');
  mock(()=>yaml(sample('4.4.0',{'4.0.0':note('<html> Access denied is documentation text')})));
  expect((await check()).status).toBe(200);expect(await used()).toBe(1);
});
it('keeps fail-closed D1 behavior if a snapshot transaction fails',async()=>{
  const DB={prepare:env.DB.prepare.bind(env.DB),batch:async()=>{throw new Error('private synthetic D1 error');}} as unknown as D1Database;
  const r=await call(json('/v1/check',{connector,watch_key:wkey}),{...bound,DB});await bad(r,'INTERNAL_ERROR');
  expect(await used()).toBe(0);expect(await counts('release_watches')).toBe(0);
});
it('refuses quota overflow before modifying a snapshot even under concurrency',async()=>{
  const r=await Promise.all(Array.from({length:22},(_,i)=>check({connector,watch_key:wkey.slice(0,-2)+i.toString(16).padStart(2,'0')})));
  expect(r.filter(x=>x.status===200)).toHaveLength(20);
  expect(r.filter(x=>x.status===429)).toHaveLength(2);
  expect(await used()).toBe(20);expect(await counts('release_watches')).toBe(20);
});
it('uses UTC daily buckets without prior-day carryover',async()=>{
  const a=await authenticate(json('/v1/check',{connector,watch_key:wkey}),bound);
  await env.DB.prepare('INSERT INTO free_quota VALUES(?,?,20)').bind(a.digest,'2000-01-01').run();
  expect((await check()).status).toBe(200);expect(await counts('free_quota')).toBe(2);
});
it('prepaid last credit can fund exactly one competing watch transaction',async()=>{
  const a=await key(1); const extra={authorization:a.authorization};
  const res=await Promise.all([check({connector,watch_key:wkey},extra),check({connector,watch_key:other},extra)]);
  expect(res.map(x=>x.status).sort()).toEqual([200,429]);
  expect(await remaining(a.hash)).toBe(0);expect(await counts('release_watches')).toBe(1);expect(await used()).toBe(0);
});
it('parallel writes to one fresh watch cannot double bill an optimistic race',async()=>{
  let waiting=0;let resolve!:()=>void;
  const gate=new Promise<void>(r=>{resolve=r;});
  mock(async()=>{if(++waiting===2)resolve();await gate;return yaml();});
  const r=await Promise.all([check(),check()]);
  expect(r.map(x=>x.status).sort()).toEqual([200,409]);expect(await used()).toBe(1);expect(await counts('release_watches')).toBe(1);
});
it('Apify caller is isolated, does not debit Worker credits and writes a skinny usage row',async()=>{
  const body=await (await check({connector,watch_key:wkey},apify)).json();
  expect(body).toMatchObject({billable:true,state:'baseline'});expect(await used()).toBe(0);
  const row=await env.DB.prepare('SELECT * FROM usage_events').first();
  expect(row).toMatchObject({auth_mode:'apify',billable:1,credits_charged:0,actor_digest:expect.stringMatching(/^[a-f0-9]{64}$/)});
  expect(JSON.stringify(row)).not.toContain(wkey);
  expect(await (await list('',apify)).json()).toMatchObject({watches:[{connector}]});
});
it('invalid private or bearer auth does not fall back to free',async()=>{
  await bad(await check({connector,watch_key:wkey},{'x-caller-scope':'apify:fixture'}),'UNAUTHORIZED');
  await bad(await check({connector,watch_key:wkey},{authorization:'Bearer '+crypto.randomUUID()}),'UNAUTHORIZED');
  expect(fetch).not.toHaveBeenCalled();expect(await used()).toBe(0);
});
it('x402 is disabled and never fetches or bills',async()=>{
  await bad(await check({connector,watch_key:wkey},{'payment-signature':'test'}),'PAYMENT_UNAVAILABLE');
  expect(fetch).not.toHaveBeenCalled();expect(await used()).toBe(0);
});
it('8/8/1 D1 statement partition is honored',async()=>{
  const groups:number[]=[];
  const DB={batch:async (b:unknown[])=>{groups.push(b.length);return b.map(()=>({success:true}));}} as unknown as D1Database;
  await batchInChunksOfEight(DB,Array.from({length:17},()=>env.DB.prepare('SELECT 1')));
  expect(groups).toEqual([8,8,1]);
});
it('MCP initialize is stateless and lists exact tool schemas',async()=>{
  const init=await call(rpc('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'fixture',version:'1'}}));
  expect(init.status).toBe(200);expect(init.headers.has('mcp-session-id')).toBe(false);
  expect(await (await call(rpc('tools/list'))).json()).toMatchObject({result:{tools:[
    {name:'check_connector_release',inputSchema:{required:['connector','watch_key']}},{name:'list_connector_watches'},
  ]}});
});
it('MCP call uses the same validation, D1 record and fail-closed response',async()=>{
  expect(await (await call(rpc('tools/call',{name:'check_connector_release',arguments:{connector,watch_key:wkey}}))).json()).toMatchObject({result:{isError:false,structuredContent:{ok:true,billable:true}}});
  expect(await (await call(rpc('tools/call',{name:'check_connector_release',arguments:{connector,watch_key:11}}))).json()).toMatchObject({result:{isError:true,structuredContent:{ok:false,billable:false,error_code:'INVALID_INPUT'}}});
  expect(await used()).toBe(1);expect(await counts('release_watches')).toBe(1);
});
it('MCP status uses exact anonymous watch key and does not bill',async()=>{
  expect(await (await call(rpc('tools/call',{name:'list_connector_watches',arguments:{watch_key:wkey}}))).json()).toMatchObject({result:{isError:false,structuredContent:{ok:true,billable:false,watches:[]}}});
  expect(await used()).toBe(0);
});
it('MCP notifications cannot invoke billable tool and unauthorized Origin fails',async()=>{
  const n=json('/mcp',{jsonrpc:'2.0',method:'tools/call',params:{name:'check_connector_release',arguments:{connector,watch_key:wkey}}},{accept:'application/json, text/event-stream'});
  await bad(await call(n),'INVALID_INPUT');
  const o=json('/mcp',{jsonrpc:'2.0',method:'tools/list',id:1},{accept:'application/json, text/event-stream',origin:'https://external.example'});
  await bad(await call(o),'ORIGIN_FORBIDDEN');expect(await used()).toBe(0);
});
