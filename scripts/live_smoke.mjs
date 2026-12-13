import {createHash,randomUUID} from 'node:crypto';
import {readFile,readdir,writeFile} from 'node:fs/promises';
const mode=process.argv[2]??'http://127.0.0.1:8788';
if(mode!=='--dispatch'&&!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(mode)) throw new Error('Pass --dispatch or an explicit loopback HTTP origin.');
const base=new URL(mode==='--dispatch'?'http://local.airbyte.test':mode);
const official='https://connectors.airbyte.com';
const sources=[];
const output=process.argv[3]??'LIVE_SMOKE_RAW.json';
let mf,db;
let call=(url,init)=>fetch(url,{...init,redirect:'error',signal:AbortSignal.timeout(10000)});
if(mode==='--dispatch'){
  const {build}=await import('esbuild');
  const {Miniflare,Response}=await import('miniflare');
  const {unstable_splitSqlQuery}=await import('wrangler');
  const bundle=await build({entryPoints:['src/index.ts'],format:'esm',target:'es2022',conditions:['workerd','worker','browser'],
    platform:'browser',external:['node:*'],bundle:true,write:false});
  mf=new Miniflare({
    modules:[{type:'ESModule',path:'airbyte-smoke.mjs',contents:bundle.outputFiles[0].text}],
    compatibilityDate:'2025-05-01',compatibilityFlags:['nodejs_compat'],
    d1Databases:{DB:'00000000-0000-0000-0000-000000000000'},d1Persist:false,
    bindings:{ENABLE_X402:'false',MCP_ALLOWED_ORIGINS:''},host:'127.0.0.1',
    outboundService:async request=>{
      const target=new URL(request.url);
      if(target.origin!==official||request.method!=='GET'||target.search||target.hash||
        !/^\/files\/metadata\/airbyte\/source-[a-z0-9]+(?:-[a-z0-9]+)*\/latest\/metadata\.yaml$/.test(target.pathname))
        return new Response(null,{status:403});
      const start=performance.now(), row={url:target.href,status:0,bytes:0,elapsed_ms:0};
      try{
        const real=await fetch(target,{method:'GET',headers:{accept:'application/yaml, text/yaml, text/plain'},redirect:'manual',signal:AbortSignal.timeout(3850)});
        row.status=real.status;
        const reader=real.body?.getReader();
        const chunks=[];let size=0;
        if(reader) for(;;){
          const q=await reader.read();if(q.done) break;
          size+=q.value.length;
          if(size>32768){void reader.cancel().catch(()=>undefined);throw new Error('Body over upper bound');}
          chunks.push(q.value);
        }
        const data=Buffer.concat(chunks);row.bytes=data.length;row.sha256=createHash('sha256').update(data).digest('hex');
        row.type=real.headers.get('content-type')??'';
        return new Response(data,{status:real.status,headers:{'content-type':row.type,'content-length':String(data.length)}});
      }catch(e){row.error=e?.name??'Error';return new Response(null,{status:502});}
      finally{row.elapsed_ms=Math.round(performance.now()-start);sources.push(row);}
    },
  });
  try {
    db=await mf.getD1Database('DB');
    const migrations=(await readdir('migrations')).filter(x=>/^\d+.+\.sql$/.test(x)).sort();
    for(const name of migrations){
      const sql=await readFile('migrations/'+name,'utf8');
      const commands=unstable_splitSqlQuery(sql);
      if(commands.length) await db.batch(commands.map(command=>db.prepare(command)));
    }
  } catch(e){await mf.dispose();throw e;}
  call=(url,init)=>mf.dispatchFetch(url,init);
}
const targets=['source-postgres','source-mysql','source-mssql','source-stripe','source-shopify','source-salesforce','source-github','source-s3','source-google-sheets','source-zendesk-support'];
const watches=Object.fromEntries(targets.map(x=>[x,randomUUID()]));
const all=[];
async function check(round,connector,watch_key){
 const start=performance.now();
 const res=await call(new URL('/v1/check',base),{method:'POST',headers:{'content-type':'application/json'},
   body:JSON.stringify({connector,watch_key}),signal:AbortSignal.timeout(10000)});
 const raw=await res.text(),b=JSON.parse(raw);
 return {round,connector,status:res.status,elapsed_ms:Math.round(performance.now()-start),bytes:Buffer.byteLength(raw),
  est_tokens:Math.ceil(Buffer.byteLength(raw)/4),ok:b.ok,billable:b.billable,state:b.state??null,error:b.error_code??null};
}
try{
  const health=await (await call(new URL('/health',base))).json();
  if(health?.ok!==true||health?.service!=='airbyte-connector-release-delta') throw new Error('Wrong local Worker.');
  for(const r of [1,2]){
    for(let i=0;i<targets.length;i+=2){
      all.push(...await Promise.all(targets.slice(i,i+2).map(c=>check(r,c,watches[c]))));
    }
  }
  all.push(await check(0,'source-nonexistent-smoke-validation',randomUUID()));
  all.push(await check(0,'https://public.example',randomUUID()));
  const ledgerExpectation={success:all.filter(x=>x.ok&&x.billable).length,failures:all.filter(x=>!x.ok&&!x.billable).length};
  const second=all.filter(x=>x.round===2&&x.ok);
  const avg=(rows,k)=>rows.length?Math.round(rows.reduce((s,x)=>s+x[k],0)/rows.length):null;
  let ledger=null, reconciled=null;
  if(db){
    await new Promise(r=>setTimeout(r,500));
    const usage=await db.prepare('SELECT COUNT(*) AS attempts, COALESCE(SUM(billable),0) AS billable, COALESCE(SUM(credits_charged),0) AS charged, COALESCE(SUM(error_code IS NOT NULL),0) AS errors, COALESCE(SUM(CASE WHEN error_code IS NOT NULL THEN credits_charged ELSE 0 END),0) AS error_charges FROM usage_events').first();
    const quota=await db.prepare('SELECT COUNT(*) AS scopes, COALESCE(SUM(used_count),0) AS used_count FROM free_quota').first();
    const state=await db.prepare('SELECT COUNT(*) AS watches FROM release_watches').first();
    ledger={usage,quota,state};
    reconciled=usage.attempts===all.length&&usage.billable===ledgerExpectation.success&&usage.charged===ledgerExpectation.success&&
      usage.errors===ledgerExpectation.failures&&usage.error_charges===0&&quota.used_count===ledgerExpectation.success;
  }
  const record={mode,observed_at:new Date().toISOString(),targets:targets.length,all,sources,ledger,ledger_expectation:ledgerExpectation,reconciled,
    successful_second_avg_ms:avg(second,'elapsed_ms'),successful_second_avg_bytes:avg(second,'bytes'),successful_second_avg_tokens:avg(second,'est_tokens')};
  await writeFile(output,JSON.stringify(record,null,2)+'\n');
  console.log(JSON.stringify({mode,output,reconciled,...ledgerExpectation}));
  const baseline=all.filter(x=>x.round===1&&x.ok&&x.state==='baseline').length;
  if(baseline!==targets.length||second.length!==targets.length||ledgerExpectation.failures!==2||
    all.filter(x=>x.round===0).some(x=>x.billable!==false)||all.find(x=>x.connector==='source-nonexistent-smoke-validation')?.error!=='UPSTREAM_NOT_FOUND'||reconciled===false)
    process.exitCode=1;
} finally{if(mf) await mf.dispose();}
