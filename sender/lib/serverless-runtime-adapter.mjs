/** Fixed owner-only /manage/run transport. No tool argument supplies code, a URL,
 * destination or identity. Sources are the internal reviewed Site bundle or a
 * bounded snapshot fetched from this same native project after cutover.
 * A local permanent ownership journal prevents legacy fallback after rollback.
 * HTTP cancellation does not cancel native execution; uncertainty NEVER resends.
 */
import { exchangeTiming } from './reply-timing.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { validateReceiptV2, validateContent, canonicalJson, compilePayload } from '../serverless/tgcloud/lib/ux-contract.js';
import { runtimeSources } from './serverless-runtime-bundle.mjs';
const MODULE='endpoints/dotBridge';
const SOURCE_KEYS=['endpoints/dotBridge','lib/dotBridge'];
import {validApprovalRequest,validActionHash} from '../serverless/tgcloud/lib/approvals.js';
const RECEIPT_ACTIONS=['artifact','approval','consume_approval','approval_status'];
const OPERATIONS=[...RECEIPT_ACTIONS,'reply','complete','begin','keep','end','notify','status'];
const EVENT_OPS=[...RECEIPT_ACTIONS,'reply','complete','begin','keep','end'];
const ONCE=['artifact','approval','reply','complete','notify'];
const SETTLED_STATES=new Set(['sent','settled','not_attempted']);
const NO_EFFECT_CODES={complete:new Set(['confirmed_reply_required']),keep:new Set(['response_not_started','response_already_finished','response_activity_expired','status_storage_required','indicator_kind_mismatch','invalid_runtime_arguments']),end:new Set(['status_storage_required']),begin:new Set(['response_already_finished','response_activity_expired','status_storage_required','indicator_kind_mismatch','invalid_runtime_arguments'])};
const PROOF_KEYS=['v','bot_id','chat_id','sender_id','message_id','update_id','message_date','received_at','text_sha256'];
const STATES=['sent','rejected','ambiguous','not_started'];
const CODES=new Set(['approval_pending','approval_unavailable','approval_mismatch','approval_consumed','approval_expired','artifact_mismatch','status_storage_required','status_storage_invalid','indicator_kind_mismatch','rich_fallback_too_long','invalid_ux_payload','native_ux_route_required','ux_not_active','unsupported_receipt_source','verified_route_required','topic_route_required','topic_unavailable','verified_historical_route_required','bot_identity_changed','bridge_not_active','bridge_operation_in_progress','bridge_storage_unavailable','completion_already_attempted_with_other_text','confirmed_reply_required','draft_outcome_uncertain','edit_outcome_storage_uncertain','invalid_bridge_receipt','invalid_runtime_arguments','management_binding_mismatch','management_contract_required','notification_key_content_mismatch','operation_lock_lost','owner_not_configured','receipt_binding_mismatch','reply_already_attempted_with_other_text','response_activity_expired','response_already_finished','response_not_started','send_outcome_storage_uncertain','stale_bridge_receipt','telegram_auth_failed','telegram_conflict','telegram_network_uncertain','telegram_rate_limited','telegram_rejected','telegram_response_uncertain','verified_receipt_proof_required','unexpected_receipt_proof','serverless_response_invalid','serverless_response_too_large','serverless_response_interrupted','serverless_network_uncertain','serverless_redirect_refused','serverless_access_rejected','serverless_request_rejected','serverless_outcome_storage_uncertain','serverless_runtime_failure','serverless_runtime_reconciliation_required']);
const REASONS=new Set(['reply_message_not_found','chat_not_found','bot_blocked','user_deactivated','unclassified_telegram_rejection']);
const record=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const has=(v,k)=>Object.prototype.hasOwnProperty.call(v,k);
const only=(v,keys)=>record(v)&&Object.keys(v).every(k=>keys.includes(k));
const positive=v=>Number.isSafeInteger(v)&&v>0;
const nonnegative=v=>Number.isSafeInteger(v)&&v>=0;
const digest=v=>createHash('sha256').update(v).digest('hex');
const validHash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const validKey=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,80}$/.test(v);
const text=v=>typeof v==='string'&&v.length<=4000;
const fullText=v=>text(v)&&v.trim().length>0;
const fail=code=>({ok:false,code,automatic_retry_allowed:false});
const uncertain=code=>({...fail(code),status:'ambiguous'});
const handled=result=>({handled:true,result});
const legacy=()=>({handled:false,requires_legacy:true});
const mismatch=operation=>({artifact:'artifact_mismatch',approval:'approval_mismatch',reply:'reply_already_attempted_with_other_text',complete:'completion_already_attempted_with_other_text',notify:'notification_key_content_mismatch'})[operation];
class SafeError extends Error {constructor(code){super(code);this.code=code;}}
const reject=code=>{throw new SafeError(code);};
export function validServerlessRuntimeArgs(operation,args){
 if(!OPERATIONS.includes(operation)||!record(args))return false;
 if(operation==='approval')return validApprovalRequest(args);
 if(['consume_approval','approval_status'].includes(operation))return only(args,['action_hash'])&&validActionHash(args.action_hash);
 if(operation==='artifact')return only(args,['artifact_hash'])&&validActionHash(args.artifact_hash);
 if(operation==='status')return only(args,['notification_key'])&&(!has(args,'notification_key')||validKey(args.notification_key));
 if(ONCE.includes(operation)&&has(args,'content'))return only(args,operation==='notify'?['notification_key','content','topic_key']:['content'])&&validateContent(args.content)&&!has(args,'text')&&(operation==='notify'?validKey(args.notification_key)&&(!has(args,'topic_key')||validKey(args.topic_key)):true);
 if(operation==='notify')return only(args,['notification_key','text'])&&Object.keys(args).length===2&&validKey(args.notification_key)&&fullText(args.text);
 if(operation==='end')return only(args,['reason'])&&Object.keys(args).length===1&&['finished','waiting'].includes(args.reason);
 if(operation==='begin'||operation==='keep')return only(args,['text','kind'])&&(!has(args,'kind')||['draft','typing'].includes(args.kind))&&(!has(args,'text')||text(args.text))&&!(args.kind==='typing'&&has(args,'text'));
 return only(args,['text'])&&Object.keys(args).length===1&&fullText(args.text);
}
function validateProof(proof,bound,operation,now){
 if(proof===undefined){if(EVENT_OPS.includes(operation))reject('verified_receipt_proof_required');return;}
 if(operation==='notify')reject('unexpected_receipt_proof');
 if(proof?.v===2?!validateReceiptV2(proof):!only(proof,PROOF_KEYS)||Object.keys(proof).length!==PROOF_KEYS.length||proof.v!==1||PROOF_KEYS.slice(1,8).some(k=>!positive(proof[k]))||!validHash(proof.text_sha256))reject('invalid_bridge_receipt');
 const seconds=Math.floor(now/1000);
 if(proof.received_at<seconds-86400||proof.received_at>seconds+60||proof.message_date>proof.received_at+60)reject('stale_bridge_receipt');
 if(proof.bot_id!==bound.bot_id||proof.chat_id!==bound.chat_id||proof.sender_id!==bound.sender_id||proof.chat_id!==proof.sender_id)reject('receipt_binding_mismatch');
}
function sourceSnapshot(sources,nativeProject=false){
 if(nativeProject){
  if(!record(sources)||!sources[MODULE]||Object.keys(sources).length>128)reject('serverless_runtime_bundle_unavailable');
  const entries=Object.entries(sources),encoder=new TextEncoder();let total=0;
  for(const [key,source] of entries){
   if(!/^(?:schema|tasks\/dotRecover|(?:handlers|endpoints)\/[A-Za-z0-9_-]+|lib\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*)(?![\s\S])/.test(key)||typeof source!=='string')reject('serverless_runtime_bundle_unavailable');
   const size=encoder.encode(source).length;total+=size;if(size>262144||total>786432)reject('serverless_runtime_bundle_unavailable');
  }
  return Object.fromEntries(entries);
 }
 // Baseline v1 and prior contract-only snapshots remain exact closed sets.
 // Current rich UX code is admitted only with its exact nine-module map;
 // a missing, substituted or additional compiler dependency never widens admission.
 if(!record(sources))reject('serverless_runtime_bundle_unavailable');
 const candidates=[SOURCE_KEYS,[...SOURCE_KEYS,'lib/ux-contract'],Object.keys(runtimeSources)];
 const keys=candidates.find(keys=>Object.keys(sources).length===keys.length&&keys.every(key=>typeof sources[key]==='string'&&sources[key]));
 if(!keys)reject('serverless_runtime_bundle_unavailable');
 if(keys.length===Object.keys(runtimeSources).length&&keys.some(key=>sources[key]!==runtimeSources[key]))reject('serverless_runtime_bundle_unavailable');
 if(keys.length===SOURCE_KEYS.length+1&&sources['lib/ux-contract']!==runtimeSources['lib/ux-contract'])reject('serverless_runtime_bundle_unavailable');
 if(keys.reduce((n,key)=>n+new TextEncoder().encode(sources[key]).length,0)>1048576)reject('serverless_runtime_bundle_unavailable');
 return Object.fromEntries(keys.map(key=>[key,sources[key]]));
}
function sanitizeEnd(value){
 if(record(value)&&value.ok===false)return sanitizeOutcome(value);
 if(!only(value,['ok','state','generation','telegram_contacted'])||Object.keys(value).length!==4||value.ok!==true||!['finished','waiting'].includes(value.state)||!nonnegative(value.generation)||value.telegram_contacted!==false)reject('serverless_response_invalid');
 return {ok:true,state:value.state,generation:value.generation,telegram_contacted:false};
}
// Native wait preserves an already finished indication. That stronger terminal
// proof satisfies waiting, but waiting can never satisfy requested completion.
// Use one predicate for both the end row and its own operation anchor.
function corroboratesEnd(row,event){
 const terminal=event?.indication;
 if(row?.operation!=='end'||event?.operation_locked!==false||terminal?.ok!==true||!['finished','waiting'].includes(terminal.state))return false;
 return row.text_hash===digest('end:'+terminal.state)||(terminal.state==='finished'&&row.text_hash===digest('end:waiting'));
}
function sanitizeOutcome(value,{hash=false}={}){
 if(!record(value)||typeof value.ok!=='boolean')reject('serverless_response_invalid');
 const out={ok:value.ok,automatic_retry_allowed:false};
 if(has(value,'status')){if(!['sent','rejected','ambiguous','sending'].includes(value.status))reject('serverless_response_invalid');out.status=value.status==='sending'?'ambiguous':value.status;}
 if(out.status==='sent'&&(!value.ok||!positive(value.telegram_message_id)))reject('serverless_response_invalid');
 if(out.status&&out.status!=='sent'&&value.ok)reject('serverless_response_invalid');
 if(out.status==='sent'&&!value.replayed&&positive(value.telegram_sent_at_s))out.telegram_sent_at_s=value.telegram_sent_at_s;
 if(has(value,'telegram_message_id'))out.telegram_message_id=positive(value.telegram_message_id)?value.telegram_message_id:null;
 if(has(value,'code'))out.code=value.code===null?null:CODES.has(value.code)?value.code:'serverless_runtime_failure';
 if(has(value,'telegram_http_status'))out.telegram_http_status=[400,401,403,404,409,429].includes(value.telegram_http_status)?value.telegram_http_status:null;
 if(has(value,'rejection_reason'))out.rejection_reason=REASONS.has(value.rejection_reason)?value.rejection_reason:null;
 if(typeof value.replayed==='boolean')out.replayed=value.replayed;
 for(const key of ['read_indication','thinking'])if(has(value,key)){if(!STATES.includes(value[key])&&value[key]!=='sending')reject('serverless_response_invalid');out[key]=value[key]==='sending'?'ambiguous':value[key];}
 if([5,30].includes(value.expires_after_seconds))out.expires_after_seconds=value.expires_after_seconds;
 if(nonnegative(value.expires_in_ms)&&value.expires_in_ms<=30000)out.expires_in_ms=value.expires_in_ms;
 if(nonnegative(value.refresh_after_ms)&&value.refresh_after_ms<=15000)out.refresh_after_ms=value.refresh_after_ms;
 if(hash&&validHash(value.text_hash))out.text_hash=value.text_hash;
 return out;
}
// Only an actual response from the fixed native module proves these outcomes.
// A rejected reaction plus a confirmed draft is finished, not an unknown draft.
// Preconditions happen before a native send/edit reservation, so a corrected
// later invocation is allowed; transport failures never enter either category.
function resultState(operation,result){
 if(operation==='end'&&result.ok)return 'settled';
 if(result.ok)return 'sent';
 if(!has(result,'status')&&!has(result,'thinking')&&!has(result,'read_indication')&&!has(result,'telegram_message_id')&&NO_EFFECT_CODES[operation]?.has(result.code))return 'not_attempted';
 if(['begin','keep'].includes(operation)&&!has(result,'status')&&result.read_indication==='rejected'&&result.thinking==='sent'&&!result.code)return 'settled';
 return result.status==='rejected'?'rejected':'ambiguous';
}
function sanitizeStatus(value){
 if(!record(value)||value.ok!==true) return sanitizeOutcome(value);
 const out={ok:true,automatic_retry_allowed:false,telegram_contacted:false};
 for(const key of ['standalone_send_available','owner_verified','bridge_active','found'])if(typeof value[key]==='boolean')out[key]=value[key];
 for(const key of ['attempt_count','total_attempt_count','locked_event_count'])if(nonnegative(value[key]))out[key]=value[key];
 if(has(value,'outcome'))out.outcome=value.outcome===null?null:sanitizeOutcome(value.outcome,{hash:true});
 if(has(value,'event')){
  if(!record(value.event)||typeof value.event.operation_locked!=='boolean')reject('serverless_response_invalid');
  out.event={operation_locked:value.event.operation_locked};
  if(has(value.event,'indication'))out.event.indication=value.event.indication===null?null:sanitizeEnd(value.event.indication);
  for(const key of ['reply','completion'])out.event[key]=value.event[key]==null?null:sanitizeOutcome(value.event[key],{hash:true});
  if(value.event.progress==null)out.event.progress=null;
  else{
   const p=value.event.progress;if(!record(p)||!STATES.includes(p.read_indication)||!STATES.includes(p.thinking))reject('serverless_response_invalid');
   out.event.progress={read_indication:p.read_indication,thinking:p.thinking};
   for(const key of ['began_at','last_draft_at'])if(nonnegative(p[key]))out.event.progress[key]=p[key];
  }
 }
 return out;
}
function publicResult(result){
 const copy={...result};delete copy.text_hash;delete copy.telegram_sent_at_s;
 if(copy.outcome)copy.outcome=publicResult(copy.outcome);
 if(copy.event)copy.event={...copy.event,reply:copy.event.reply?publicResult(copy.event.reply):null,completion:copy.event.completion?publicResult(copy.event.completion):null};
 return copy;
}
async function boundedJson(response){
 const reader=response.body?.getReader();if(!reader)reject('serverless_response_invalid');
 let size=0;const chunks=[];
 try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>1048576){try{await reader.cancel();}catch{}reject('serverless_response_too_large');}chunks.push(value);}}
 catch(error){throw error instanceof SafeError?error:new SafeError('serverless_response_interrupted');}
 const data=new Uint8Array(size);let offset=0;for(const chunk of chunks){data.set(chunk,offset);offset+=chunk.byteLength;}
 let body;try{body=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(data));}catch{reject('serverless_response_invalid');}
 if(!record(body)||body.ok!==true||!record(body.result)||!record(body.result.result))reject('serverless_response_invalid');
 return body.result.result;
}
/** Passive route metadata. Never contacts Telegram or reveals ownership keys. */
export async function serverlessRuntimeRouteStatus({db,userId}){
 try{const row=await db.prepare('SELECT mode FROM telegram_serverless_route_state WHERE singleton=1 AND user_id=?').bind(userId).first();return {serverless_runtime_mode:!row?'legacy':['active','paused','legacy','initializing','initialization_failed'].includes(row.mode)?row.mode:'unavailable'};}
 catch{return {serverless_runtime_mode:'unavailable'};}
}
/** Existing notification-status tool stays passive, including after rollback.
 * attempt_count counts remote notification reservations, not ownership markers.
 */
export async function readServerlessNotificationStatus({db,userId,notification_key}){
 try{
  if(notification_key!==undefined&&!validKey(notification_key))return fail('invalid_runtime_arguments');
  const owner=await db.prepare('SELECT user_id FROM probe_owner WHERE singleton=1').first();
  if(!userId||owner?.user_id!==userId)return fail('site_owner_not_bound');
  const count=await db.prepare("SELECT count(*) AS count FROM telegram_serverless_transport WHERE user_id=? AND kind='notify' AND operation='notify'").bind(userId).first();
  const result={ok:true,attempt_count:Number(count?.count??0),telegram_contacted:false,automatic_retry_allowed:false};
  if(notification_key!==undefined){
   const base='notify:'+notification_key;
   const owned=await db.prepare('SELECT user_id FROM telegram_serverless_transport WHERE key=?').bind(base).first();
   if(owned&&owned.user_id!==userId)return fail('serverless_transport_journal_invalid');
   const row=await db.prepare('SELECT * FROM telegram_serverless_transport WHERE key=? AND user_id=?').bind(base+'/notify',userId).first();
   let outcome=null;
   if(row){try{outcome={...publicResult(sanitizeOutcome(JSON.parse(row.result_json))),replayed:true};}catch{outcome={...uncertain('serverless_outcome_storage_uncertain'),replayed:true};}}
   Object.assign(result,{remote_owned:!!owned,found:!!row,outcome});
  }
  return result;
 }catch{return fail('serverless_storage_unavailable');}
}
export async function runServerlessRuntime(operation,args,{db,userId,bound,proof,token,sources,nativeProject=false,loadNativeSources,fetcher=fetch,now=Date.now,inspectOnly=false,uploadArtifact}){
 if(inspectOnly&&(operation!=='status'||!proof||Object.keys(args??{}).length))return handled(fail('invalid_runtime_arguments'));
 if(!validServerlessRuntimeArgs(operation,args))return handled(fail('invalid_runtime_arguments'));
 let anchor=null,opRow=null,lockedState=null;
 const get=async(query,...values)=>db.prepare(query).bind(...values).first();
 const run=async(query,...values)=>db.prepare(query).bind(...values).run();
 const timestamp=()=>new Date(now()).toISOString();
 try{
  const owner=await get('SELECT user_id FROM probe_owner WHERE singleton=1');
  if(typeof userId!=='string'||!userId||owner?.user_id!==userId)reject('site_owner_not_bound');
  const stored=await get('SELECT bot_id,chat_id,sender_id FROM telegram_binding WHERE singleton=1 AND user_id=?',userId);
  if(!record(bound)||!positive(stored?.bot_id)||!positive(stored?.chat_id)||stored.chat_id!==stored.sender_id||['bot_id','chat_id','sender_id'].some(k=>stored[k]!==bound[k]))reject('telegram_binding_mismatch');
  validateProof(proof,bound,operation,now());
  const kind=proof?'event':'notify';
  const eventKey=proof?`${bound.bot_id}:${proof.update_id}`:null;
  const baseKey=proof?'event:'+eventKey:args.notification_key?'notify:'+args.notification_key:null;
  const opKey=baseKey+'/'+operation;
  const readAnchor=()=>baseKey?get('SELECT * FROM telegram_serverless_transport WHERE key=?',baseKey):null;
  anchor=await readAnchor();
  const modeRow=await get('SELECT mode FROM telegram_serverless_route_state WHERE singleton=1 AND user_id=?',userId);
  const mode=modeRow?.mode??'legacy';
  if(!['active','paused','legacy'].includes(mode))reject('serverless_runtime_route_invalid');
  if(!anchor&&mode!=='active')return legacy();
  const legacyExists=async()=>{
   if(proof){for(const table of ['telegram_bridge_outbox','telegram_bridge_progress','telegram_bridge_completion','telegram_voice_test_outbox'])if(await get(`SELECT 1 AS found FROM ${table} WHERE event_key=? AND user_id=?`,eventKey,userId))return true;return false;}
   return !!(args.notification_key&&await get('SELECT 1 AS found FROM telegram_owner_outbox WHERE notification_key=? AND user_id=?',args.notification_key,userId));
  };
  if(!anchor&&await legacyExists())return legacy();
  if(anchor&&(anchor.user_id!==userId||anchor.operation!=='owner'||anchor.base_key!==baseKey||anchor.kind!==kind))reject('serverless_transport_journal_invalid');
  const allRows=async()=>{const r=await db.prepare("SELECT * FROM telegram_serverless_transport WHERE base_key=? AND user_id=? AND operation<>'owner'").bind(baseKey,userId).all();return r.results;};
  const readOp=()=>get('SELECT * FROM telegram_serverless_transport WHERE key=? AND user_id=?',opKey,userId);
  opRow=baseKey&&operation!=='status'?await readOp():null;
  const ux=has(args,'content'),plainUx=proof&&has(args,'text')&&ONCE.includes(operation)&&(proof.v===2||operation==='complete'&&!!await get('SELECT transport_key FROM telegram_ux_attempt_metadata WHERE transport_key=? AND user_id=?','event:'+eventKey+'/reply',userId)),sidecar=ux||plainUx;
  const requestContent=ux?args.content:plainUx?{kind:'plain',text:args.text}:null;
  let wireArgs=args,uxPayload=null,uxHash=null;
  const readMetadata=()=>get('SELECT * FROM telegram_ux_attempt_metadata WHERE transport_key=?',opKey);
  const metadata=sidecar?await readMetadata():null;
  if(ux && opRow && !metadata)return handled(fail(mismatch(operation)));
  if(sidecar && metadata) {
   if(!opRow || metadata.user_id!==userId || metadata.payload_version!==2 || metadata.content_kind!==requestContent.kind || metadata.topic_key!==(args.topic_key??null))return handled(fail(mismatch(operation)));
   try {uxPayload={v:2,operation,request_key:proof?eventKey:args.notification_key,route:JSON.parse(metadata.route_json),reply_message_id:metadata.reply_message_id,content:requestContent,question:null};uxHash=(await compilePayload(uxPayload)).payload_sha256;}catch{return handled(fail(mismatch(operation)));}
   if(uxHash!==metadata.payload_sha256 || (operation==='reply' && proof?.v===2 && canonicalJson(uxPayload.route)!==canonicalJson(proof.route)))return handled(fail(mismatch(operation)));
  }
  let textHash=operation==='artifact'?args.artifact_hash:operation==='approval'?digest(JSON.stringify([args.action_hash,args.ttl_seconds])):operation==='end'?digest('end:'+args.reason):ux?uxHash:has(args,'text')?digest(args.text):null;
  if(opRow&&opRow.state!=='not_attempted'&&ONCE.includes(operation)&&opRow.text_hash!==textHash)return handled(fail(mismatch(operation)));
  const savedResult=row=>{try{
   const result=operation==='end'?sanitizeEnd(JSON.parse(row.result_json)):sanitizeOutcome(JSON.parse(row.result_json));
   // A settled weaker reason is not new mutation authority. Preserve the row
   // and every older anchor; callers may still use the independent final slot.
   if(operation==='end' && result.ok && args.reason==='finished' && result.state!=='finished')return fail('response_end_reason_mismatch');
   return publicResult(result);
  }catch{return uncertain('serverless_outcome_storage_uncertain');}};
  if(operation==='end'&&opRow?.state==='settled')return handled(savedResult(opRow));
  if(plainUx&&opRow&&!metadata&&opRow.state==='not_attempted')return handled({...savedResult(opRow),replayed:true});
  if(opRow&&ONCE.includes(operation)&&opRow.state==='sent')return handled({...savedResult(opRow),replayed:true});
  if(ux&&!opRow){if((await get('SELECT enabled FROM telegram_ux_feature_state WHERE singleton=1 AND user_id=?',userId))?.enabled!==1)return handled(fail('ux_not_active'));}
  if(mode!=='active'&&!inspectOnly){
   if(operation==='status'&&anchor){const rows=await allRows();const selected=rows.find(r=>r.operation==='notify');return handled({ok:true,found:!!selected,outcome:selected?{...savedResult(selected),replayed:true}:null,serverless_runtime_paused:true,telegram_contacted:false,automatic_retry_allowed:false});}
   return handled(fail('serverless_runtime_paused'));
  }
  const match=typeof token==='string'&&token===token.trim()&&token.match(/^(app[0-9]{1,20}):[A-Za-z0-9_-]{1,256}$/);
  if(!match)reject('serverless_management_secret_missing_or_invalid');
  // Resolve project code only after local replay/legacy ownership decisions.
  if(loadNativeSources){const project=await loadNativeSources();if(!project.ok)return handled(project);sources=project.sources;nativeProject=true;}
  if(RECEIPT_ACTIONS.includes(operation) && !nativeProject)return handled(fail('native_ux_route_required'));
  const bundled=sourceSnapshot(sources,nativeProject);
  if(sidecar && !opRow && (!nativeProject && (Object.keys(bundled).length!==Object.keys(runtimeSources).length || Object.keys(runtimeSources).some(key=>bundled[key]!==runtimeSources[key]))))reject('serverless_runtime_bundle_unavailable');
  const ctx={contract:'dot-bridge-management-v1',owner_id:userId,bot_id:bound.bot_id,...(proof?{receipt_proof:Object.fromEntries((proof.v===2?[...PROOF_KEYS,'route','source']:PROOF_KEYS).map(k=>[k,proof[k]]))}:{})};
  const request=async(op,input)=>{
   let timer;const controller=new AbortController();
   const task=(async()=>{
    let response;try{response=await fetcher('https://cloud.telegram.org/'+match[1]+'/manage/run',{method:'POST',redirect:'manual',signal:controller.signal,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({module:MODULE,sources:bundled,args:{operation:op,args:input},ctx})});}catch{reject('serverless_network_uncertain');}
    if(response.status>=300&&response.status<400)reject('serverless_redirect_refused');
    if(response.status===401||response.status===403)reject('serverless_access_rejected');
    if(!response.ok)reject('serverless_request_rejected');
    const raw=await boundedJson(response);
    if(op==='authorize_artifact') {
     if(raw.ok!==true)return sanitizeOutcome(raw);
     const route=proof.v===2?proof.route:{kind:'legacy_general'};
     if(raw.artifact_hash!==args.artifact_hash || canonicalJson(raw.route)!==canonicalJson(route))reject('serverless_response_invalid');
     return {ok:true,route};
    }
    if(op==='approval_status') {
     if(raw.ok!==true)return sanitizeOutcome(raw);
     if(!['pending','decided','consumed','expired','ambiguous'].includes(raw.state)||raw.action_hash!==args.action_hash||!positive(raw.expires_at_ms)||!Number.isInteger(raw.retry_after_seconds)||raw.retry_after_seconds<0||raw.retry_after_seconds>5)reject('serverless_response_invalid');
     return {ok:true,state:raw.state,action_hash:raw.action_hash,expires_at_ms:raw.expires_at_ms,retry_after_seconds:raw.retry_after_seconds};
    }
    if(op==='consume_approval') {
     if(raw.ok!==true)return sanitizeOutcome(raw);
     if(raw.action_hash!==args.action_hash||!['approve','deny'].includes(raw.decision))reject('serverless_response_invalid');
     return {ok:true,action_hash:raw.action_hash,decision:raw.decision};
    }
    if(op==='resolve_ux_payload') {
     if(!record(raw)||raw.ok!==true)return sanitizeOutcome(raw);
     if(!only(raw,['ok','payload','payload_sha256'])||Object.keys(raw).length!==3||!validHash(raw.payload_sha256))reject('serverless_response_invalid');
     let compiled;try{compiled=await compilePayload(raw.payload);}catch{reject('serverless_response_invalid');}
     if(compiled.payload_sha256!==raw.payload_sha256)reject('serverless_response_invalid');
     return {ok:true,payload:JSON.parse(compiled.canonical_json),payload_sha256:compiled.payload_sha256};
    }
    return op==='status'?sanitizeStatus(raw):op==='end'?sanitizeEnd(raw):sanitizeOutcome(raw);
   })();
   try{return await Promise.race([task,new Promise((_,rejectTimeout)=>{timer=setTimeout(()=>{controller.abort();rejectTimeout(new SafeError('serverless_network_uncertain'));},8000);})]);}
   finally{clearTimeout(timer);}
  };
  if(operation==='consume_approval'||operation==='approval_status') {
   if(anchor?.state!=='owned')return handled(fail('serverless_runtime_reconciliation_required'));
   return handled(await request(operation,args));
  }
  const reconcile=async()=>{
   const snapshot=await request('status',kind==='notify'?{notification_key:args.notification_key}:{});
   if(!snapshot.ok)return snapshot;
   const oldAnchor=await readAnchor();
   if(!oldAnchor)return snapshot;
   const rows=await allRows();
   for(const row of rows){
    if(SETTLED_STATES.has(row.state))continue;
    if(row.operation==='end'){
     const remote=snapshot.event?.indication;
     if(corroboratesEnd(row,snapshot.event))await run("UPDATE telegram_serverless_transport SET state='settled',result_json=?,updated_at=? WHERE key=? AND user_id=? AND state IN ('sending','ambiguous')",JSON.stringify(remote),timestamp(),row.key,userId);
     continue;
    }
    if(!ONCE.includes(row.operation))continue;
    const remote=row.operation==='notify'?snapshot.outcome:row.operation==='reply'?snapshot.event?.reply:row.operation==='complete'?snapshot.event?.completion:null;
    if(!remote||remote.text_hash!==row.text_hash||(kind==='event'&&snapshot.event?.operation_locked!==false))continue;
    if(!['sent','rejected'].includes(remote.status))continue;
    const clean=publicResult(remote);
    await run("UPDATE telegram_serverless_transport SET state=?,result_json=?,updated_at=? WHERE key=? AND user_id=? AND state<>'sent'",remote.status,JSON.stringify(clean),timestamp(),row.key,userId);
   }
   const remaining=(await allRows()).some(row=>!SETTLED_STATES.has(row.state));
   const pendingOperation=oldAnchor.state.split(':')[1];
   const pendingRow=rows.find(row=>row.operation===pendingOperation);
   const pendingRemote=pendingOperation==='notify'?snapshot.outcome:pendingOperation==='reply'?snapshot.event?.reply:pendingOperation==='complete'?snapshot.event?.completion:null;
   const endCorroborated=pendingOperation==='end'&&corroboratesEnd(pendingRow,snapshot.event);
   const corroborated=endCorroborated||ONCE.includes(pendingOperation)&&pendingRow&&pendingRemote?.status==='sent'&&pendingRemote.text_hash===pendingRow.text_hash&&(kind!=='event'||snapshot.event?.operation_locked===false);
   // Draft uncertainty has no per-invocation proof: an earlier confirmed draft
   // must never be mistaken for the timed-out keep. Such rows stay fenced.
   if(corroborated&&!remaining)await run("UPDATE telegram_serverless_transport SET state='owned',result_json=NULL,updated_at=? WHERE key=? AND user_id=? AND state=?",timestamp(),baseKey,userId,oldAnchor.state);
   return snapshot;
  };
  if(operation==='status'){
   const snapshot=anchor&&!inspectOnly?await reconcile():await request('status',args);
   if(inspectOnly&&snapshot.ok&&!snapshot.event)reject('serverless_response_invalid');
   return handled(publicResult(snapshot));
  }
  if(anchor&&anchor.state!=='owned'){
   await reconcile();
   const saved=await readOp();
   if(operation==='end'&&saved?.state==='settled')return handled(savedResult(saved));
   if(saved&&ONCE.includes(operation)&&saved.state==='sent')return handled({...savedResult(saved),replayed:true});
   return handled(saved&&ONCE.includes(operation)?{...savedResult(saved),replayed:true}:uncertain('serverless_runtime_reconciliation_required'));
  }
  if(opRow&&!SETTLED_STATES.has(opRow.state)){
   await reconcile();const saved=await readOp();
   if(operation==='end'&&saved?.state==='settled')return handled(savedResult(saved));
   return handled(saved&&ONCE.includes(operation)?{...savedResult(saved),replayed:true}:uncertain('serverless_runtime_reconciliation_required'));
  }
  if(sidecar && !opRow) {
   const ready=ux?await get('SELECT enabled FROM telegram_ux_feature_state WHERE singleton=1 AND user_id=?',userId):null;
   if(ux&&ready?.enabled!==1)return handled(fail('ux_not_active'));
   const resolved=await request('resolve_ux_payload',{operation,content:requestContent,...(operation==='notify'?{notification_key:args.notification_key,...(has(args,'topic_key')?{topic_key:args.topic_key}:{})}:{})});
   if(!resolved.ok)return handled(publicResult(resolved));
   uxPayload=resolved.payload;uxHash=resolved.payload_sha256;
   if(uxPayload.operation!==operation || uxPayload.request_key!==(proof?eventKey:args.notification_key) || canonicalJson(uxPayload.content)!==canonicalJson(requestContent) || uxPayload.question!==null || (operation==='reply'&&(uxPayload.reply_message_id!==proof.message_id || (proof.v===2&&canonicalJson(uxPayload.route)!==canonicalJson(proof.route)))))reject('serverless_response_invalid');
   textHash=ux?uxHash:digest(args.text);if(ux)wireArgs={payload:uxPayload,payload_sha256:uxHash};
  }
  if(!anchor){
   // Atomic final check prevents claiming a key with already recorded legacy
   // work. The caller additionally fences legacy event mutations with its lease.
   const legacyGuards=proof?['telegram_bridge_outbox','telegram_bridge_progress','telegram_bridge_completion','telegram_voice_test_outbox'].map(table=>`NOT EXISTS (SELECT 1 FROM ${table} WHERE event_key=? AND user_id=?)`).join(' AND '):'NOT EXISTS (SELECT 1 FROM telegram_owner_outbox WHERE notification_key=? AND user_id=?)';
   const legacyParams=proof?Array.from({length:4},()=>[eventKey,userId]).flat():[args.notification_key,userId];
   await run(`INSERT OR IGNORE INTO telegram_serverless_transport (key,base_key,user_id,kind,operation,text_hash,state,result_json,created_at,updated_at) SELECT ?,?,?,?,'owner',NULL,'owned',NULL,?,? WHERE EXISTS (SELECT 1 FROM telegram_serverless_route_state WHERE singleton=1 AND user_id=? AND mode='active') AND ${legacyGuards}`,baseKey,baseKey,userId,kind,timestamp(),timestamp(),userId,...legacyParams);
   anchor=await readAnchor();if(!anchor)return legacy();
   if(anchor.user_id!==userId||anchor.operation!=='owner'||anchor.base_key!==baseKey||anchor.kind!==kind)reject('serverless_transport_journal_invalid');
  }
  lockedState='sending:'+operation+':'+randomUUID();
  const acquired=await run("UPDATE telegram_serverless_transport SET state=?,updated_at=? WHERE key=? AND user_id=? AND state='owned' AND EXISTS (SELECT 1 FROM telegram_serverless_route_state WHERE singleton=1 AND user_id=? AND mode='active')",lockedState,timestamp(),baseKey,userId,userId);
  if(Number(acquired.meta?.changes)!==1)return handled(uncertain('serverless_runtime_reconciliation_required'));
  // Re-read after acquiring: a different call can have completed since the
  // optimistic read above. The same irreversible operation must not be reset.
  opRow=await readOp();
  if(operation==='end'&&opRow?.state==='settled'){await run("UPDATE telegram_serverless_transport SET state='owned',updated_at=? WHERE key=? AND user_id=? AND state=?",timestamp(),baseKey,userId,lockedState);return handled(savedResult(opRow));}
  if(opRow&&opRow.state!=='not_attempted'&&ONCE.includes(operation)){
   if(opRow.state==='sent')await run("UPDATE telegram_serverless_transport SET state='owned',updated_at=? WHERE key=? AND user_id=? AND state=?",timestamp(),baseKey,userId,lockedState);
   if(opRow.text_hash!==textHash)return handled(fail(mismatch(operation)));
   return handled({...savedResult(opRow),replayed:true});
  }
  if(sidecar) {
   if(ux&&(await get('SELECT enabled FROM telegram_ux_feature_state WHERE singleton=1 AND user_id=?',userId))?.enabled!==1)reject('ux_not_active');
   const inserted=await run('INSERT OR IGNORE INTO telegram_ux_attempt_metadata (transport_key,user_id,payload_version,payload_sha256,route_json,content_kind,reply_message_id,topic_key) SELECT ?,?,2,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM telegram_serverless_transport WHERE key=?)',opKey,userId,uxHash,canonicalJson(uxPayload.route),uxPayload.content.kind,uxPayload.reply_message_id,args.topic_key??null,opKey);
   if(Number(inserted.meta?.changes)!==1)reject('serverless_transport_journal_invalid');
   const saved=await readMetadata();
   if(saved?.user_id!==userId||saved.payload_version!==2||saved.payload_sha256!==uxHash||saved.route_json!==canonicalJson(uxPayload.route)||saved.content_kind!==uxPayload.content.kind||saved.reply_message_id!==uxPayload.reply_message_id||saved.topic_key!==(args.topic_key??null))reject('serverless_transport_journal_invalid');
  }
  // A failed reservation or storage acknowledgement leaves the owner locked.
  // It is never reaped or timed out, even if no network request actually began.
  if(opRow){
   const changed=await run("UPDATE telegram_serverless_transport SET text_hash=?,state='sending',result_json=NULL,updated_at=? WHERE key=? AND user_id=? AND state IN ('sent','settled','not_attempted')",textHash,timestamp(),opKey,userId);
   if(Number(changed.meta?.changes)!==1)reject('serverless_transport_journal_invalid');
  }else{
   const inserted=await run("INSERT OR IGNORE INTO telegram_serverless_transport (key,base_key,user_id,kind,operation,text_hash,state,result_json,created_at,updated_at) SELECT ?,?,?,?,?,?,'sending',NULL,?,?",opKey,baseKey,userId,kind,operation,textHash,timestamp(),timestamp());
   if(Number(inserted.meta?.changes)!==1)reject('serverless_transport_journal_invalid');
  }
  opRow=await readOp();
  let result;
  try{if(ux&&(await get('SELECT enabled FROM telegram_ux_feature_state WHERE singleton=1 AND user_id=?',userId))?.enabled!==1)reject('ux_not_active');if(operation==='artifact'){
    const authorized=await request('authorize_artifact',wireArgs);
    result=authorized.ok?await uploadArtifact(authorized.route):authorized;
   }else result=await request(operation,wireArgs);
   if(ONCE.includes(operation)&&result.ok&&result.status!=='sent')reject('serverless_response_invalid');
   if(operation==='end'&&result.ok&&!['finished','waiting'].includes(result.state))reject('serverless_response_invalid');
   if(operation!=='end'&&!ONCE.includes(operation)&&result.ok&&!((result.read_indication==='sent'&&result.thinking==='sent')||nonnegative(result.refresh_after_ms)))reject('serverless_response_invalid');
  }catch(error){result=uncertain(error instanceof SafeError?error.code:'serverless_network_uncertain');}
  let state=resultState(operation,result);
  try{
   // Read-only reconciliation can finish while this HTTP response is delayed.
   // Never overwrite its durable sent proof with a later transport uncertainty.
   const stored=publicResult(result);
   const timing=['reply','artifact'].includes(operation)&&exchangeTiming(result,proof?.message_date,now());
   if(timing)stored.reply_elapsed_s=timing.elapsed_s;
   const written=await run("UPDATE telegram_serverless_transport SET state=?,result_json=?,updated_at=? WHERE key=? AND user_id=? AND state='sending'",state,JSON.stringify(stored),timestamp(),opKey,userId);
   if(Number(written.meta?.changes)!==1){const saved=await readOp();if(!saved)reject('serverless_outcome_storage_uncertain');state=saved.state;result=savedResult(saved);}
   await run('UPDATE telegram_serverless_transport SET state=?,updated_at=? WHERE key=? AND user_id=? AND state=?',SETTLED_STATES.has(state)?'owned':lockedState.replace('sending:','blocked:'),timestamp(),baseKey,userId,lockedState);
  }catch{return handled(uncertain('serverless_outcome_storage_uncertain'));}
  // Keep Telegram's message date ephemeral. Never count persisted or replayed responses as a new exchange.
  if(['reply','artifact'].includes(operation)&&result.ok&&result.status==='sent'&&!result.replayed&&positive(result.telegram_sent_at_s))
   return handled({...publicResult(result),telegram_sent_at_s:result.telegram_sent_at_s});
  return handled(operation==='end' && result.ok && args.reason==='finished' && result.state!=='finished' ? fail('response_end_reason_mismatch') : publicResult(result));
 }catch(error){return handled(lockedState?uncertain(error instanceof SafeError?error.code:'serverless_outcome_storage_uncertain'):fail(error instanceof SafeError?error.code:'serverless_storage_unavailable'));}
}
