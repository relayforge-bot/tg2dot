import {createHash} from 'node:crypto';
/** Internal native-project snapshot reader, never a public tool result.
 * /manage/run requires the complete supplied module space and does not consult
 * deployed sources. This reader returns the current fixed project's source map
 * for the connector's internal use; it never evaluates, deploys or rewrites it.
 * Project-owned code remains trusted code, not sandboxed by these shape checks.
 */
// Native deployment and receipt operations pin exactly these sorted module/source pairs.
export function nativeSourceHash(sources){
 const entries=Object.entries(sources).sort(([a],[b])=>a<b?-1:a>b?1:0);
 return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}
const MAX_RESPONSE_BYTES=1048576;
const MAX_MODULE_BYTES=262144;
const MAX_SOURCE_BYTES=786432;
const MAX_MODULES=128;
const ENTRY='endpoints/dotBridge';
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const fail=code=>({ok:false,code,automatic_retry_allowed:false});
class SafeError extends Error {constructor(code){super(code);this.code=code;}}
const reject=code=>{throw new SafeError(code);};
// Wire module keys omit .js. Only lib permits nested directories. A strict
// end-of-input assertion also rejects trailing newlines accepted by JS `$`.
const MODULE_KEY=/^(?:schema|tasks\/dotRecover|(?:handlers|endpoints)\/[A-Za-z0-9_-]+|lib\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*)(?![\s\S])/;
function cancel(reader){
 if(!reader)return;
 try{Promise.resolve(reader.cancel()).catch(()=>{});}catch{}
}
function validateProject(project){
 if(!Number.isSafeInteger(project.revision)||project.revision<0)reject('serverless_native_project_revision_invalid');
 const modules=project.canonical_modules;
 if(!object(modules))reject('serverless_native_project_modules_invalid');
 const entries=Object.entries(modules);
 if(entries.length===0||entries.length>MAX_MODULES)reject('serverless_native_project_modules_invalid');
 let total=0;const encoder=new TextEncoder();
 for(const [name,source] of entries){
  if(name.length>512||!MODULE_KEY.test(name)||typeof source!=='string')reject('serverless_native_project_module_invalid');
  const bytes=encoder.encode(source).byteLength;total+=bytes;
  if(bytes>MAX_MODULE_BYTES||total>MAX_SOURCE_BYTES)reject('serverless_native_project_sources_too_large');
 }
 if(!Object.hasOwn(modules,ENTRY)||modules[ENTRY].trim().length===0)reject('serverless_native_project_entry_missing');
 // Do not return static assets, logs, diagnostics or arbitrary envelope fields.
 return {ok:true,revision:project.revision,sources:Object.freeze(Object.fromEntries(entries))};
}
/**
 * Read one bounded snapshot from the app fixed by the stored management token.
 * Input and successful output are internal-only. No URL/module/source selector
 * is accepted. Caller must not expose the returned source map to public tools.
 */
export async function readNativeProject(options){
 if(!object(options)||Object.keys(options).some(key=>!['token','fetcher'].includes(key)))return fail('serverless_native_project_arguments_invalid');
 const {token,fetcher=fetch}=options;
 if(typeof fetcher!=='function')return fail('serverless_native_project_arguments_invalid');
 const match=typeof token==='string'&&token===token.trim()&&token.match(/^(app[0-9]{1,20}):[A-Za-z0-9_-]{1,256}$/);
 if(!match)return fail('serverless_management_secret_missing_or_invalid');
 const controller=new AbortController();let timer,reader;
 const read=async()=>{
  let response;
  try{response=await fetcher('https://cloud.telegram.org/'+match[1]+'/manage/get',{method:'GET',redirect:'manual',signal:controller.signal,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'}});}
  catch{reject(controller.signal.aborted?'serverless_native_project_timeout':'serverless_network_unavailable');}
  if(controller.signal.aborted){cancel(response?.body);reject('serverless_native_project_timeout');}
  if(response.status>=300&&response.status<400){cancel(response.body);reject('serverless_redirect_refused');}
  if(response.status===401||response.status===403){cancel(response.body);reject('serverless_access_rejected');}
  if(!response.ok){cancel(response.body);reject('serverless_request_rejected');}
  reader=response.body?.getReader();if(!reader)reject('serverless_response_invalid');
  const chunks=[];let size=0;
  try{
   while(true){
    const {done,value}=await reader.read();if(done)break;
    if(controller.signal.aborted)reject('serverless_native_project_timeout');
    size+=value.byteLength;
    if(size>MAX_RESPONSE_BYTES){cancel(reader);reject('serverless_response_too_large');}
    chunks.push(value);
   }
  }catch(error){throw error instanceof SafeError?error:new SafeError(controller.signal.aborted?'serverless_native_project_timeout':'serverless_response_interrupted');}
  finally{try{reader.releaseLock();}catch{}}
  if(controller.signal.aborted)reject('serverless_native_project_timeout');
  const bytes=new Uint8Array(size);let offset=0;
  for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
  let envelope;
  try{envelope=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}catch{reject('serverless_response_invalid');}
  if(!object(envelope)||envelope.ok!==true||!object(envelope.result))reject('serverless_response_invalid');
  return validateProject(envelope.result);
 };
 try{
  const deadline=new Promise((_,rejectTimeout)=>{timer=setTimeout(()=>{controller.abort();cancel(reader);rejectTimeout(new SafeError('serverless_native_project_timeout'));},8000);});
  return await Promise.race([read(),deadline]);
 }catch(error){return fail(error instanceof SafeError?error.code:'serverless_response_invalid');}
 finally{clearTimeout(timer);}
}
