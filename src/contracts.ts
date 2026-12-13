import { z, ZodError } from 'zod';
const CONNECTOR='^source-[a-z0-9]+(?:-[a-z0-9]+)*$';
const WATCH='^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
const connector=z.string().max(64).regex(new RegExp(CONNECTOR));
const watch=z.string().regex(new RegExp(WATCH));
export const checkInput=z.object({connector,watch_key:watch}).strict();
export const statusInput=z.object({watch_key:watch.optional()}).strict();
const watchSchema={type:'string',pattern:WATCH,minLength:36,maxLength:36};
export const TOOLS = {
  check_connector_release: { description: 'Check public Airbyte version and breaking release metadata against your isolated watch baseline. Never determines that an upgrade is safe.', schema: {
    type:'object', properties:{connector:{type:'string',pattern:CONNECTOR,maxLength:64},watch_key:watchSchema}, required:['connector','watch_key'], additionalProperties:false,
  }},
  list_connector_watches: { description: 'Read your latest baseline status free. Anonymous callers must provide the exact private random watch key.', schema: {
    type:'object',properties:{watch_key:watchSchema},additionalProperties:false,
  }},
} as const;
export type Tool = keyof typeof TOOLS;
type Code = 'INVALID_INPUT' | 'UNAUTHORIZED' | 'ORIGIN_FORBIDDEN' | 'PAYLOAD_TOO_LARGE' | 'QUOTA_EXCEEDED' |
  'PAYMENT_UNAVAILABLE' | 'METHOD_NOT_ALLOWED' | 'NOT_FOUND' | 'INTERNAL_ERROR' | 'REQUEST_ABORTED' | 'REQUEST_TIMEOUT' | 'UPSTREAM_SCHEMA' | 'UPSTREAM_TOO_LARGE' | 'UPSTREAM_BLOCKED' | 'UPSTREAM_UNAVAILABLE' | 'UPSTREAM_TIMEOUT' | 'UPSTREAM_NOT_FOUND' | 'UPSTREAM_RATE_LIMITED' | 'WATCH_CONFLICT' | 'WATCH_LIMIT';
export type ErrorBody = {ok:false;billable:false;error_code:Code;message:string;fix_hint:string;retryable:boolean};
export class AppError extends Error {
  constructor(public code:Code, public status:number, message:string, public hint:string, public retryable=false) {super(message);}
}
export function failure(e:unknown): {status:number;body:ErrorBody} {
  const safe = e instanceof AppError ? e : e instanceof ZodError
    ? new AppError('INVALID_INPUT',400,'Input is invalid.','Follow the published tool schema.')
    : new AppError('INTERNAL_ERROR',500,'Request did not complete.','Check service health before retrying.',true);
  return { status:safe.status,body:{ok:false,billable:false,error_code:safe.code,message:safe.message,fix_hint:safe.hint,retryable:safe.retryable} };
}
export async function readJson(req: Request, timeoutMs=5000): Promise<unknown> {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers.get('content-type') ?? ''))
    throw new AppError('INVALID_INPUT',415,'Expected JSON input.','Use Content-Type: application/json.');
  const stream=req.body?.getReader();
  if(!stream) throw new AppError('INVALID_INPUT',400,'Request body is empty.','Send a JSON object.');
  const cap=8192;
  const data=new Uint8Array(cap);
  let size=0;
  let timer:ReturnType<typeof setTimeout>|undefined;
  const deadline=new Promise<never>((_,reject)=>{
    timer=setTimeout(()=>{
      reject(new AppError('REQUEST_TIMEOUT',408,'JSON body did not arrive before the deadline.','Retry with a complete request.',true));
      void stream.cancel().catch(()=>undefined);
    },timeoutMs);
  });
  const read=async()=>{
  try {
    for (;;) {
      const r=await stream.read();
      if (r.done) break;
      if (size+r.value.length>cap) {
        void stream.cancel().catch(()=>undefined);
        throw new AppError('PAYLOAD_TOO_LARGE',413,'Request body exceeds 8192 bytes.','Reduce the request size.');
      }
      data.set(r.value,size);
      size+=r.value.length;
    }
    return JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:false}).decode(data.subarray(0,size))) as unknown;
  } catch (e) {
    if(e instanceof AppError) throw e;
    throw new AppError('INVALID_INPUT',400,'Request is not valid JSON.','Send complete UTF-8 JSON.');
  }
  };
  try {return await Promise.race([read(),deadline]);}
  finally {if(timer!==undefined) clearTimeout(timer);stream.releaseLock();}
}
