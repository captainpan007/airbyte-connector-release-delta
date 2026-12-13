import {AppError} from '../contracts.js';
export interface Env {
  DB: D1Database;
  API_KEY_PEPPER?: string;
  APIFY_SHARED_SECRET?: string;
  ENABLE_X402?: string;
  MCP_ALLOWED_ORIGINS?: string;
  TEST_MIGRATIONS?: unknown;
}
export type Auth = {mode:'free';digest:string} | {mode:'api_key';digest:string;keyHash:string} | {mode:'apify';digest:string};
export const FREE_DAILY_LIMIT=20;
export async function sha256Hex(input:string):Promise<string> {
  const buffer=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(input));
  let result='';
  for(const b of new Uint8Array(buffer)) result+=b.toString(16).padStart(2,'0');
  return result;
}
async function mac(pepper:string,message:string):Promise<string> {
  const enc=new TextEncoder();
  const key=await crypto.subtle.importKey('raw',enc.encode(pepper),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  let hex='';
  for(const byte of new Uint8Array(await crypto.subtle.sign('HMAC',key,enc.encode(message))))
    hex+=byte.toString(16).padStart(2,'0');
  return hex;
}
export const hashApiKey=(token:string,pepper:string)=>mac(pepper,'api-key:'+token);
async function secretMatches(given:string,expected:string|undefined):Promise<boolean>{
  if (!expected || given.length>512) return false;
  const a=await sha256Hex(given), b=await sha256Hex(expected);
  let mismatch=0;
  for(let i=0;i<a.length;i++) mismatch|=a.charCodeAt(i)^b.charCodeAt(i);
  return mismatch===0;
}
export async function authenticate(req:Request,env:Env):Promise<Auth>{
  const secret=req.headers.get('x-internal-apify-secret'), scope=req.headers.get('x-caller-scope');
  const bearer=req.headers.get('authorization');
  const payment=req.headers.has('x-payment') || req.headers.has('payment-signature');
  if(payment) throw new AppError('PAYMENT_UNAVAILABLE',402,'Payment header is not supported.',
    env.ENABLE_X402==='true' ? 'No x402 verifier is installed; use free quota or a Bearer key.' : 'Remove the payment header; x402 is disabled.');
  if(secret!==null || scope!==null) {
    if(bearer!==null || !secret || !scope || !/^apify:[a-zA-Z0-9_-]{1,96}$/.test(scope) || !(await secretMatches(secret,env.APIFY_SHARED_SECRET)))
      throw new AppError('UNAUTHORIZED',401,'Invalid internal authentication.','Use a single valid authentication mode.');
    return {mode:'apify',digest:await sha256Hex(scope)};
  }
  if(bearer!==null) {
    const match=bearer.match(/^Bearer ([a-zA-Z0-9_.-]{16,256})$/i);
    if (!match || !env.API_KEY_PEPPER)
      throw new AppError('UNAUTHORIZED',401,'Bearer credentials are unavailable or invalid.','Verify the Bearer token and service setup.');
    const keyHash=await hashApiKey(match[1],env.API_KEY_PEPPER);
    const found=await env.DB.prepare('SELECT caller_scope FROM api_keys WHERE key_hash=? AND enabled=1').bind(keyHash).first<{caller_scope:string}>();
    if (!found) throw new AppError('UNAUTHORIZED',401,'Bearer credentials are invalid.','Verify the supplied Bearer token.');
    return {mode:'api_key',keyHash,digest:await mac(env.API_KEY_PEPPER,'scope:'+found.caller_scope)};
  }
  const ip=req.headers.get('cf-connecting-ip') ?? 'shared-fallback';
  const fingerprint=env.API_KEY_PEPPER ? await mac(env.API_KEY_PEPPER,'ip:'+ip) : await sha256Hex('ip:'+ip);
  return {mode:'free',digest:fingerprint};
}
export async function debit(db:D1Database,auth:Auth,date:Date):Promise<0|1>{
  if(auth.mode==='apify') return 0;
  const requestDate=date.toISOString().slice(0,10);
  const row = auth.mode==='api_key'
    ? await db.prepare('UPDATE api_keys SET credits_remaining=credits_remaining-1 WHERE key_hash=? AND enabled=1 AND credits_remaining>0 RETURNING credits_remaining').bind(auth.keyHash).first()
    : await db.prepare('INSERT INTO free_quota(caller_fingerprint,quota_date,used_count) VALUES(?,?,1) ON CONFLICT(caller_fingerprint,quota_date) DO UPDATE SET used_count=used_count+1 WHERE used_count<? RETURNING used_count').bind(auth.digest,requestDate,FREE_DAILY_LIMIT).first();
  if (!row) throw new AppError('QUOTA_EXCEEDED',429,'No credits remain.','Wait until 00:00 UTC for free quota or obtain API credits.');
  return 1;
}
export async function batchInChunksOfEight(db:D1Database,statements:readonly D1PreparedStatement[]):Promise<D1Result[]>{
  const results:D1Result[]=[];
  for(let i=0;i<statements.length;i+=8) {
    const current=await db.batch(statements.slice(i,i+8));
    if(current.some(r=>!r.success)) throw new Error('D1 batch failed');
    results.push(...current);
  }
  return results;
}
