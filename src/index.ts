import {Hono,type Context} from 'hono';
import type {ContentfulStatusCode} from 'hono/utils/http-status';
import {Server} from '@modelcontextprotocol/sdk/server/index.js';
import {WebStandardStreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {ListToolsRequestSchema,CallToolRequestSchema} from '@modelcontextprotocol/sdk/types.js';
import {AppError,checkInput,statusInput,readJson,failure,TOOLS,type Tool} from './contracts.js';
import {authenticate,batchInChunksOfEight,FREE_DAILY_LIMIT,type Env,type Auth} from './db/quota.js';
import manifest from '../service.json';
import {runCheck,runStatus,type Check,type Status} from './release.js';

type Bindings={Bindings:Env};
type ToolResult=Check|Status;
type RunResult={ status:number;body:ToolResult|ReturnType<typeof failure>['body'] };
const app=new Hono<Bindings>();
const sendError=(c:Context<Bindings>,e:unknown)=>{
  const out=failure(e);
  return c.json(out.body,out.status as ContentfulStatusCode);
};
const health=()=>({ok:true,billable:false,status:'available',service:manifest.name,version:manifest.version} as const);
const invalid=(message:string,hint='Follow the published tool schema.')=>new AppError('INVALID_INPUT',400,message,hint);

function audit(c:Context<Bindings>,data:{auth?:Auth;transport:'mcp'|'rest';tool:Tool|'unknown';status:RunResult;debit:0|1;start:number}) {
  // Log failures never modify the already-settled tool response, nor expose inputs.
  const promise=Promise.resolve().then(async ()=>{
    const out=data.status.body;
    const stmt=c.env.DB.prepare(
      'INSERT INTO usage_events(id,actor_digest,auth_mode,transport,tool_name,billable,credits_charged,error_code,elapsed_ms,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    ).bind(crypto.randomUUID(),data.auth?.digest??null,data.auth?.mode??null,data.transport,data.tool,
      out.billable?1:0,data.debit,out.ok?null:out.error_code,Math.max(0,Date.now()-data.start),new Date().toISOString());
    await batchInChunksOfEight(c.env.DB,[stmt]);
  }).catch(()=>undefined);
  try {c.executionCtx.waitUntil(promise);} catch {void promise;}
}
async function invoke(c:Context<Bindings>,name:string,raw:unknown,transport:'mcp'|'rest'):Promise<RunResult>{
  const start=Date.now();
  let auth:Auth|undefined;
  let credits:0|1=0;
  let result:RunResult;
  const tool=name==='check_connector_release'||name==='list_connector_watches'?name:'unknown';
  try {
    auth=await authenticate(c.req.raw,c.env);
    if(tool==='check_connector_release'){
      const input=checkInput.parse(raw);
      const out=await runCheck(c.env.DB,auth,input.connector,input.watch_key,c.req.raw.signal,start);
      credits=out.debit;
      result={status:200,body:out.body};
    } else if(tool==='list_connector_watches'){
      const input=statusInput.parse(raw);
      if(auth.mode==='free'&&!input.watch_key)
        throw new AppError('INVALID_INPUT',400,'Anonymous watch listing requires the private random watch key.','Pass watch_key or use an API key to list the caller watch inventory.');
      result={status:200,body:await runStatus(c.env.DB,auth,input.watch_key)};
    } else {
      throw new AppError('NOT_FOUND',404,'Tool not found.','Call tools/list to discover available tools.');
    }
  } catch(e){ result=failure(e); }
  audit(c,{auth,transport,tool,status:result,debit:credits,start});
  return result;
}

function origin(c:Context<Bindings>) {
  const o=c.req.header('Origin');
  if(o===undefined) return;
  const allowed=(c.env.MCP_ALLOWED_ORIGINS??'').split(',').map(t=>t.trim()).filter(Boolean);
  let valid=false;
  try { const u=new URL(o); valid=['https:','http:'].includes(u.protocol)&&u.origin===o&&allowed.includes(o); }
  catch {valid=false;}
  if(!valid) throw new AppError('ORIGIN_FORBIDDEN',403,'Origin is not permitted.','Use a configured MCP browser origin.');
}
app.get('/health',c=>c.json(health()));
app.post('/v1/status',async c=>{
  const start=Date.now();
  try{
    const out=await invoke(c,'list_connector_watches',await readJson(c.req.raw),'rest');
    return c.json(out.body,out.status as ContentfulStatusCode);
  } catch(e) {
    audit(c,{transport:'rest',tool:'list_connector_watches',status:failure(e),debit:0,start});
    return sendError(c,e);
  }
});
app.post('/v1/check',async c=>{
  const start=Date.now();
  try{
    const out=await invoke(c,'check_connector_release',await readJson(c.req.raw),'rest');
    return c.json(out.body,out.status as ContentfulStatusCode);
  } catch(e) {
    audit(c,{transport:'rest',tool:'check_connector_release',status:failure(e),debit:0,start});
    return sendError(c,e);
  }
});
app.post('/mcp',async c=>{
  const start=Date.now();
  try {
    origin(c);
    const raw=await readJson(c.req.raw);
    if(!raw||typeof raw!=='object'||Array.isArray(raw)) throw invalid('Expected a single JSON-RPC message.');
    const rpc=raw as Record<string,unknown>;
    if(rpc.method==='tools/call' && !Object.hasOwn(rpc,'id'))
      throw invalid('Tool calls require a JSON-RPC request ID.');
    const server=new Server({name:manifest.name,version:manifest.version},{capabilities:{tools:{}}});
    server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:Object.entries(TOOLS).map(([name,t])=>(
      {name,description:t.description,inputSchema:t.schema}
    ))}));
    server.setRequestHandler(CallToolRequestSchema,async request=>{
      const r=await invoke(c,request.params.name,request.params.arguments??{},'mcp');
      return {isError:!r.body.ok,structuredContent:r.body,content:[{type:'text' as const,text:JSON.stringify(r.body)}]};
    });
    const transport=new WebStandardStreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
    await server.connect(transport);
    const response=await transport.handleRequest(c.req.raw,{parsedBody:raw});
    // Preserve JSON-RPC standard errors, enriching their error data with the fail-closed contract.
    if(response.headers.get('content-type')?.startsWith('application/json')){
      const envelope=await response.clone().json() as {error?:Record<string,unknown>};
      if(envelope?.error){
        const error=failure(invalid('The MCP message was not accepted.','Send a compatible MCP JSON-RPC request.'));
        audit(c,{transport:'mcp',tool:'unknown',status:error,debit:0,start});
        envelope.error.data=error.body;
        return new Response(JSON.stringify(envelope),{status:response.status,headers:{'content-type':'application/json'}});
      }
    }
    return response;
  } catch(e){
    audit(c,{transport:'mcp',tool:'unknown',status:failure(e),debit:0,start});
    return sendError(c,e);
  }
});
app.all('/mcp',c=>{
  c.header('Allow','POST');
  return sendError(c,new AppError('METHOD_NOT_ALLOWED',405,'This stateless MCP endpoint is POST only.','Send Streamable HTTP JSON-RPC over POST.'));
});
app.get('/openapi.json',c=>c.json({
  openapi:'3.0.3',info:{title:manifest.name,description:manifest.description,version:manifest.version},servers:[{url:manifest.domain}],
  components:{securitySchemes:{BearerKey:{type:'http',scheme:'bearer'}},schemas:{
    error:{type:'object',required:['ok','billable','error_code','fix_hint','retryable'],properties:{
      ok:{type:'boolean',enum:[false]},billable:{type:'boolean',enum:[false]},error_code:{type:'string'},fix_hint:{type:'string'},retryable:{type:'boolean'},
    }},
  }},
  security:[{}, {BearerKey:[]}],
  paths:{
    '/v1/check':{post:{operationId:'check_connector_release',description:TOOLS.check_connector_release.description,requestBody:{required:true,content:{'application/json':{schema:TOOLS.check_connector_release.schema}}},responses:{
      '200':{description:'Bounded baseline, changed, or unchanged result with the current and previous image version and typed breaking-change deltas'},
      default:{description:'Fail-closed error',content:{'application/json':{schema:{$ref:'#/components/schemas/error'}}}},
    }}},
    '/v1/status':{post:{operationId:'list_connector_watches',description:TOOLS.list_connector_watches.description,requestBody:{required:true,content:{'application/json':{schema:TOOLS.list_connector_watches.schema}}},responses:{'200':{description:'Read-only status'},default:{description:'Fail-closed error',content:{'application/json':{schema:{$ref:'#/components/schemas/error'}}}}}}},
  },
}));
app.get('/.well-known/mcp.json',c=>c.json({name:manifest.name,version:manifest.version,description:manifest.description,transport:'streamable-http',url:manifest.domain+'/mcp',tools:Object.keys(TOOLS),free_daily_quota:FREE_DAILY_LIMIT}));
app.get('/llms.txt',c=>c.text([
  '# '+manifest.name,'',manifest.description,'',
  '- MCP: '+manifest.domain+'/mcp','- REST: '+manifest.domain+'/openapi.json',
  '- Tools: check_connector_release (1 credit), list_connector_watches (0 credits, anonymous requires watch_key)',
  '- Anonymous UTC quota: '+FREE_DAILY_LIMIT+' successful release checks per day','',
].join('\n')));
app.notFound(c=>sendError(c,new AppError('NOT_FOUND',404,'Endpoint not found.','See /openapi.json and /.well-known/mcp.json.')));
app.onError((e,c)=>sendError(c,e));
export default app;
