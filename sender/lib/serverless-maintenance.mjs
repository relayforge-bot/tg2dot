import {freshProjectBlocker,taskSummary,taskBlocker,webhookBlocker} from './native-readiness.mjs';
/** Fixed management adapter for the existing owner-private Sender Site.
 * Uses the hosted TGCLOUD_MANAGEMENT_TOKEN only inside this fixed adapter.
 * The token has broad upstream powers; this allowlist does NOT narrow its scope.
 */
import { createHash } from 'node:crypto';
import {preflightSources,reservationDiagnosticSources,transportProbeSources} from './serverless-runtime-bundle.mjs';
export const maintenanceTools=[{
  name:'telegram_serverless_maintenance',
  description:'Read-only Telegram Serverless maintenance for the existing verified owner. For initial setup call status before opening Receiver to verify an empty project, its webhook and task queue. Require fresh_install_ready=true. Then verify the bot with inspect_runtime. inspect_runtime executes one bundled read-only capability/getMe probe, checks the existing bot binding, and caches only its redacted diagnostic outcome locally. No supplied code, SQL, module, URL, token, app identity or destination is accepted. Does not deploy, migrate, change webhook, send Telegram messages or create access.',
  inputSchema:{type:'object',properties:{operation:{type:'string',enum:['status','inspect_runtime']}},required:['operation'],additionalProperties:false},
  annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:true},
},{
  name:'telegram_serverless_reservation_diagnostic',
  description:'Mutating fixed no-send diagnostic for the authenticated bound owner. Reserves and finalizes at most one permanent synthetic row in the approved Serverless service table. Executes the real reservation path with all Telegram send/edit/draft capabilities removed; cannot send a message. Repeats only inspect the diagnostic row. Accepts no code, SQL, IDs, URLs, recipient, token or selector. Does not deploy or change webhook.',
  inputSchema:{type:'object',properties:{},additionalProperties:false},
  annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:true},
},{
  name:'telegram_serverless_transport_probe',
  description:'Read-only fixed Serverless HTTP transport probe. Sends only fixed public test markers to the existing receiver redirect-test routes, never credentials, owner messages or update IDs. Reports bounded redirect-behavior booleans and status codes; no caller-selected URL, code, SQL or input. Does not deploy, modify storage, send Telegram messages or change webhook.',
  inputSchema:{type:'object',properties:{},additionalProperties:false},
  annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:true},
}];
export function validReservationDiagnosticArgs(args){return !!args&&typeof args==='object'&&!Array.isArray(args)&&Object.keys(args).length===0;}
export function validMaintenanceArgs(args){return !!args && typeof args==='object' && !Array.isArray(args) && Object.keys(args).length===1 && ['status','inspect_runtime'].includes(args.operation);}
const fail=code=>({ok:false,code,automatic_retry_allowed:false});
const object=value=>value!==null && typeof value==='object' && !Array.isArray(value);
const safeNumber=value=>Number.isSafeInteger(value) && value>=0;
const bool=value=>typeof value==='boolean'?value:null;
const digest=token=>createHash('sha256').update(token).digest('hex');
const matchManagementToken=token=>typeof token==='string'&&token===token.trim()&&token.match(/^(app[0-9]{1,20}):[A-Za-z0-9_-]{1,256}$/);
export async function maintenanceStatus({db,userId,token}){
  const base={serverless_management_supported:true,serverless_management_configured:typeof token==='string'&&token.length>0,serverless_management_verified:false,serverless_management_verification_state:'not_checked',serverless_management_last_checked_at:null,serverless_management_status_code:null,serverless_management_contacted:false};
  if(base.serverless_management_configured&&!matchManagementToken(token)){
    return {...base,serverless_management_status_code:'serverless_management_secret_missing_or_invalid'};
  }
  try{
    const bound=await db.prepare('SELECT bot_id FROM telegram_binding WHERE singleton=1 AND user_id=?').bind(userId).first();
    const row=await db.prepare('SELECT * FROM telegram_serverless_verification WHERE singleton=1 AND user_id=?').bind(userId).first();
    if(!row)return base;
    if(!base.serverless_management_configured||row.secret_hash!==digest(token)||row.bot_id!==bound?.bot_id)return {...base,serverless_management_verification_state:'not_checked_for_current_binding'};
    return {...base,serverless_management_verified:row.state==='verified',serverless_management_verification_state:row.state,serverless_management_last_checked_at:row.checked_at,serverless_management_status_code:row.result_code};
  }catch{return {...base,serverless_management_verification_state:'unavailable',serverless_management_status_code:'verification_cache_unavailable'};}
}
const PROBE_MODULE='endpoints/dotReadOnlyProbe';
// Fixed read-only source, never assembled from model/user arguments or remote code.
const PROBE_SOURCE=`import { api, db, fetch as http } from 'sdk';
export default async function() {
  const me=await api.getMe();
  const value={probe_version:1,bot_id:me.id,
    sdk_db:typeof db==='object' && db!==null,sdk_fetch:typeof http==='function',
    abort_timeout:typeof globalThis.AbortSignal?.timeout==='function',
    web_crypto:typeof globalThis.crypto?.subtle==='object' && globalThis.crypto.subtle!==null,
    set_timeout:typeof globalThis.setTimeout==='function',text_encoder:typeof globalThis.TextEncoder==='function',
    digest_bytes:false,text_encoder_digest:false,random_bytes:false,named_db_read:false,table_count:null,attempt_count:null,canary_found:null,canary_state:null};
  try{value.digest_bytes=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new Uint8Array([97,98,99]))),n=>n.toString(16).padStart(2,'0')).join('')==='ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';}catch{}
  try{value.text_encoder_digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode('abc'))),n=>n.toString(16).padStart(2,'0')).join('')==='ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';}catch{}
  try{value.random_bytes=crypto.getRandomValues(new Uint8Array(16)).length===16;}catch{}
  try{value.named_db_read=(await db.get('SELECT :p0 AS n',{':p0':7}))?.n===7;}catch{}
  try{
    value.table_count=(await db.get("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('dot_bridge_config','dot_bridge_attempts','dot_bridge_progress','dot_bridge_operations')",{}))?.n;
    if(value.table_count===4){
      value.attempt_count=(await db.get('SELECT count(*) AS n FROM dot_bridge_attempts',{}))?.n;
      const row=await db.get('SELECT state FROM dot_bridge_attempts WHERE attempt_key=:p0',{':p0':'notify:serverless_cutover_20261023_01'});
      value.canary_found=!!row;value.canary_state=['sending','sent','rejected','ambiguous'].includes(row?.state)?row.state:null;
    }
  }catch{}
  return value;
}`;
const shape=value=>value===null?'null':Array.isArray(value)?'array':typeof value;
class SafeError extends Error {constructor(code,diagnostic=null){super(code);this.code=code;this.diagnostic=diagnostic;}}
async function boundedJson(response){
  const reader=response.body?.getReader();if(!reader)throw new SafeError('serverless_response_invalid');
  const parts=[];let size=0;
  try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>1048576){try{await reader.cancel();}catch{}throw new SafeError('serverless_response_too_large');}parts.push(value);}}catch(error){throw error instanceof SafeError?error:new SafeError('serverless_response_interrupted');}
  const data=new Uint8Array(size);let offset=0;for(const part of parts){data.set(part,offset);offset+=part.byteLength;}
  let envelope;try{envelope=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(data));}catch{throw new SafeError('serverless_response_invalid');}
  if(!object(envelope)||envelope.ok!==true||!object(envelope.result))throw new SafeError('serverless_response_invalid',{envelope_type:shape(envelope),ok_type:shape(envelope?.ok),result_type:shape(envelope?.result)});
  return envelope.result;
}
export async function runMaintenanceTool(args,context){
  if(!validMaintenanceArgs(args))return fail('invalid_maintenance_arguments');
  return performMaintenance(args,context);
}
export async function runReservationDiagnostic(args,context){
  if(!validReservationDiagnosticArgs(args))return fail('invalid_diagnostic_arguments');
  return performMaintenance({operation:'reservation_diagnostic'},context);
}
export async function runTransportProbe(args,context){
  if(!validReservationDiagnosticArgs(args))return fail('invalid_transport_probe_arguments');
  return performMaintenance({operation:'transport_probe'},context);
}
async function performMaintenance(args,{db,userId,token,fetcher=fetch,freshReceiver}){
  let record=null;
  try{
    const owner=await db.prepare('SELECT user_id FROM probe_owner WHERE singleton=1').first();
    if(!userId||owner?.user_id!==userId)return fail('site_owner_not_bound');
    const bound=await db.prepare('SELECT bot_id FROM telegram_binding WHERE singleton=1 AND user_id=?').bind(userId).first();
    if(!safeNumber(bound?.bot_id)||bound.bot_id<=0)return fail('telegram_bot_not_bound');
    const match=matchManagementToken(token);
    if(!match)return fail('serverless_management_secret_missing_or_invalid');
    if(args.operation==='inspect_runtime')record=async value=>{
      try{await db.prepare('INSERT INTO telegram_serverless_verification (singleton,user_id,secret_hash,bot_id,state,result_code,checked_at) VALUES (1,?,?,?,?,?,?) ON CONFLICT(singleton) DO UPDATE SET user_id=excluded.user_id,secret_hash=excluded.secret_hash,bot_id=excluded.bot_id,state=excluded.state,result_code=excluded.result_code,checked_at=excluded.checked_at').bind(userId,digest(token),bound.bot_id,value.ok?'verified':'failed',value.code??null,new Date().toISOString()).run();return {...value,verification_cached:true};}
      catch{return {...value,verification_cached:false};}
    };
    const request=async(path,method='GET',body)=>{
      let response;
      try{response=await fetcher('https://cloud.telegram.org/'+match[1]+'/manage'+path,{
        method,redirect:'manual',signal:AbortSignal.timeout(8000),
        headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
        ...(body===undefined?{}:{body:JSON.stringify(body)}),
      });}catch{throw new SafeError('serverless_network_unavailable');}
      if(response.status>=300&&response.status<400)throw new SafeError('serverless_redirect_refused');
      if(response.status===401||response.status===403)throw new SafeError('serverless_access_rejected');
      if(!response.ok)throw new SafeError('serverless_request_rejected');
      try{return await boundedJson(response);}catch(error){if(error instanceof SafeError)error.diagnostic={...error.diagnostic,response_stage:path==='/get'?'project':path==='/webhook'?'webhook':'runtime'};throw error;}
    };
    if(args.operation==='transport_probe'){
      const raw=(await request('/run','POST',{module:'endpoints/dotTransportProbe',sources:transportProbeSources,args:{},ctx:{}})).result;
      if(!object(raw)||raw.probe_version!==1||raw.bot_id!==bound.bot_id)return fail('serverless_response_invalid');
      const httpStatus=value=>Number.isInteger(value)&&value>=100&&value<=599?value:null;
      return {ok:true,operation:'transport_probe',bot_identity_verified:true,serverless_mutations_performed:false,private_data_transmitted:false,
        baseline_ok:bool(raw.baseline_ok),manual_status:httpStatus(raw.manual_status),manual_url_initial:bool(raw.manual_url_initial),manual_url_target:bool(raw.manual_url_target),manual_threw:bool(raw.manual_threw),error_mode_threw:bool(raw.error_mode_threw),error_mode_status:httpStatus(raw.error_mode_status),
        no_redirect_transport_verified:raw.baseline_ok===true&&raw.manual_status===307&&raw.manual_url_initial===true&&raw.error_mode_threw===true};
    }
    if(args.operation==='reservation_diagnostic'){
      const verified=await maintenanceStatus({db,userId,token});
      if(!verified.serverless_management_verified)return fail('serverless_binding_verification_required');
      // Recheck current bot identity using fixed read-only source before any write.
      const identity=(await request('/run','POST',{module:PROBE_MODULE,sources:{[PROBE_MODULE]:PROBE_SOURCE},args:{},ctx:{}})).result;
      if(!object(identity)||identity.bot_id!==bound.bot_id)return fail('serverless_bot_identity_mismatch');
      const raw=(await request('/run','POST',{module:'endpoints/dotReservationDiagnostic',sources:reservationDiagnosticSources,args:{},ctx:{contract:'dot-bridge-management-v1',owner_id:userId,bot_id:bound.bot_id}})).result;
      const phases=['config_read','digest','attempt_read','bot_identity','config_reread','reservation_insert','send_blocked','result_persist','attempt_readback','already_recorded','diagnostic_complete','unexpected_path'];
      const categories=['explain_unsupported','parameter_binding','missing_table','missing_column','sql_syntax','constraint_violation','database_busy','permission_denied','unexpected_result','unclassified_error'];
      const names=['Error','TypeError','RangeError','ReferenceError','SyntaxError','BotApiError','AggregateError','UnknownError'];
      if(!object(raw)||raw.diagnostic_version!==1||typeof raw.ok!=='boolean'||!phases.includes(raw.phase)||raw.no_message_sent!==true)return fail('serverless_response_invalid');
      return {ok:raw.ok,operation:'reservation_diagnostic',serverless_mutations_performed:true,no_message_sent:true,automatic_retry_allowed:false,diagnostic:{phase:raw.phase,error_name:names.includes(raw.error_name)?raw.error_name:null,error_category:categories.includes(raw.error_category)?raw.error_category:null,attempt_found:bool(raw.attempt_found),state:['sending','sent','rejected','ambiguous'].includes(raw.state)?raw.state:null,send_blocked:bool(raw.send_blocked),lifecycle:Object.fromEntries(['module_crypto','module_subtle','request_crypto','request_subtle'].map(key=>[key,bool(raw.lifecycle?.[key])]))}};
    }
    if(args.operation==='status'){
      const project=await request('/get');
      // Official CLI syncSnapshot treats absent/null modules as an empty project and revision as nullable.
      const modules=project.canonical_modules==null||(Array.isArray(project.canonical_modules)&&project.canonical_modules.length===0)?{}:project.canonical_modules;
      if((project.revision!=null&&!safeNumber(project.revision))||!object(modules)||Object.values(modules).some(x=>typeof x!=='string'))return {...fail('serverless_response_invalid'),diagnostic:{response_stage:'project',revision_type:shape(project.revision),modules_type:shape(project.canonical_modules),modules_array_empty:Array.isArray(project.canonical_modules)?project.canonical_modules.length===0:null}};
      const webhook=await request('/webhook');
      let fresh={};
      if(freshReceiver){
        const blocker=freshProjectBlocker(project)||webhookBlocker(webhook,freshReceiver,true);
        if(blocker)return fail(blocker);
        const tasks=taskSummary(await request('/tasks'));
        const taskError=taskBlocker(tasks,true);
        if(taskError)return fail(taskError);
        fresh={fresh_install_ready:true,tasks};
      }
      return {ok:true,operation:'status',project_access_verified:true,bot_identity_verified:false,...fresh,
        revision:project.revision??null,module_count:Object.keys(modules).length,
        webhook_in_sync:bool(webhook.in_sync),webhook_configured:typeof webhook.url==='string'?webhook.url.length>0:null,expected_webhook_configured:typeof webhook.expected?.url==='string'?webhook.expected.url.length>0:null,pending_update_count:safeNumber(webhook.pending_update_count)?webhook.pending_update_count:null,
        serverless_mutations_performed:false};
    }
    const run=await request('/run','POST',{module:PROBE_MODULE,sources:{[PROBE_MODULE]:PROBE_SOURCE},args:{},ctx:{}});
    const probe=run.result;
    if(!object(probe)||probe.probe_version!==1||!safeNumber(probe.bot_id))return record(fail('serverless_response_invalid'));
    if(probe.bot_id!==bound.bot_id)return record(fail('serverless_bot_identity_mismatch'));
    let preflight=null;
    if(probe.table_count===4){
      const raw=(await request('/run','POST',{module:'endpoints/dotReadOnlyPreflight',sources:preflightSources,args:{},ctx:{}})).result;
      const phases=['config_read','digest','attempt_read','bot_identity','config_reread','null_binding','reservation_explain','zero_row_run','reservation_verified','unexpected_path'];
      const names=['Error','TypeError','RangeError','ReferenceError','SyntaxError','BotApiError'];
      if(!object(raw)||raw.preflight_version!==1||typeof raw.passed!=='boolean'||!phases.includes(raw.phase))return record(fail('serverless_response_invalid'));
      const categories=['explain_unsupported','parameter_binding','missing_table','missing_column','sql_syntax','constraint_violation','database_busy','permission_denied','unexpected_result','unclassified_error'];
      preflight={passed:raw.passed,phase:raw.phase,error_name:names.includes(raw.error_name)?raw.error_name:null,error_category:categories.includes(raw.error_category)?raw.error_category:null,explain_category:categories.includes(raw.explain_category)?raw.explain_category:null};
    }
    // Read-only capability check using fixed public test markers only. This
    // remains callable through the stable maintenance interface during catalog lag.
    let transport=null;
    try{
      const raw=(await request('/run','POST',{module:'endpoints/dotTransportProbe',sources:transportProbeSources,args:{},ctx:{}})).result;
      if(object(raw)&&raw.probe_version===1&&raw.bot_id===bound.bot_id){
        const httpStatus=value=>Number.isInteger(value)&&value>=100&&value<=599?value:null;
        transport={baseline_ok:bool(raw.baseline_ok),manual_status:httpStatus(raw.manual_status),manual_url_initial:bool(raw.manual_url_initial),manual_url_target:bool(raw.manual_url_target),manual_threw:bool(raw.manual_threw),error_mode_threw:bool(raw.error_mode_threw),error_mode_status:httpStatus(raw.error_mode_status),no_redirect_transport_verified:raw.baseline_ok===true&&raw.manual_status===307&&raw.manual_url_initial===true&&raw.error_mode_threw===true};
      }
    }catch{transport={probe_unavailable:true};}
    return record({ok:true,operation:'inspect_runtime',bot_identity_verified:true,serverless_mutations_performed:false,
      capabilities:Object.fromEntries(['sdk_db','sdk_fetch','abort_timeout','web_crypto','set_timeout','text_encoder','digest_bytes','text_encoder_digest','random_bytes','named_db_read'].map(key=>[key,bool(probe[key])])),
      native_state:{table_count:safeNumber(probe.table_count)?probe.table_count:null,attempt_count:safeNumber(probe.attempt_count)?probe.attempt_count:null,canary_found:bool(probe.canary_found),canary_state:['sending','sent','rejected','ambiguous'].includes(probe.canary_state)?probe.canary_state:null},preflight,transport});
  }catch(error){const value={...fail(error instanceof SafeError?error.code:'serverless_storage_unavailable'),...(error instanceof SafeError&&error.diagnostic?{diagnostic:error.diagnostic}:{})};return record?record(value):value;}
}
