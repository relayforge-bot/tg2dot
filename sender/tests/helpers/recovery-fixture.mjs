import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHash,createHmac,webcrypto} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import vm from 'node:vm';
import {database as senderDatabase} from './database.mjs';
import {database as receiverDatabase} from '../../../receiver/tests/helpers/database.mjs';
import {acceptServerlessUpdate,handleDeliveryStatus,handleServerlessUxReady} from '../../../receiver/worker/index.js';
import {armReceiver,eventLifecycle} from '../../../receiver/worker/lib/callback.mjs';
import {createInitializer,createSetEnabled,RELAY_SCHEMA} from '../../serverless/tgcloud/lib/schema-init.js';
import {createIngressHandler,createIngressManagement} from '../../serverless/tgcloud/lib/dotIngress.js';
import {initializeUx} from '../../serverless/tgcloud/lib/ux-schema.js';
import {deliverySchema} from '../../serverless/tgcloud/lib/delivery-state.js';
import * as bundles from '../../lib/serverless-runtime-bundle.mjs';

export const senderUrl='https://sender.example.invalid/api/telegram-recovery';
export const wakeKey='73'.repeat(32);
const webhookSecret='fixture_recovery_webhook_secret_abcdefghijklmnopqrstuvwxyz';
const managementToken='app123:fixture_recovery_management_secret';
const serviceBearer='fixture_site_service_access_not_a_real_token';
const owner='recovery-fixture-owner';
const binding={owner_id:owner,bot_id:100000002,chat_id:100000001,sender_id:100000001};
const management={contract:'dot-bridge-management-v1',owner_id:owner,bot_id:binding.bot_id};
const relayUrl='https://receiver.example.invalid/bridge/serverless/events';
const callbackUrl='https://callback.example.com/recovery';
const hash=text=>createHash('sha256').update(text).digest('hex');
const sourceHash=sources=>hash(JSON.stringify(Object.entries(sources).sort(([a],[b])=>a<b?-1:a>b?1:0)));
const reply=result=>Response.json({ok:true,result});

/** All effects are local SQLite and local Worker functions. Native code is
 * evaluated in a new VM for EACH management invocation, with no Node/timers. */
export async function recoveryFixture(t,{revision=1,loseFirstAck=false,holdFirstPost=false,callbackStatus=204,photoDurationMs=0}={}){
 let now=Math.floor(Date.now()/1000)*1000,loseAck=loseFirstAck,loseStatus=loseFirstAck,postHeld=holdFirstPost,beforeNativeRun=null,statusTransform=null;
 let enteredResolve,releaseResolve;
 const entered=new Promise(r=>{enteredResolve=r;}),held=new Promise(r=>{releaseResolve=r;});
 const directory=mkdtempSync(join(tmpdir(),'telegram-recovery-chain-'));
 const sender=senderDatabase(join(directory,'sender.sqlite')),nativeSql=new DatabaseSync(join(directory,'native.sqlite')),receiver=receiverDatabase(join(directory,'receiver.sqlite'));
 const previousCloudflare=Object.getOwnPropertyDescriptor(globalThis,'Cloudflare');
 Object.defineProperty(globalThis,'Cloudflare',{value:{compatibilityFlags:{global_fetch_strictly_public:true}},configurable:true});
 t.after(()=>{releaseResolve();sender.sql.close();nativeSql.close();receiver.sql.close();rmSync(directory,{recursive:true,force:true});if(previousCloudflare)Object.defineProperty(globalThis,'Cloudflare',previousCloudflare);else delete globalThis.Cloudflare;});
 const relayKey=createHmac('sha256',webhookSecret).update('dot-serverless-relay-key-v1').digest();
 const callbackKey=Buffer.alloc(32,7),callbacks=[],posts=[],statusReads=[],managementCalls=[],scheduledRequests=[],workerLogs=[];
 receiver.sql.prepare('INSERT INTO receiver_owner VALUES (1,?,?,1)').run(owner,now/1000-1);
 const events={now:()=>now,fetcher:async(url,request)=>{
  assert.equal(url,callbackUrl);const body=JSON.parse(request.body);
  if(body.type==='verification')return Response.json({challenge:body.challenge});
  const headers=request.headers;
  assert.equal(headers['webhook-signature'],'v1,'+createHmac('sha256',callbackKey).update(headers['webhook-id']+'.'+headers['webhook-timestamp']+'.'+request.body).digest('base64'));
  callbacks.push(body);return new Response(null,{status:callbackStatus});
 }};
 const receiverEnv={DB:receiver.DB,TELEGRAM_WEBHOOK_SECRET:webhookSecret};
 const receiverCtx={...events,db:receiver.DB,userId:owner,webhookSecret};
 assert.ok((await eventLifecycle('events/subscribe',{name:'telegram.message',arguments:{},delivery:{mode:'webhook',url:callbackUrl,secret:'whsec_'+callbackKey.toString('base64')}},receiverCtx)).value?.id);
 assert.equal((await armReceiver({activate_approved:true},receiverCtx)).ok,true);
 const nativeDb={async get(q,p={}){return nativeSql.prepare(q).get(p)??null;},async all(q,p={}){return nativeSql.prepare(q).all(p);},async run(q,p={}){if(beforeNativeRun)await beforeNativeRun(q,p);const r=nativeSql.prepare(q).run(p);return {rowsAffected:Number(r.changes),rows:[],lastInsertRowid:Number(r.lastInsertRowid)};}};
 const api={async getMe(){return {id:binding.bot_id,is_bot:true};},async sendMessage(){throw Error('A recovery test must not send Telegram messages');}};
 const nativeFetch=async(url,request)=>{
  if(url.endsWith('/delivery-status')){const p=JSON.parse(request.body);statusReads.push(p.update_id);if(loseStatus){loseStatus=false;throw Error('simulated loss of first signed status');}let response=await handleDeliveryStatus(new Request(url,request),receiverEnv,events);if(statusTransform){const raw=JSON.stringify(statusTransform(await response.json()));response=new Response(raw,{headers:{'content-type':'application/json','X-Dot-Delivery-Status':createHmac('sha256',relayKey).update('dot-serverless-delivery-status-ack-v1.'+raw).digest('hex')}});}Object.defineProperty(response,'url',{value:url});return response;}
  assert.equal(url,relayUrl);assert.equal(request.redirect,'error');const envelope=JSON.parse(request.body);posts.push(envelope.update.update_id);
  assert.equal(request.headers['X-Dot-Relay-Signature'],createHmac('sha256',relayKey).update('dot-serverless-relay-v'+envelope.v+'.'+request.body).digest('hex'));
  if(postHeld){postHeld=false;enteredResolve();await held;}
  now+=photoDurationMs;
  const response=await acceptServerlessUpdate(new Request(url,request),receiverEnv,events);Object.defineProperty(response,'url',{value:url});
  if(loseAck&&response.ok){loseAck=false;await response.body.cancel();throw Error('Synthetic lost ACK after durable Receiver acceptance');}
  return response;
 };
 const revisionSources=()=>bundles.uxContextGuardSources;
 let projectSources=revisionSources();
 assert.ok(projectSources,'the requested reviewed native source map must exist');
 async function runNative(module,args,ctx,sources=revisionSources()){
  class Clock extends Date {static now(){return now;}}
  class BotApiError extends Error {}
  const context=vm.createContext({Date:Clock,crypto:webcrypto});
  const sdk=new vm.SyntheticModule(['db','api','fetch','BotApiError'],function(){this.setExport('db',nativeDb);this.setExport('api',api);this.setExport('fetch',nativeFetch);this.setExport('BotApiError',BotApiError);},{context,identifier:'sdk'});
  const modules=new Map([['sdk',sdk]]);
  const load=name=>{if(modules.has(name))return modules.get(name);assert.equal(typeof sources[name],'string','required native module '+name);const m=new vm.SourceTextModule(sources[name],{context,identifier:name});modules.set(name,m);return m;};
  const entry=load(module);await entry.link((specifier,importer)=>specifier==='sdk'?sdk:load(new URL(specifier,'file:///'+importer.identifier+'.js').pathname.slice(1,-3)));await entry.evaluate();
  assert.equal(vm.runInContext('typeof process+":"+typeof Buffer+":"+typeof setTimeout',context),'undefined:undefined:undefined');
  return entry.namespace.default(args,ctx);
 }
 assert.equal((await createInitializer({db:nativeDb,api})(binding,management)).ok,true);
 assert.equal((await createSetEnabled({db:nativeDb,api})({enabled:1},management)).ok,true);
 assert.equal((await createIngressManagement({db:nativeDb,api,now:()=>now})({operation:'initialize',args:{accept_after:now/1000}},management)).ok,true);
 await deliverySchema(nativeDb,true);
 await nativeDb.run(RELAY_SCHEMA,{});
 // Fixture setup only. All queue changes after setup use actual ingress/relay.
 nativeSql.prepare('INSERT INTO dot_bridge_relay_config(singleton,owner_id,bot_id,chat_id,sender_id,relay_key_hex,enabled) VALUES(1,?,?,?,?,?,1)').run(owner,binding.bot_id,binding.chat_id,binding.sender_id,relayKey.toString('hex'));
 assert.equal((await initializeUx({db:nativeDb,api},management)).ok,true);
 nativeSql.exec('UPDATE dot_bridge_ux_config SET enabled=1');
 sender.sql.prepare('INSERT INTO probe_owner VALUES(1,?)').run(owner);
 sender.sql.prepare('INSERT INTO telegram_binding VALUES(1,?,?,?,?,?,?,?,?)').run(owner,binding.bot_id,binding.chat_id,binding.sender_id,1,1,'fixture',1);
 sender.sql.prepare('INSERT INTO telegram_serverless_verification VALUES(1,?,?,?,\'verified\',NULL,\'now\')').run(owner,hash(managementToken),binding.bot_id);
 sender.sql.prepare("INSERT INTO telegram_serverless_native_migration VALUES(1,?,'active',?,1,NULL,'now')").run(owner,sourceHash(bundles.nativeSources));
 sender.sql.prepare('INSERT INTO telegram_ux_feature_state(singleton,user_id,enabled) VALUES(1,?,1)').run(owner);
 const env={DB:sender.DB,TELEGRAM_RECOVERY_ENABLED:'true',TELEGRAM_RECOVERY_HMAC_KEY:wakeKey,TGCLOUD_MANAGEMENT_TOKEN:managementToken,TELEGRAM_WEBHOOK_SECRET:webhookSecret};
 const managementFetch=async(url,request)=>{
  const body=request.body?JSON.parse(request.body):null;managementCalls.push({url,body});
  if(url.endsWith('/bridge/serverless/ux-ready'))return handleServerlessUxReady(new Request(url,request),receiverEnv,{publicMode:true,...events});
  assert.equal(request.headers.Authorization,'Bearer '+managementToken);assert.equal(request.redirect,'manual');
  if(url==='https://cloud.telegram.org/app123/manage/get')return reply({revision,canonical_modules:projectSources});
  if(url==='https://cloud.telegram.org/app123/manage/webhook')return reply({in_sync:true,url:'https://cloud.telegram.org/app123/webhook',expected:{url:'https://cloud.telegram.org/app123/webhook'},allowed_updates:['message','callback_query'],pending_update_count:0});
  assert.equal(url,'https://cloud.telegram.org/app123/manage/run');
  assert.ok(['endpoints/dotUxControl','endpoints/dotDeliveryControl','endpoints/dotRelay','endpoints/dotUxTopicDiagnostic'].includes(body.module),'only protected fixed modules may execute');
  assert.equal(body.ctx.owner_id,owner);assert.equal(body.ctx.bot_id,binding.bot_id);
  assert.equal(body.args.operation==='status'||body.args.operation==='drain'||body.module==='endpoints/dotUxTopicDiagnostic',true);
  return reply({result:await runNative(body.module,body.args,body.ctx,body.sources)});
 };
 const noRelay=createIngressHandler({db:nativeDb,api,crypto:webcrypto,now:()=>now});
 const update=(id,thread=7)=>({update_id:id,message:{message_id:100+id,date:Math.floor(now/1000),from:{id:binding.sender_id,is_bot:false},chat:{id:binding.chat_id,type:'private'},message_thread_id:thread,is_topic_message:true,photo:[{file_id:'synthetic_photo_'+id,file_unique_id:'synthetic_'+id,width:1,height:1,file_size:1}]}});
 let wakeCounter=0;
 const wakeRequest=()=>{const body=JSON.stringify({v:1,wake_id:(++wakeCounter).toString(16).padStart(64,'0'),issued_at:Math.floor(now/1000)});return new Request(senderUrl,{method:'POST',headers:{'Content-Type':'application/json','X-Telegram-Recovery-Signature':createHmac('sha256',Buffer.from(wakeKey,'hex')).update('telegram-recovery-wake-v1.POST.'+senderUrl+'.'+body).digest('hex')},body});};
 async function wake(request=wakeRequest()){
  const {handleRecoveryWake}=await import('../../lib/telegram-recovery.mjs');
  const response=await handleRecoveryWake(request,env,{fetcher:managementFetch,now:()=>now});
  const raw=await response.clone().text();
  if(response.headers.get('X-Telegram-Recovery-Ack'))assert.equal(response.headers.get('X-Telegram-Recovery-Ack'),createHmac('sha256',Buffer.from(wakeKey,'hex')).update('telegram-recovery-ack-v1.POST.'+senderUrl+'.'+raw).digest('hex'));
  assert.ok(!raw.includes(managementToken));assert.ok(!raw.includes(webhookSecret));return response;
 }
 async function scheduled(){
  const {createRecoveryWorker}=await import('../../recovery-worker/index.mjs');
  const worker=createRecoveryWorker({now:()=>now,crypto:webcrypto,log:value=>workerLogs.push(value),fetcher:async(url,request)=>{
   assert.equal(url,senderUrl);assert.equal(new Headers(request.headers).get('OAI-Sites-Authorization'),'Bearer '+serviceBearer);assert.ok(!JSON.stringify(request).includes(managementToken));scheduledRequests.push(request);
   const response=await wake(new Request(url,request));Object.defineProperty(response,'url',{value:url});return response;
  }});
  return worker.scheduled({cron:'* * * * *',scheduledTime:now},{RECOVERY_ENABLED:'true',RECOVERY_HMAC_KEY:wakeKey,SITE_SERVICE_ACCESS_BEARER:serviceBearer});
 }
 return {sender,nativeSql,receiver,env,posts,callbacks,statusReads,managementCalls,scheduledRequests,workerLogs,entered,release:()=>releaseResolve(),now:()=>now,tick:ms=>{now+=ms;},wake,wakeRequest,scheduled,
  seed:async(id,thread=7)=>{const value=update(id,thread);return noRelay(value.message,{update:value});},
  handle:async(id,thread=7)=>{const value=update(id,thread);return runNative('handlers/message',value.message,{update:value});},
  pending:()=>nativeSql.prepare("SELECT update_id FROM dot_bridge_ux_inbox WHERE state='pending' ORDER BY update_id").all().map(r=>r.update_id),
  accepted:()=>nativeSql.prepare("SELECT update_id FROM dot_bridge_ux_inbox WHERE state='accepted' ORDER BY update_id").all().map(r=>r.update_id),
  setProject:(r,s)=>{revision=r;projectSources=s;},
  sources:()=>revisionSources(),setCallbackStatus:s=>{callbackStatus=s;},setNativeRunHook:hook=>{beforeNativeRun=hook;},setStatusTransform:hook=>{statusTransform=hook;},drainNative:()=>runNative('endpoints/dotRelay',{operation:'drain',args:{}},management),
 };
}
