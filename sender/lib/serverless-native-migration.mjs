import {freshProjectBlocker,taskSummary,taskBlocker,webhookBlocker} from './native-readiness.mjs';
/** Fixed, explicitly mutating native migration. Internal reviewed source map only.
 * Never executes model code, follows redirects, exports credentials, drops
 * updates, edits static assets, or accepts arbitrary schema migrations. Explicit drain
 * forwards only one native bounded batch; it never schedules or loops retries.
 */
import {createHash,createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {uxContextGuardSources as reviewedSources} from './serverless-runtime-bundle.mjs';
import {nativeSourceHash} from './serverless-native-project.mjs';
import {ensureServerlessRuntime} from './serverless-runtime-setup.mjs';
import {uxUpgradeSenderSchemas} from './ux-upgrade-sender-schema.mjs';
import {bridgeReceiverUrl} from './telegram-bridge-config.mjs';
const OPERATIONS=['prepare','deploy','activate','status','pause','resume','drain'];
const PHASES=['prepared','deploying','deployed','active','paused','uncertain'];
import {UX_SCHEMA} from '../serverless/tgcloud/lib/ux-schema.js';
const uxStepCount=UX_SCHEMA.length+1;
const MODULE_KEY=/^(?:tasks\/dotRecover|(?:handlers|endpoints)\/[A-Za-z0-9_-]+|lib\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*)(?![\s\S])/;
const REQUIRED=['endpoints/dotBridge','endpoints/dotIngress','endpoints/dotRelay','handlers/message','tasks/dotRecover'];
const READY_URL=new URL('/bridge/serverless/ready',bridgeReceiverUrl).href;
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const positive=value=>Number.isSafeInteger(value)&&value>0;
const nonnegative=value=>Number.isSafeInteger(value)&&value>=0;
const hash=value=>createHash('sha256').update(value).digest('hex');
const fail=code=>({ok:false,code,automatic_retry_allowed:false});
class SafeError extends Error {constructor(code){super(code);this.code=code;}}
const reject=code=>{throw new SafeError(code);};
const cancel=body=>{try{Promise.resolve(body?.cancel()).catch(()=>{});}catch{}};
export const nativeMigrationTools=[{
 name:'telegram_serverless_native_migration',
 description:'Use platform confirmation for prepare, deploy, activate, pause, resume or drain; status alone is read-only. Tool output does not grant approval. Mutating fixed owner-only migration of the reviewed Telegram native bridge. Fresh installs require Telegram Serverless tasks in sync and no existing jobs or schedules. The reviewed handler can enqueue bounded recovery for admitted events without cron or an external worker. prepare initializes native ingress, the signed relay and fixed UX and delivery-sidecar tables with questions OFF; deploy publishes the exact current rich/topics source map directly to an empty project at revision 1; activate checks signed compatible Receiver readiness, enables rich-only in native and Sender, then syncs the platform webhook without dropping pending updates; pause disables new incoming relay posts without cancelling in-flight requests or clearing data; resume explicitly re-enables the exact same verified profile, never automatically. status reads sanitized phase and native counters; drain performs one bounded recovery tick: at most ten historical payloads for classification, then up to three ordered scope heads using signed status, durable leases and backoff. A fixed reason-specific Russian rejection notice may be sent once only to the verified owner in the original verified topic. Unknown/closed topics never fall back to General. No arbitrary messages, reset, destinations or autonomous scheduler. Repeating an uncertain drain is allowed only through native lease/status reconciliation; unknown toggles remain fenced. No arbitrary code, source, module, URL, SQL, credentials or destination is accepted. Uncertain deployments are only reconciled, never blindly repeated.',
 inputSchema:{type:'object',properties:{operation:{type:'string',enum:OPERATIONS}},required:['operation'],additionalProperties:false},
 annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:true},
}];
// Full operator schema. The standard Sender exposes only the scoped setup subset.
export const adminNativeMigrationTool={
 ...nativeMigrationTools[0],
 description:'After inspect_runtime and bridge activation, confirm install once to run prepare, deploy and activate in order. It publishes revision 1 and syncs the webhook. Stops on any failure. '+nativeMigrationTools[0].description,
 inputSchema:{...nativeMigrationTools[0].inputSchema,properties:{operation:{type:'string',enum:['install',...OPERATIONS]}}},
};
export function validNativeMigrationArgs(args){return object(args)&&Object.keys(args).length===1&&(args.operation==='install'||OPERATIONS.includes(args.operation));}
function sourceSnapshot(value){
 if(!object(value))reject('native_source_bundle_invalid');
 const entries=Object.entries(value);let total=0;
 if(!entries.length||entries.length>128)reject('native_source_bundle_invalid');
 for(const [key,source] of entries){if(key.length>512||!MODULE_KEY.test(key)||typeof source!=='string')reject('native_source_bundle_invalid');const size=Buffer.byteLength(source,'utf8');total+=size;if(size>262144||total>786432)reject('native_source_bundle_invalid');}
 if(REQUIRED.some(key=>typeof value[key]!=='string'||!value[key].trim()))reject('native_source_bundle_invalid');
 return {sources:Object.freeze(Object.fromEntries(entries)),sourceHash:nativeSourceHash(value)};
}
/** Deadline includes fetching and reading, even if a fetcher ignores abort. */
async function request(url,init,fetcher,limit=1048576,{signal,deadlineAt=Infinity,now=Date.now,timeoutMs=8000}={}){
 const remaining=Math.min(timeoutMs,deadlineAt-now());
 if(signal?.aborted||!(remaining>0))reject('native_request_timeout');
 const controller=new AbortController();let timer,reader,onAbort;
 const read=async()=>{
  let response;try{response=await fetcher(url,{...init,redirect:'manual',signal:controller.signal});}catch{reject(controller.signal.aborted?'native_request_timeout':'native_network_unavailable');}
  if(controller.signal.aborted){cancel(response?.body);reject('native_request_timeout');}
  if(response.status>=300&&response.status<400){cancel(response.body);reject('native_redirect_refused');}
  if(response.status===401||response.status===403){cancel(response.body);reject('native_access_rejected');}
  if(!response.ok){cancel(response.body);reject('native_request_rejected');}
  reader=response.body?.getReader();if(!reader)reject('native_response_invalid');let size=0;const chunks=[];
  try{while(true){const part=await reader.read();if(part.done)break;size+=part.value.byteLength;if(size>limit){cancel(reader);reject('native_response_too_large');}chunks.push(part.value);}}
  catch(error){throw error instanceof SafeError?error:new SafeError('native_response_interrupted');}
  finally{try{reader.releaseLock();}catch{}}
  if(controller.signal.aborted)reject('native_request_timeout');
  const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
  let value;try{value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}catch{reject('native_response_invalid');}
  return {value,bytes,headers:response.headers};
 };
 try{const deadline=new Promise((_,rejectTimeout)=>{
  onAbort=()=>{controller.abort();cancel(reader);rejectTimeout(new SafeError('native_request_timeout'));};
  signal?.addEventListener('abort',onAbort,{once:true});timer=setTimeout(onAbort,remaining);
 });return await Promise.race([read(),deadline]);}
 finally{clearTimeout(timer);signal?.removeEventListener('abort',onAbort);}
}
export async function runNativeMigrationTool(args,{db,userId,token,webhookSecret,nativeSources,fetcher=fetch,signal,deadlineAt=Infinity,now=Date.now,verifyActive=false,botWebhook}){
 if(!validNativeMigrationArgs(args))return fail('invalid_native_migration_arguments');
 let journal=null,reserved=null;
 const get=(query,...params)=>db.prepare(query).bind(...params).first();
 const run=(query,...params)=>db.prepare(query).bind(...params).run();
 const readJournal=()=>get('SELECT * FROM telegram_serverless_native_migration WHERE singleton=1');
 const stamp=()=>new Date(now()).toISOString();
 const transport={signal,deadlineAt,now};
 try{
  const owner=await get('SELECT user_id FROM probe_owner WHERE singleton=1');
  if(typeof userId!=='string'||!userId||owner?.user_id!==userId)reject('site_owner_not_bound');
  const binding=await get('SELECT * FROM telegram_binding WHERE singleton=1 AND user_id=?',userId);
  if(!positive(binding?.bot_id)||!positive(binding?.chat_id)||binding.chat_id!==binding.sender_id)reject('native_owner_binding_invalid');
  const tokenMatch=typeof token==='string'&&token===token.trim()&&token.match(/^(app[0-9]{1,20}):[A-Za-z0-9_-]{1,256}$/);
  if(!tokenMatch)reject('serverless_management_secret_missing_or_invalid');
  const verified=await get('SELECT * FROM telegram_serverless_verification WHERE singleton=1 AND user_id=?',userId);
  if(verified?.state!=='verified'||verified.secret_hash!==hash(token)||verified.bot_id!==binding.bot_id)reject('native_management_verification_required');
  const {sources,sourceHash}=sourceSnapshot(nativeSources??reviewedSources);
  if(sourceHash!==sourceSnapshot(reviewedSources).sourceHash)reject('native_source_bundle_not_reviewed');
  for(const [name,sql] of Object.entries(uxUpgradeSenderSchemas)){const saved=await get('SELECT type,sql FROM sqlite_master WHERE name=?',name);if(saved?.type!=='table'||saved.sql!==sql||await get("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name=? LIMIT 1",name))reject('native_sender_schema_mismatch');}
  const localUx=()=>get('SELECT * FROM telegram_ux_feature_state WHERE singleton=1');
  const checkLocal=state=>{if(state&&(state.user_id!==userId||![0,1].includes(state.enabled)||state.topic_activation_at!==null))reject('native_sender_ux_binding_invalid');return state;};
  checkLocal(await localUx());
  journal=await readJournal();
  if(journal&&(journal.user_id!==userId||!PHASES.includes(journal.phase)||typeof journal.source_hash!=='string'||!/^[a-f0-9]{64}$/.test(journal.source_hash)||(journal.revision!==null&&!nonnegative(journal.revision))))reject('native_migration_journal_invalid');
  const info=()=>({operation:args.operation,phase:journal?.phase??'not_started',revision:journal?.revision??null,automatic_retry_allowed:false});
  if(journal&&journal.source_hash!==sourceHash&&args.operation!=='status')reject('native_source_hash_mismatch');
  if(args.operation==='install'){
   // Resume only a proven checkpoint. Re-enter the original step to check the
   // owner, credential, reviewed sources and journal again before each mutation.
   const steps={not_started:['prepare','deploy','activate'],prepared:['deploy','activate'],deployed:['activate'],active:['activate']};
   const plan=steps[journal?.phase??'not_started'];
   if(!plan)reject('native_install_requires_inspection');
   const completed=[];
   for(const operation of plan){
    if(signal?.aborted||now()>=deadlineAt)return {...fail('native_request_timeout'),operation:'install',completed,stopped_at:operation};
    const result=await runNativeMigrationTool({operation},{db,userId,token,webhookSecret,nativeSources:sources,fetcher,signal,deadlineAt,now});
    if(!result.ok)return {...result,operation:'install',completed,stopped_at:operation};
    completed.push(operation);
    if(operation==='activate')return {...result,operation:'install',completed};
   }
  }
  const ctx={contract:'dot-bridge-management-v1',owner_id:userId,bot_id:binding.bot_id};
  const manage=async(path,method='GET',body)=>{
   const response=await request('https://cloud.telegram.org/'+tokenMatch[1]+'/manage'+path,{method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})},fetcher,1048576,{...transport,timeoutMs:path==='/run'&&body?.module==='endpoints/dotRelay'&&body?.args?.operation==='drain'?25000:8000});
   if(!object(response.value)||response.value.ok!==true||!object(response.value.result))reject('native_response_invalid');
   return response.value.result;
  };
  // Telegram CLI 0.3 /manage/tasks. Never sync or change another environment.
  const readTasks=async()=>{
   const summary=taskSummary(await manage('/tasks'));
   if(!summary.available)reject('native_tasks_unverified');
   return summary;
  };
  const checkTasks=async fresh=>{
   const blocker=taskBlocker(await readTasks(),fresh);
   if(blocker)reject(blocker);
  };
  const checkBaseWebhook=async()=>{
   const blocker=webhookBlocker(await manage('/webhook'),bridgeReceiverUrl);
   if(blocker)reject(blocker);
  };
  const native=async(module,operation,input={})=>{
   const result=(await manage('/run','POST',{module,sources,args:{operation,args:input},ctx})).result;
   if(!object(result)||typeof result.ok!=='boolean')reject('native_response_invalid');
   return result;
  };
  const ux=async(operation,step)=>{
   const value=(await manage('/run','POST',{module:'endpoints/dotUxControl',sources,args:{operation,...(step===undefined?{}:{step})},ctx:{contract:'dot-ux-management-v2',owner_id:userId,bot_id:binding.bot_id,chat_id:binding.chat_id,sender_id:binding.sender_id}})).result;
   if(!object(value)||value.ok!==true||value.version!==2||['bot_id','chat_id','sender_id'].some(k=>value[k]!==binding[k])||!positive(value.accept_after)||value.relay_enabled!==true||typeof value.prepared!=='boolean'||typeof value.enabled!=='boolean'||value.topic_activation_at!==null||value.step_count!==uxStepCount||!Array.isArray(value.completed_steps)||new Set(value.completed_steps).size!==value.completed_steps.length||value.completed_steps.some(n=>!Number.isInteger(n)||n<0||n>=uxStepCount)||value.prepared!==(value.completed_steps.length===uxStepCount))reject('native_ux_state_invalid');
   return value;
  };
  const delivery=async(operation,{fresh=false}={})=>{
   const value=(await manage('/run','POST',{module:'endpoints/dotDeliveryControl',sources,args:{operation},ctx:{contract:'dot-ux-management-v2',owner_id:userId,bot_id:binding.bot_id,chat_id:binding.chat_id,sender_id:binding.sender_id}})).result;
   if(!object(value)||value.ok!==true||value.version!==1||value.prepared!==true||['bot_id','chat_id','sender_id'].some(k=>value[k]!==binding[k])||value.enabled!==!fresh||typeof value.relay_enabled!=='boolean'||fresh&&!value.relay_enabled)reject('native_delivery_verification_failed');return value;
  };
  const uxReady=async(state)=>{
   const secret=typeof webhookSecret==='string'?webhookSecret.trim():'';if(!/^[A-Za-z0-9_-]{32,256}$/.test(secret))reject('native_webhook_secret_missing_or_invalid');
   const nonce=randomBytes(24).toString('hex');const response=await request(new URL('/bridge/serverless/ux-ready',bridgeReceiverUrl).href,{method:'POST',headers:{'Content-Type':'application/json','X-Telegram-Bot-Api-Secret-Token':secret},body:JSON.stringify({nonce})},fetcher,4096,transport);
   const signature=response.headers.get('X-Dot-Serverless-Ux-Readiness'),expected=createHmac('sha256',secret).update('dot-serverless-ux-readiness-v2.').update(response.bytes).digest();
   if(typeof signature!=='string'||!/^[a-f0-9]{64}$/.test(signature)||!timingSafeEqual(Buffer.from(signature,'hex'),expected))reject('native_receiver_ux_readiness_invalid');
   const v=response.value,keys=['v','ready','bot_id','chat_id','sender_id','accept_after','relay_enabled','subscription_active','schema_version','catalog_version','relay_version','receipt_version','nonce'];
   if(!object(v)||Object.keys(v).length!==keys.length||keys.some(k=>!Object.hasOwn(v,k))||v.v!==2||['bot_id','chat_id','sender_id'].some(k=>v[k]!==binding[k])||v.accept_after!==state.accept_after||v.accept_after>Math.floor(Date.now()/1000)||v.relay_enabled!==true||v.subscription_active!==true||v.ready!==true||['schema_version','catalog_version','relay_version','receipt_version'].some(k=>v[k]!==2)||v.nonce!==nonce)reject('native_receiver_ux_readiness_invalid');
  };
  const ready=async()=>{
   const secret=typeof webhookSecret==='string'?webhookSecret.trim():'';
   if(!/^[A-Za-z0-9_-]{32,256}$/.test(secret))reject('native_webhook_secret_missing_or_invalid');
   const nonce=randomBytes(24).toString('hex');
   const response=await request(READY_URL,{method:'POST',headers:{'Content-Type':'application/json','X-Telegram-Bot-Api-Secret-Token':secret},body:JSON.stringify({nonce})},fetcher,4096,transport);
   const signature=response.headers.get('X-Dot-Serverless-Readiness');
   const expected=createHmac('sha256',secret).update('dot-serverless-readiness-v1.').update(response.bytes).digest();
   if(typeof signature!=='string'||!/^[a-f0-9]{64}$/.test(signature)||!timingSafeEqual(Buffer.from(signature,'hex'),expected))reject('native_receiver_readiness_invalid');
   const value=response.value,keys=['v','ready','bot_id','chat_id','sender_id','accept_after','relay_enabled','subscription_active','nonce'];
   if(!object(value)||Object.keys(value).length!==keys.length||keys.some(key=>!Object.hasOwn(value,key))||value.v!==1||value.ready!==true||value.relay_enabled!==true||value.subscription_active!==true||value.nonce!==nonce||value.bot_id!==binding.bot_id||value.chat_id!==binding.chat_id||value.sender_id!==binding.sender_id||!positive(value.accept_after)||value.accept_after>Math.floor(Date.now()/1000))reject('native_receiver_readiness_invalid');
   return {acceptAfter:value.accept_after,relayKey:createHmac('sha256',secret).update('dot-serverless-relay-key-v1').digest('hex')};
  };
  const checkProject=async()=>{
   const project=await manage('/get');if(!nonnegative(project.revision)||(!Object.hasOwn(project,'canonical_modules')&&project.revision!==0))reject('native_project_invalid');
   const value=project.canonical_modules;
   const empty=!freshProjectBlocker(project);
   const exact=object(value)&&Object.keys(value).length===Object.keys(sources).length&&Object.keys(sources).every(key=>Object.hasOwn(value,key)&&value[key]===sources[key]);
   return {revision:project.revision,empty,exact};
  };
  const verifyWebhook=async()=>{
   const hook=await manage('/webhook');
   if(typeof hook.expected?.url!=='string'||!hook.expected.url||hook.url!==hook.expected.url||
      (verifyActive&&botWebhook!==undefined&&hook.url!==botWebhook)||
      hook.in_sync!==true||!Array.isArray(hook.allowed_updates)||hook.allowed_updates.length!==2||
      !hook.allowed_updates.includes('message')||!hook.allowed_updates.includes('callback_query'))reject('native_webhook_verification_failed');
  };
  const write=async(phase,code=null,revision=journal?.revision??null)=>{
   if(!reserved)reject('native_migration_journal_invalid');
   const result=await run('UPDATE telegram_serverless_native_migration SET phase=?,revision=?,result_code=?,updated_at=? WHERE singleton=1 AND user_id=? AND source_hash=? AND phase=? AND result_code IS ? AND updated_at=?',phase,revision,code,stamp(),userId,sourceHash,reserved.phase,reserved.code,reserved.at);
   if(Number(result.meta?.changes)!==1){journal=await readJournal();reject('native_migration_state_changed');}
   journal=await readJournal();reserved=null;
  };
  const reserve=async(phase,code)=>{
   if(journal){
    const result=await run('UPDATE telegram_serverless_native_migration SET phase=?,result_code=?,updated_at=? WHERE singleton=1 AND user_id=? AND source_hash=? AND phase=? AND result_code IS ? AND updated_at=?',phase,code,stamp(),userId,sourceHash,journal.phase,journal.result_code,journal.updated_at);
    if(Number(result.meta?.changes)!==1)reject('native_migration_in_progress');
   }else{
    const result=await run('INSERT OR IGNORE INTO telegram_serverless_native_migration (singleton,user_id,phase,source_hash,revision,result_code,updated_at) VALUES(1,?,?,?,NULL,?,?)',userId,phase,sourceHash,code,stamp());
    if(Number(result.meta?.changes)!==1)reject('native_migration_in_progress');
   }
   journal=await readJournal();reserved={phase,code,at:journal.updated_at};
  };
  const nativeSuccess=(value,condition,code)=>{if(!value.ok||!condition)reject(value.code==='bot_identity_changed'?'native_bot_identity_mismatch':code);};
  if(args.operation==='status'){
   const out={ok:true,...info(),source_matches:!journal||journal.source_hash===sourceHash};
   if(verifyActive){
    out.verified=false;
    if(!out.source_matches||journal?.phase!=='active'||journal.revision!==1||journal.result_code!==null){
     return {...out,native_status_available:false,code:'native_activation_review_required'};
    }
    // The journal is only a checkpoint. Verify live state with read-only calls,
    // without re-running activation, syncing the webhook or sending a message.
    try{
     const project=await checkProject();
     out.source_matches=project.exact&&project.revision===journal.revision;
     if(!out.source_matches)reject('native_deployed_source_mismatch');
     await verifyWebhook();
     out.webhook_verified=true;
     await ready();
     out.receiver_verified=true;
    }catch(error){return {...out,native_status_available:false,code:error instanceof SafeError?error.code:'native_verification_failed'};}
   }
   if(!out.source_matches)return {...out,native_status_available:false};
   try{out.tasks=await readTasks();}catch{out.tasks={available:false};}
   try{const value=await native('endpoints/dotIngress','status');if(value.ok&&['total_count','pending_count','accepted_count','rejected_count'].every(key=>nonnegative(value[key])))out.ingress={ok:true,...Object.fromEntries(['total_count','pending_count','accepted_count','rejected_count'].map(key=>[key,value[key]]))};else out.ingress=fail('native_ingress_status_unavailable');}catch{out.ingress=fail('native_ingress_status_unavailable');}
   try{const value=await native('endpoints/dotRelay','status');out.relay=value.ok&&typeof value.configured==='boolean'&&typeof value.enabled==='boolean'?{ok:true,configured:value.configured,enabled:value.enabled}:fail('native_relay_status_unavailable');}catch{out.relay=fail('native_relay_status_unavailable');}
   if(verifyActive){
    const latest=await readJournal();
    const unchanged=latest?.user_id===userId&&latest.phase==='active'&&latest.updated_at===journal.updated_at&&
      latest.source_hash===sourceHash&&latest.result_code===null&&latest.revision===journal.revision;
    out.verified=unchanged&&out.tasks.in_sync===true&&out.tasks.schedules===0&&out.ingress.ok&&
      out.relay.ok&&out.relay.configured&&out.relay.enabled;
    if(!out.verified)out.code=!unchanged?'native_migration_state_changed':
      !out.tasks.available?'native_tasks_unverified':!out.tasks.in_sync||out.tasks.schedules?'native_tasks_not_in_sync':
      !out.ingress.ok?'native_ingress_status_unavailable':'native_relay_status_unavailable';
   }
   return {...out,native_status_available:out.ingress.ok&&out.relay.ok};
  }
  if(args.operation==='prepare'){
   if(journal?.phase==='prepared')return {ok:true,...info(),replayed:true};
   if(journal)reject(journal.phase==='uncertain'?'native_migration_in_progress':'native_migration_phase_invalid');
   const emptyProject=await checkProject();if(emptyProject.revision!==0||!emptyProject.empty)reject('native_project_not_empty');
   await checkTasks(true);await checkBaseWebhook();
   const receiver=await ready();await reserve('uncertain','native_prepare_pending');
   const runtime=await ensureServerlessRuntime({db,userId,bound:binding,token,fetcher});if(!runtime.ok)reject('native_runtime_initialization_uncertain');
   const ingress=await native('endpoints/dotIngress','initialize',{accept_after:receiver.acceptAfter});nativeSuccess(ingress,ingress.initialized===true&&ingress.table_count===2,'native_ingress_initialization_rejected');
   const configured=await native('endpoints/dotRelay','configure',{relay_key_hex:receiver.relayKey});nativeSuccess(configured,configured.configured===true&&typeof configured.enabled==='boolean','native_relay_configuration_rejected');
   const enabled=await native('endpoints/dotRelay','enable');nativeSuccess(enabled,enabled.configured===true&&enabled.enabled===true,'native_relay_activation_rejected');
   let state=await ux('status');if(state.enabled)reject('native_ux_already_active');await uxReady(state);
   for(let step=0;step<uxStepCount;step++){state=await ux('prepare_step',step);if(!state.completed_steps.includes(step)||state.enabled)reject('native_ux_preparation_invalid');}
   if(!state.prepared)reject('native_ux_preparation_invalid');
   await delivery('prepare_fresh',{fresh:true});
   await run('INSERT OR IGNORE INTO telegram_ux_feature_state(singleton,user_id,enabled,topic_activation_at) VALUES(1,?,0,NULL)',userId);
   if(checkLocal(await localUx())?.enabled!==0)reject('native_sender_ux_already_active');
   await write('prepared');return {ok:true,...info(),profile:'fresh_rich_only'};
  }
  if(!journal)reject('native_migration_not_prepared');
  if(args.operation==='deploy'){
   const reconciling=journal.phase==='deploying'||(journal.phase==='uncertain'&&journal.result_code==='native_deploy_uncertain');
   if(!reconciling&&!['prepared','deployed','active'].includes(journal.phase))reject('native_migration_phase_invalid');
   const project=await checkProject();
   if(project.exact&&project.revision===1){
    if(journal.phase==='prepared')reject('native_project_not_empty');
    if(['deployed','active'].includes(journal.phase)){
     if(project.revision!==journal.revision)reject('native_project_revision_changed');return {ok:true,...info(),replayed:true};
    }
    await reserve(journal.phase,journal.result_code);await write('deployed',null,project.revision);return {ok:true,...info(),reconciled:true};
   }
   if(reconciling)reject('native_deploy_outcome_unresolved');
   if(journal.phase!=='prepared'||project.revision!==0||!project.empty)reject('native_project_not_empty');
   await checkTasks(true);await checkBaseWebhook();
   await ready();await reserve('deploying','native_deploy_pending');
   await manage('/deploy','POST',{expected_revision:0,manifest:Object.keys(sources),changed_sources:sources});
   const after=await checkProject();if(!after.exact||after.revision!==1)reject('native_deploy_verification_failed');
   await write('deployed',null,after.revision);return {ok:true,...info()};
  }
  if(args.operation==='activate'){
   const reconciling=false; // Unknown rich activation or webhook operations stay permanently fenced.
   if(!['deployed','active'].includes(journal.phase)&&!reconciling)reject('native_migration_phase_invalid');
   const project=await checkProject();if(!project.exact||project.revision!==journal.revision||project.revision!==1)reject('native_deployed_source_mismatch');
   await checkTasks(journal.phase!=='active');
   if(!reconciling&&journal.phase!=='active'){
    await checkBaseWebhook();await ready();await reserve('uncertain','native_activation_pending');
    const state=await ux('status');if(!state.prepared)reject('native_ux_preparation_invalid');await uxReady(state);
    const activated=await ux('activate_rich_only');if(!activated.enabled)reject('native_ux_activation_invalid');await delivery('status');
    const local=await run('UPDATE telegram_ux_feature_state SET enabled=1 WHERE singleton=1 AND user_id=? AND topic_activation_at IS NULL',userId);if(Number(local.meta?.changes)!==1||checkLocal(await localUx())?.enabled!==1)reject('native_sender_ux_activation_invalid');
    await checkBaseWebhook();await manage('/webhook/sync','POST',{});
   }
   await verifyWebhook();
   const relay=await native('endpoints/dotRelay','status');nativeSuccess(relay,relay.configured===true&&relay.enabled===true,'native_relay_activation_rejected');
   if(journal.phase==='active')return {ok:true,...info(),replayed:true};
   if(!reserved)await reserve(journal.phase,journal.result_code);await write('active');return {ok:true,...info(),...(reconciling?{reconciled:true}:{})};
  }
  if(args.operation==='drain'){
   const stalePending=journal.phase==='uncertain'&&journal.result_code==='native_drain_pending'&&Number.isFinite(Date.parse(journal.updated_at))&&now()-Date.parse(journal.updated_at)>120000;
   const recovering=journal.phase==='uncertain'&&journal.result_code==='native_drain_uncertain'||stalePending;
   if(journal.phase!=='active'&&!recovering)reject('native_migration_phase_invalid');
   const project=await checkProject();if(!project.exact||project.revision!==journal.revision||project.revision!==1)reject('native_deployed_source_mismatch');
   if(checkLocal(await localUx())?.enabled!==1)reject('native_sender_ux_activation_invalid');
   const state=await delivery('status');if(!state.relay_enabled)reject('native_delivery_paused');
   await reserve('uncertain','native_drain_pending');
   const result=await native('endpoints/dotRelay','drain');
   const keys=['attempted_count','accepted_count','rejected_count','failed_count','blocked_count'];
   if(typeof result.ok!=='boolean'||keys.some(k=>!nonnegative(result[k]))||result.attempted_count>3)reject('native_relay_drain_response_invalid');
   await write('active');
   return {ok:result.ok,...info(),...Object.fromEntries(keys.map(key=>[key,result[key]])),bootstrap_pending:result.bootstrap_pending===true,autonomous_wake_supported:false,...(result.ok?{}:{code:'relay_delivery_unconfirmed'})};
  }
  if(args.operation==='pause'||args.operation==='resume'){
   if(!['active','paused'].includes(journal.phase))reject('native_migration_in_progress');
   const project=await checkProject();if(!project.exact||project.revision!==journal.revision||project.revision!==1)reject('native_deployed_source_mismatch');
   if(checkLocal(await localUx())?.enabled!==1)reject('native_sender_ux_activation_invalid');
   const state=await delivery('status'),relay=await native('endpoints/dotRelay','status');
   nativeSuccess(relay,relay.configured===true&&relay.enabled===state.relay_enabled,'native_delivery_verification_failed');
   const resume=args.operation==='resume';
   if(relay.enabled===resume){if(journal.phase!==(resume?'active':'paused'))reject('native_delivery_phase_mismatch');return {ok:true,...info(),replayed:true,in_flight_requests_cancelled:false};}
   await reserve('uncertain',resume?'native_resume_pending':'native_pause_pending');
   const changed=await native('endpoints/dotRelay',resume?'enable':'disable');nativeSuccess(changed,changed.configured===true&&changed.enabled===resume,'native_delivery_toggle_unconfirmed');
   await write(resume?'active':'paused');return {ok:true,...info(),in_flight_requests_cancelled:false};
  }
  reject('invalid_native_migration_arguments');
 }catch(error){
  const code=error instanceof SafeError?error.code:'native_migration_storage_unavailable';
  if(reserved){
   const resultCode=reserved.code==='native_drain_pending'?'native_drain_uncertain':reserved.code==='native_deploy_pending'?'native_deploy_uncertain':reserved.code==='native_activation_pending'?'native_activation_uncertain':reserved.code==='native_pause_pending'?'native_pause_uncertain':reserved.code==='native_resume_pending'?'native_resume_uncertain':'native_prepare_uncertain';
   try{await run("UPDATE telegram_serverless_native_migration SET phase='uncertain',result_code=?,updated_at=? WHERE singleton=1 AND user_id=? AND phase=? AND result_code IS ? AND updated_at=?",resultCode,stamp(),userId,reserved.phase,reserved.code,reserved.at);journal=await readJournal();}catch{}
  }
  return {...fail(code),operation:args.operation,...(journal&&PHASES.includes(journal.phase)?{phase:journal.phase}: {})};
 }
}
