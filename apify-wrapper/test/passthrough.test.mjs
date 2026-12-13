import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {CHARGE_EVENT_NAME,runApifyPassthrough} from '../dist/main.js';
const url='https://fixture.example';
const connector='source-shopify';
const watch_key=randomUUID();
const result={ok:true,billable:true,connector,source:'https://connectors.airbyte.com/files/metadata/airbyte/source-shopify/latest/metadata.yaml',
  state:'baseline',current_version:'1.2.3',previous_version:null,added:[],modified:[],removed:[],truncated:false,observed_at:'2026-12-10T10:00:00.000Z'};
const json=(v,status=200)=>new Response(JSON.stringify(v),{status,headers:{'content-type':'application/json'}});
const run=(overrides={})=>{
  const calls=[];
  const deps={input:{connector,watch_key},workersBaseUrl:url,apifySharedSecret:randomUUID(),userId:randomUUID(),
    pushData:async data=>{calls.push(['dataset',data]);},charge:async data=>{calls.push(['charge',data]);return {chargedCount:1};},
    fetchImpl:async (_url,init)=>{calls.push(['fetch',init]);return json({...result,connector:JSON.parse(init.body).connector});},
    ...overrides};
  return {calls,deps,promise:runApifyPassthrough(deps)};
};
test('strictly verified success yields exactly one explicit charge after storage',async ()=>{
  const {calls,deps,promise}=run();
  assert.equal((await promise).charged,true);
  assert.deepEqual(calls.map(([k])=>k),['fetch','dataset','charge']);
  assert.equal(calls[0][1].redirect,'error');
  assert.equal(calls[0][1].headers['x-caller-scope'],'apify:'+deps.userId);
  assert.equal(calls[0][1].headers['x-internal-apify-secret'],deps.apifySharedSecret);
  assert.deepEqual(calls[2][1],{count:1,eventName:CHARGE_EVENT_NAME});
});
const failCases=[
  ['failed Worker result',()=>json({ok:false,billable:false,error_code:'INVALID_INPUT',fix_hint:'untrusted information'},400),false],
  ['nonbillable response to billable-only actor',()=>json({ok:true,billable:false,status:'available'}),false],
  ['string booleans',()=>json({...result,ok:'true',billable:'true'}),false],
  ['mismatching connector',()=>json({...result,connector:'source-other'}),false],
  ['untrusted source link',()=>json({...result,source:'https://example.com'}),false],
  ['untyped delta',()=>json({...result,added:[{v:'bad',deadline:'2027-02-30',sha256:'bad'}]}),false],
  ['HTTP error with tampered bools',()=>json(result,500),false],
  ['HTML',()=>new Response('<html>Access denied</html>',{headers:{'content-type':'text/html'}}),false],
  ['null JSON',()=>json(null),false],
  ['malformed JSON',()=>new Response('{"missing"',{headers:{'content-type':'application/json'}}),false],
  ['oversized response',()=>json({text:'a'.repeat(9000)}),false],
  ['network exception',()=>{throw new Error('test');},false],
];
for (const [label,body,ok] of failCases) test(label+' never charges',async ()=>{
  const {calls,promise}=run({fetchImpl:async()=>body()});
  const result=await promise;
  assert.equal(result.charged,false);
  assert.equal(result.result.ok,ok);
  assert.equal(result.result.billable,false);
  assert.deepEqual(calls.map(([k])=>k),['dataset']);
});
test('upstream deadline aborts even an uncooperative transport without charging',async ()=>{
  let signal;
  const {calls,promise}=run({timeoutMs:10,fetchImpl:async (_url,init)=>{signal=init.signal;return new Promise(()=>{});}});
  const out=await promise;
  assert.equal(out.status,504);assert.equal(out.result.error_code,'UPSTREAM_TIMEOUT');assert.equal(out.charged,false);
  assert.equal(signal.aborted,true);
  assert.deepEqual(calls.map(([k])=>k),['dataset']);
});
test('invalid inputs never contact Worker or charge API',async()=>{
  const {calls,promise}=run({input:{connector,watch_key,url:'https://invalid.example'}});
  assert.equal((await promise).result.error_code,'INVALID_INPUT');
  assert.deepEqual(calls.map(([k])=>k),['dataset']);
});
test('dataset failure precludes charge',async()=>{
  const {calls,promise}=run({pushData:async()=>{throw new Error('storage unavailable');}});
  assert.equal((await promise).result.error_code,'DATASET_UNAVAILABLE');
  assert.deepEqual(calls.map(([k])=>k),['fetch']);
});
test('a lost charge acknowledgement is not silently replayed',async()=>{
  let attempts=0;
  const {promise}=run({charge:async()=>{attempts++;throw new Error('lost acknowledgment');}});
  const out=await promise;
  assert.equal(out.result.error_code,'CHARGE_UNCONFIRMED');assert.equal(out.result.retryable,false);assert.equal(attempts,1);
});
test('a charge limit is distinguished from confirmed payment',async()=>{
  const {promise}=run({charge:async()=>({chargedCount:0})});
  const out=await promise;
  assert.equal(out.result.error_code,'CHARGE_DECLINED');assert.equal(out.charged,false);
});
