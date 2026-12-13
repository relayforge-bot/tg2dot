import {bridgeReceiverUrl} from '../lib/telegram-bridge-config.mjs';
import {UX_SCHEMA} from '../serverless/tgcloud/lib/ux-schema.js';
const uxStepCount=UX_SCHEMA.length+1;
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,createHmac} from 'node:crypto';
import {database} from './helpers/database.mjs';
import {DatabaseSync} from 'node:sqlite';
import {SCHEMA} from '../serverless/tgcloud/lib/schema-init.js';
import {createIngressManagement} from '../serverless/tgcloud/lib/dotIngress.js';
import {createRelay} from '../serverless/tgcloud/lib/dotRelay.js';
import {nativeMigrationTools,validNativeMigrationArgs,runNativeMigrationTool} from '../lib/serverless-native-migration.mjs';
const token='app123:synthetic_management_secret_only',secret='synthetic_webhook_secret_0123456789abcdef';
import {uxContextGuardSources as sources} from '../lib/serverless-runtime-bundle.mjs';
const hash=value=>createHash('sha256').update(value).digest('hex');
const relayKey=createHmac('sha256',secret).update('dot-serverless-relay-key-v1').digest('hex');
const envelope=result=>Response.json({ok:true,result,logs:[token,secret,relayKey]});
test('recovery transport refuses an expired deadline or aborted parent before network',async t=>{
 const f=fixture(t);await f.call('prepare');await f.call('deploy');await f.call('activate');
 const before=f.calls.length;
 assert.equal((await f.call('drain',{deadlineAt:Date.now()-1})).code,'native_request_timeout');
 assert.equal((await f.call('drain',{signal:AbortSignal.abort()})).code,'native_request_timeout');
 assert.equal(f.calls.length,before);
});
test('recovery transport deadline stops a fetcher that ignores abort',async t=>{
 let hang=false;const f=fixture(t,{respond:()=>hang?new Promise(()=>{}):undefined});
 await f.call('prepare');await f.call('deploy');await f.call('activate');hang=true;
 const r=await f.call('drain',{deadlineAt:Date.now()+30});
 assert.equal(r.code,'native_request_timeout');
});
test('process death leaves a drain reservation fenced until its bounded lease expires',async t=>{
 const f=fixture(t,{respond:(_u,_i,b)=>b?.module==='endpoints/dotRelay'&&b.args.operation==='drain'?envelope({result:{ok:true,attempted_count:0,accepted_count:0,rejected_count:0,failed_count:0,blocked_count:0}}):undefined});
 await f.call('prepare');await f.call('deploy');await f.call('activate');
 const reserve=when=>f.sql.prepare("UPDATE telegram_serverless_native_migration SET phase='uncertain',result_code='native_drain_pending',updated_at=?").run(new Date(when).toISOString());
 reserve(Date.now());const before=f.calls.length;assert.equal((await f.call('drain')).ok,false);assert.equal(f.calls.length,before);
 reserve(Date.now()-120001);assert.equal((await f.call('drain')).ok,true);
 assert.equal(f.sql.prepare('SELECT phase FROM telegram_serverless_native_migration').get().phase,'active');
});
test('late completion of an expired drain cannot overwrite its successor journal',async t=>{
 let at=Date.now(),held=true,enteredResolve,release;
 const entered=new Promise(r=>{enteredResolve=r;}),waiting=new Promise(r=>{release=r;});
 const f=fixture(t,{respond:async(_u,_i,b)=>{
  if(b?.module!=='endpoints/dotRelay'||b.args.operation!=='drain')return;
  if(held){held=false;enteredResolve();await waiting;}
  return envelope({result:{ok:true,attempted_count:0,accepted_count:0,rejected_count:0,failed_count:0,blocked_count:0}});
 }});
 await f.call('prepare');await f.call('deploy');await f.call('activate');
 const first=f.call('drain',{now:()=>at});await entered;at+=120001;
 assert.equal((await f.call('drain',{now:()=>at})).ok,true);
 release();assert.equal((await first).ok,false);
 const row=f.sql.prepare('SELECT phase,result_code FROM telegram_serverless_native_migration').get();
 assert.equal(row.phase,'active');assert.equal(row.result_code,null);
});
function fixture(t,{readiness={},badSignature=false,respond,freshDb=false}={}){
 const f=database();t.after(()=>f.sql.close());
 f.sql.exec('CREATE TABLE IF NOT EXISTS telegram_serverless_native_migration(singleton INTEGER PRIMARY KEY,user_id TEXT NOT NULL,phase TEXT NOT NULL,source_hash TEXT NOT NULL,revision INTEGER,result_code TEXT,updated_at TEXT NOT NULL)');
 if(!freshDb){f.sql.prepare("INSERT INTO probe_owner VALUES(1,'owner')").run();f.sql.prepare("INSERT INTO telegram_binding VALUES(1,'owner',9001,101,101,1,1,'fixture',1)").run();f.sql.prepare("INSERT INTO telegram_serverless_verification VALUES(1,'owner',?,9001,'verified',NULL,'now')").run(hash(token));}
 const calls=[];let revision=0,modules={},enabled=false,synced=false,uxEnabled=false,steps=[]; const cutoff=Math.floor(Date.now()/1000)-5;
 const fetcher=async(url,init)=>{
  const body=init.body?JSON.parse(init.body):undefined;calls.push({url,init,body});if(respond){const result=await respond(url,init,body,{get revision(){return revision;},set revision(value){revision=value;},get modules(){return modules;},set modules(value){modules=value;}});if(result!==undefined)return result;}
  if(url.endsWith('/bridge/serverless/ready')){const raw=JSON.stringify({v:1,ready:true,bot_id:9001,chat_id:101,sender_id:101,accept_after:cutoff,relay_enabled:true,subscription_active:true,nonce:body.nonce,...readiness});return new Response(raw,{headers:{'content-type':'application/json','X-Dot-Serverless-Readiness':badSignature?'0'.repeat(64):createHmac('sha256',secret).update('dot-serverless-readiness-v1.'+raw).digest('hex')}});}
  if(url.endsWith('/bridge/serverless/ux-ready')){const raw=JSON.stringify({v:2,ready:true,bot_id:9001,chat_id:101,sender_id:101,accept_after:cutoff,relay_enabled:true,subscription_active:true,schema_version:2,catalog_version:2,relay_version:2,receipt_version:2,nonce:body.nonce,...readiness});return new Response(raw,{headers:{'X-Dot-Serverless-Ux-Readiness':badSignature?'0'.repeat(64):createHmac('sha256',secret).update('dot-serverless-ux-readiness-v2.'+raw).digest('hex')}});}
  if(url.endsWith('/manage/tasks'))return envelope({in_sync:true,queue:{pending:0,running:0},schedules:{}});
  if(url.endsWith('/manage/get'))return envelope({revision,canonical_modules:modules});
  if(url.endsWith('/manage/deploy')){revision=1;modules=structuredClone(body.changed_sources);return envelope({revision,canonical_modules:modules});}
  if(url.endsWith('/manage/webhook/sync')){synced=true;return envelope({in_sync:true});}
  if(url.endsWith('/manage/webhook'))return envelope({url:synced?'https://cloud.telegram.org/app123/webhook':bridgeReceiverUrl,expected:{url:'https://cloud.telegram.org/app123/webhook',allowed_updates:['message','callback_query']},allowed_updates:['message','callback_query'],in_sync:synced});
  assert.ok(url.endsWith('/manage/run'));const op=body.args.operation;
  if(body.module==='endpoints/dotInitialize')return envelope({result:{ok:true,initialized:true,table_count:4}});
  if(body.module==='endpoints/dotSetEnabled')return envelope({result:{ok:true,enabled:true,durable_attempts_preserved:true}});
  if(body.module==='endpoints/dotDeliveryControl')return envelope({result:{ok:true,version:1,prepared:true,bot_id:9001,chat_id:101,sender_id:101,enabled:uxEnabled,relay_enabled:enabled}});
  if(body.module==='endpoints/dotUxControl'){if(op==='prepare_step')steps.push(body.args.step);if(op==='activate_rich_only')uxEnabled=true;return envelope({result:{ok:true,version:2,bot_id:9001,chat_id:101,sender_id:101,accept_after:cutoff,relay_enabled:true,prepared:steps.length===uxStepCount,enabled:uxEnabled,topic_activation_at:null,completed_steps:[...steps],step_count:uxStepCount}});}
  if(body.module==='endpoints/dotIngress')return envelope({result:op==='initialize'?{ok:true,initialized:true,table_count:2}:{ok:true,total_count:2,pending_count:1,accepted_count:1,rejected_count:0,private:secret}});
  assert.equal(body.module,'endpoints/dotRelay');if(op==='configure')return envelope({result:{ok:true,configured:true,already_configured:false,enabled}});if(op==='enable')enabled=true;if(op==='disable')enabled=false;return envelope({result:{ok:true,configured:true,enabled,key:relayKey}});
 };
 const call=(operation,extra={})=>runNativeMigrationTool({operation},{db:f.DB,userId:'owner',token,webhookSecret:secret,nativeSources:sources,fetcher,...extra});
 return {...f,calls,call,fetcher,get modules(){return modules;},get enabled(){return enabled;},setProject:(r,m)=>{revision=r;modules=m;}};
}

test('fresh install prepares current UX, deploys once to revision1, enables rich only',async t=>{
 const f=fixture(t);assert.equal((await f.call('prepare')).ok,true);
 assert.equal(f.calls.filter(c=>c.body?.module==='endpoints/dotUxControl'&&c.body.args.operation==='prepare_step').length,uxStepCount);
 assert.equal((await f.call('deploy')).revision,1);
 assert.deepEqual(f.modules,sources);
 const r=await f.call('activate');assert.equal(r.ok,true,JSON.stringify(r));assert.equal(r.phase,'active');
 const flags=f.sql.prepare('SELECT * FROM telegram_ux_feature_state').get();assert.equal(flags.enabled,1);
 assert.equal(f.calls.filter(c=>c.url.endsWith('/manage/deploy')).length,1);
 assert.equal(f.calls.filter(c=>c.body?.args?.operation==='activate_rich_only').length,1);
 assert.equal((await f.call('activate')).replayed,true);assert.equal(f.calls.filter(c=>c.body?.args?.operation==='activate_rich_only').length,1);
});
test('fresh source cannot be substituted, and a nonempty project is never overwritten',async t=>{
 const f=fixture(t);assert.equal((await f.call('prepare',{nativeSources:{...sources,'lib/evil':'x'}})).ok,false);assert.equal(f.calls.length,0);
 const g=fixture(t);await g.call('prepare');g.setProject(1,sources);assert.equal((await g.call('deploy')).ok,false);assert.equal(g.calls.filter(c=>c.url.endsWith('/manage/deploy')).length,0);
});
test('unknown UX prepare outcome fences every later mutation',async t=>{
 const f=fixture(t,{respond:(_u,_i,b)=>{if(b?.module==='endpoints/dotUxControl'&&b.args.operation==='prepare_step')throw Error('uncertain');}});
 assert.equal((await f.call('prepare')).ok,false);const n=f.calls.length;assert.equal((await f.call('prepare')).ok,false);assert.equal(f.calls.length,n);
});
test('unknown rich activation outcome is never repeated or reconciled from a flag',async t=>{
 const f=fixture(t,{respond:(_u,_i,b)=>{if(b?.module==='endpoints/dotUxControl'&&b.args.operation==='activate_rich_only')throw Error('uncertain');}});
 await f.call('prepare');await f.call('deploy');assert.equal((await f.call('activate')).ok,false);const n=f.calls.length;assert.equal((await f.call('activate')).ok,false);assert.equal(f.calls.length,n);
});
test('prepare refuses nonempty projects before any native schema change',async t=>{
 const f=fixture(t);f.setProject(1,sources);const r=await f.call('prepare');assert.equal(r.ok,false);assert.equal(f.calls.filter(c=>c.init.method==='POST').length,0);
});
test('foreign owner and changed credentials fail before networking',async t=>{
 for(const extra of [{userId:'other'},{token:'app123:changed'}]){const f=fixture(t);assert.equal((await f.call('prepare',extra)).ok,false);assert.equal(f.calls.length,0);}
});
test('signed Receiver UX compatibility must match binding, cutoff and versions',async t=>{
 for(const change of [{bot_id:4},{schema_version:1},{accept_after:2},{subscription_active:false}]){
  const f=fixture(t,{respond:(url,_init,b)=>{if(url.endsWith('/bridge/serverless/ux-ready')){const raw=JSON.stringify({v:2,ready:true,bot_id:9001,chat_id:101,sender_id:101,accept_after:Math.floor(Date.now()/1000)-5,relay_enabled:true,subscription_active:true,schema_version:2,catalog_version:2,relay_version:2,receipt_version:2,nonce:b.nonce,...change});return new Response(raw,{headers:{'X-Dot-Serverless-Ux-Readiness':createHmac('sha256',secret).update('dot-serverless-ux-readiness-v2.'+raw).digest('hex')}});}}});assert.equal((await f.call('prepare')).ok,false);assert.equal(f.calls.some(c=>c.body?.args?.operation==='prepare_step'),false);
 }
});
test('uncertain deployment reconciles only exact source readback without resending',async t=>{
 const f=fixture(t,{respond:(url,_i,b,state)=>{if(url.endsWith('/manage/deploy')){state.revision=1;state.modules=b.changed_sources;throw Error('lost');}}});await f.call('prepare');assert.equal((await f.call('deploy')).ok,false);assert.equal((await f.call('deploy')).reconciled,true);assert.equal(f.calls.filter(c=>c.url.endsWith('/manage/deploy')).length,1);
 const g=fixture(t,{respond:url=>{if(url.endsWith('/manage/deploy'))throw Error('lost');}});await g.call('prepare');await g.call('deploy');assert.equal((await g.call('deploy')).ok,false);assert.equal(g.calls.filter(c=>c.url.endsWith('/manage/deploy')).length,1);
});
test('fresh prepare and activate execute real fixed native schemas and rich-only flags',async t=>{
 const vm=await import('node:vm');const {webcrypto}=await import('node:crypto');const sql=new DatabaseSync(':memory:');t.after(()=>sql.close());
 const db={get:async(q,p={})=>sql.prepare(q).get(p)??null,all:async(q,p={})=>sql.prepare(q).all(p),run:async(q,p={})=>{const r=sql.prepare(q).run(p);return {rowsAffected:Number(r.changes)};}};
 const calls=[];
 const f=fixture(t,{respond:async(url,_i,body)=>{
  if(!url.endsWith('/manage/run'))return;
  calls.push(body.module);const context=vm.createContext({crypto:webcrypto});
  const sdk=new vm.SyntheticModule(['db','api','fetch','BotApiError'],function(){this.setExport('db',db);this.setExport('api',{getMe:async()=>({id:9001,is_bot:true,has_topics_enabled:true})});this.setExport('fetch',async()=>{throw Error('Unexpected external relay');});this.setExport('BotApiError',class extends Error{});},{context});
  const cache=new Map([['sdk',sdk]]);const load=key=>{if(cache.has(key))return cache.get(key);assert.equal(typeof body.sources[key],'string',key);const m=new vm.SourceTextModule(body.sources[key],{context,identifier:key});cache.set(key,m);return m;};
  const entry=load(body.module);await entry.link((specifier,ref)=>specifier==='sdk'?sdk:load(new URL(specifier,'file:///'+ref.identifier+'.js').pathname.slice(1,-3)));await entry.evaluate();return envelope({result:await entry.namespace.default(body.args,body.ctx)});
 }});
 assert.equal((await f.call('prepare')).ok,true);assert.equal(sql.prepare('SELECT enabled FROM dot_bridge_ux_config').get().enabled,0);assert.equal((await f.call('deploy')).ok,true);const r=await f.call('activate');assert.equal(r.ok,true,JSON.stringify(r));const row=sql.prepare('SELECT * FROM dot_bridge_ux_config').get();assert.equal(row.enabled,1);assert.equal(row.chat_id,101);assert.equal(calls.includes('endpoints/dotInitialize'),true);assert.equal((await f.call('pause')).ok,true);assert.equal((await f.call('resume')).ok,true);
});
test('fresh deployment cannot bless an unexpected revision even with matching source bytes',async t=>{
 const f=fixture(t,{respond:(url,_i,b,state)=>{if(url.endsWith('/manage/deploy')){state.revision=2;state.modules=b.changed_sources;return envelope({revision:2});}}});await f.call('prepare');assert.equal((await f.call('deploy')).ok,false);assert.equal((await f.call('deploy')).ok,false);assert.equal(f.calls.filter(c=>c.url.endsWith('/manage/deploy')).length,1);
});
test('bootstrap binds an empty Sender and the private maintenance route still supports individual preparation',async t=>{
 const {handleMcp}=await import('../lib/probe.mjs');
 const vm=await import('node:vm'),{webcrypto}=await import('node:crypto');const nativeSql=new DatabaseSync(':memory:');t.after(()=>nativeSql.close());
 const nativeDb={get:async(q,p={})=>nativeSql.prepare(q).get(p)??null,all:async(q,p={})=>nativeSql.prepare(q).all(p),run:async(q,p={})=>({rowsAffected:Number(nativeSql.prepare(q).run(p).changes)})};
 const f=fixture(t,{freshDb:true,respond:async(url,_init,b)=>{
  if(!url.endsWith('/manage/run'))return;
  const context=vm.createContext({crypto:webcrypto});const sdk=new vm.SyntheticModule(['db','api','fetch','BotApiError'],function(){this.setExport('db',nativeDb);this.setExport('api',{getMe:async()=>({id:9001,is_bot:true,has_topics_enabled:true})});this.setExport('fetch',async()=>{throw Error('No external transport in fixture');});this.setExport('BotApiError',class extends Error{});},{context});
  const cache=new Map([['sdk',sdk]]),load=key=>{if(cache.has(key))return cache.get(key);const m=new vm.SourceTextModule(b.sources[key],{context,identifier:key});cache.set(key,m);return m;};const entry=load(b.module);await entry.link((specifier,ref)=>specifier==='sdk'?sdk:load(new URL(specifier,'file:///'+ref.identifier+'.js').pathname.slice(1,-3)));await entry.evaluate();return envelope({result:await entry.namespace.default(b.args,b.ctx)});
 }});
 const challenge='dot-probe fresh_sender_owner_challenge_123456',botToken='0:'+('synthetic'.repeat(5)),now=Math.floor(Date.now()/1000),botCalls=[];
 const botFetcher=async(url,init)=>{const method=url.split('/').at(-1);botCalls.push(method);const result=method==='getMe'?{id:9001,is_bot:true}:method==='getWebhookInfo'?{url:'',pending_update_count:1}:method==='getUpdates'?[{update_id:51,message:{message_id:61,date:now,chat:{id:101,type:'private'},from:{id:101,is_bot:false},text:challenge}}]:null;assert.notEqual(result,null,method);return Response.json({ok:true,result});};
 const env={DB:f.DB,TELEGRAM_BOT_TOKEN:botToken,TELEGRAM_WEBHOOK_SECRET:secret,TGCLOUD_MANAGEMENT_TOKEN:token};
 const call=async(name,args={},user='owner')=>{const r=await handleMcp(new Request('https://sender.example.test/'+(args.operation==='prepare'?'mcp-admin':'mcp'),{method:'POST',headers:{'content-type':'application/json','oai-authenticated-user-id':user},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})}),env,{fetcher:botFetcher,serverless:{fetcher:f.fetcher}});const rpc=await r.json();assert.equal(rpc.error,undefined,JSON.stringify(rpc));return rpc.result.structuredContent;};
 for(const table of ['probe_owner','telegram_binding','telegram_serverless_verification','telegram_serverless_native_migration'])assert.equal(f.sql.prepare('SELECT COUNT(*) AS n FROM '+table).get().n,0);
 assert.equal((await call('bootstrap_sender_owner')).owner_bound,true);
 const inspect=await call('telegram_inspect_test',{challenge,no_other_consumer_confirmed:true});assert.equal(inspect.candidates.length,1);assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM telegram_binding').get().n,0);
 assert.equal((await call('telegram_bind_test_chat',{candidate_ref:inspect.candidates[0].candidate_ref,challenge,owner_confirmed_in_original_chat:true})).bound,true);
 assert.equal((await call('telegram_serverless_native_migration',{operation:'prepare'})).code,'native_management_verification_required');assert.equal(f.calls.length,0);
 const verified=await call('telegram_serverless_maintenance',{operation:'inspect_runtime'});assert.equal(verified.ok,true,JSON.stringify(verified));assert.equal(verified.verification_cached,true);
 const row=f.sql.prepare('SELECT * FROM telegram_serverless_verification').get();assert.equal(row.state,'verified');assert.equal(row.secret_hash,hash(token));assert.equal(row.bot_id,9001);
 const prepared=await call('telegram_serverless_native_migration',{operation:'prepare'});assert.equal(prepared.ok,true,JSON.stringify(prepared));assert.equal(prepared.phase,'prepared');assert.equal(f.sql.prepare('SELECT mode FROM telegram_serverless_route_state').get().mode,'active');assert.equal(f.sql.prepare('SELECT enabled FROM telegram_ux_feature_state').get().enabled,0);
 assert.equal(nativeSql.prepare('SELECT enabled FROM dot_bridge_ux_config').get().enabled,0);
 assert.equal(nativeSql.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table' AND name IN ('dot_bridge_delivery','dot_bridge_rejections')").get().n,2);
 assert.equal(botCalls.includes('sendMessage'),false);
});
test('delivery pause and explicit resume preserve fresh profile without readiness or webhook mutation',async t=>{
 const f=fixture(t);await f.call('prepare');await f.call('deploy');await f.call('activate');const start=f.calls.length;
 assert.equal((await f.call('pause')).phase,'paused');assert.equal((await f.call('resume')).phase,'active');
 assert.equal(f.calls.slice(start).some(c=>c.url.includes('/bridge/')||c.url.endsWith('/webhook/sync')),false);
});
test('delivery drain exposes bounded bootstrap progress and stays fenced after an unknown call',async t=>{
 let uncertain=false;const f=fixture(t,{respond:(_u,_i,b)=>{if(b?.module==='endpoints/dotRelay'&&b.args.operation==='drain'){if(uncertain)throw Error('lost');return envelope({result:{ok:true,attempted_count:0,accepted_count:0,rejected_count:0,failed_count:0,blocked_count:0,bootstrap_pending:true}});}}});
 await f.call('prepare');await f.call('deploy');await f.call('activate');const r=await f.call('drain');assert.equal(r.bootstrap_pending,true);assert.equal(r.autonomous_wake_supported,false);
 uncertain=true;assert.equal((await f.call('drain')).ok,false);const at=f.calls.length;assert.equal((await f.call('pause')).ok,false);assert.equal(f.calls.length,at);
});
test('paused delivery cannot resume with foreign native binding, questions ON or rich OFF',async t=>{
 for(const bad of [{chat_id:102},{sender_id:102},{bot_id:9002},{enabled:false},{relay_enabled:true}]){
  let corrupt=false;const f=fixture(t,{respond:(_u,_i,b)=>{if(corrupt&&b?.module==='endpoints/dotDeliveryControl')return envelope({result:{ok:true,version:1,prepared:true,bot_id:9001,chat_id:101,sender_id:101,enabled:true,relay_enabled:false,...bad}});}});
  await f.call('prepare');await f.call('deploy');await f.call('activate');assert.equal((await f.call('pause')).ok,true);corrupt=true;const n=f.calls.length;
  assert.equal((await f.call('resume')).ok,false);assert.equal(f.calls.slice(n).some(c=>c.body?.module==='endpoints/dotRelay'&&c.body.args.operation==='enable'),false);
 }
});
test('unknown fresh sidecar initialization stays fenced without a second schema call',async t=>{
 const f=fixture(t,{respond:(_u,_i,b)=>{if(b?.module==='endpoints/dotDeliveryControl'&&b.args.operation==='prepare_fresh')throw Error('uncertain');}});
 assert.equal((await f.call('prepare')).ok,false);const n=f.calls.length;assert.equal((await f.call('prepare')).ok,false);assert.equal(f.calls.length,n);
});
test('unknown delivery toggle cannot be overwritten by opposite toggle or activate',async t=>{
 let lose=false;const f=fixture(t,{respond:(_u,_i,b)=>{if(lose&&b?.module==='endpoints/dotRelay'&&b.args.operation==='disable')throw Error('unknown');}});
 await f.call('prepare');await f.call('deploy');await f.call('activate');lose=true;assert.equal((await f.call('pause')).ok,false);const n=f.calls.length;
 for(const op of ['resume','activate','pause'])assert.equal((await f.call(op)).ok,false);assert.equal(f.calls.length,n);
});

test('activation requires the deployed callback handler and Telegram subscription for approvals', async t => {
 const nativeUrl='https://cloud.telegram.org/app123/webhook';let synced=false;
 const f=fixture(t,{respond:(url)=>{
   if(url.endsWith('/manage/webhook/sync'))synced=true;
   if(synced&&url.endsWith('/manage/webhook'))return envelope({url:nativeUrl,expected:{url:nativeUrl},in_sync:true,allowed_updates:['message']});
 }});
 assert.equal((await f.call('prepare')).ok,true);
 assert.equal((await f.call('deploy')).ok,true);
 const deployment=f.calls.find(call=>call.url.endsWith('/manage/deploy'));
 assert.ok(deployment.body.manifest.includes('handlers/callback_query'));
 assert.ok(deployment.body.changed_sources['handlers/callback_query'].includes('createApprovalHandler'));
 assert.equal((await f.call('activate')).ok,false);
 assert.equal(f.sql.prepare('SELECT phase FROM telegram_serverless_native_migration').get().phase,'uncertain');
});

test('one confirmed install reaches revision 1 and replay only verifies the live profile',async t=>{
 const f=fixture(t);
 const result=await f.call('install');
 assert.equal(result.ok,true,JSON.stringify(result));
 assert.deepEqual(result.completed,['prepare','deploy','activate']);
 assert.equal(result.phase,'active');assert.equal(result.revision,1);
 assert.equal(result.automatic_retry_allowed,false);
 const repeated=await f.call('install');
 assert.equal(repeated.replayed,true);
 for(const suffix of ['/manage/deploy','/manage/webhook/sync']){
  assert.equal(f.calls.filter(c=>c.url.endsWith(suffix)).length,1);
 }
 assert.equal(f.calls.filter(c=>c.body?.args?.operation==='activate_rich_only').length,1);
});
test('install resumes only from a known checkpoint, never from a paused or uncertain state',async t=>{
 for(const start of ['prepared','deployed']){
  const f=fixture(t);
  await f.call('prepare');
  if(start==='deployed')await f.call('deploy');
  const r=await f.call('install');
  assert.deepEqual(r.completed,start==='deployed'?['activate']:['deploy','activate']);
  assert.equal(r.phase,'active');
  assert.equal(f.calls.filter(c=>c.url.endsWith('/manage/deploy')).length,1);
  await f.call('pause');
  const before=f.calls.length;
  assert.equal((await f.call('install')).code,'native_install_requires_inspection');
  assert.equal(f.calls.length,before);
 }
 const f=fixture(t,{respond:url=>{if(url.endsWith('/manage/deploy'))throw Error('lost response');}});
 const failed=await f.call('install');
 assert.equal(failed.ok,false);assert.equal(failed.phase,'uncertain');
 assert.equal(failed.stopped_at,'deploy');assert.deepEqual(failed.completed,['prepare']);
 assert.equal(f.calls.some(c=>c.url.endsWith('/manage/webhook/sync')),false);
 const before=f.calls.length;
 assert.equal((await f.call('install')).code,'native_install_requires_inspection');
 assert.equal(f.calls.length,before);
});
test('combined install preserves management verification, source pin, empty project and signed readiness',async t=>{
 const f=fixture(t);
 assert.equal((await f.call('install',{token:'app123:another_token'})).code,'native_management_verification_required');
 assert.equal((await f.call('install',{nativeSources:{...sources,'lib/other':'other'}})).code,'native_source_bundle_not_reviewed');
 assert.equal(f.calls.length,0);
 f.setProject(1,{});
 assert.equal((await f.call('install')).code,'native_project_not_empty');
 const bad=fixture(t,{badSignature:true});
 assert.equal((await bad.call('install')).code,'native_receiver_readiness_invalid');
 assert.equal(bad.calls.some(c=>c.url.endsWith('/manage/run')),false);
});

test('fresh install requires Telegram tasks in this environment, never takes over existing work',async t=>{
 const clean={in_sync:true,queue:{pending:0,running:0},schedules:{}};
 for(const [changed,code] of [[{in_sync:false},'native_tasks_not_in_sync'],[{in_sync:null},'native_tasks_unverified'],
    [{queue:{pending:1,running:0}},'native_tasks_not_empty'],[{schedules:{foreign:{}}},'native_tasks_not_empty']]){
  const f=fixture(t,{respond:url=>url.endsWith('/manage/tasks')?envelope({...clean,...changed}):undefined});
  const result=await f.call('install');
  assert.equal(result.code,code);assert.equal(result.stopped_at,'prepare');
  assert.ok(f.calls.every(c=>c.init.method==='GET'));
 }
});
test('task status is aggregate only and environment drift stops activation before mutations',async t=>{
 let drift=false;
 const f=fixture(t,{respond:url=>url.endsWith('/manage/tasks')?envelope({in_sync:!drift,queue:{pending:0,running:0},schedules:{},private:token}):undefined});
 await f.call('prepare');await f.call('deploy');drift=true;
 const result=await f.call('install');assert.equal(result.code,'native_tasks_not_in_sync');
 assert.equal(f.calls.some(c=>c.url.endsWith('/manage/webhook/sync')),false);
 const status=await f.call('status');
 assert.deepEqual(status.tasks,{available:true,in_sync:false,pending:0,running:0,schedules:0});
 assert.ok(!JSON.stringify(status).includes(token));
 assert.equal(f.calls.some(c=>c.url.endsWith('/manage/tasks/sync')),false);
});

test('explicit verification catches remote drift after activation without deploying, sending or writing',async t=>{
 let drift='';
 const f=fixture(t,{respond:(url,init,body)=>{
  if (drift==='hook'&&url.endsWith('/manage/webhook'))return envelope({url:'https://elsewhere.example',in_sync:false});
  if (drift==='tasks'&&url.endsWith('/manage/tasks'))return envelope({in_sync:false,queue:{pending:0,running:0},schedules:{}});
  if (drift==='source'&&url.endsWith('/manage/get'))return envelope({revision:1,canonical_modules:{extra:'invalid'}});
  if (drift==='receiver'&&url.endsWith('/bridge/serverless/ready'))return new Response(null,{status:401});
  if (drift==='relay'&&body?.module==='endpoints/dotRelay')return envelope({result:{ok:true,enabled:false,configured:true}});
 }});
 assert.equal((await f.call('install')).phase,'active');
 const start=f.calls.length;
 const snapshot=()=>f.sql.prepare('SELECT * FROM telegram_serverless_native_migration').get();
 const active=snapshot();
 const check=()=>f.call('status',{verifyActive:true});
 assert.equal((await check()).verified,true);
 for(drift of ['hook','tasks','source','receiver','relay']){
  const result=await check();
  assert.equal(result.verified,false,drift);
  assert.equal(result.automatic_retry_allowed,false);
  assert.ok(![token,secret,'https://elsewhere.example','canonical_modules'].some(item=>JSON.stringify(result).includes(item)));
 }
 assert.deepEqual(snapshot(),active);
 for(const {url,body,init} of f.calls.slice(start)){
  if(init.method==='GET'||url.endsWith('/bridge/serverless/ready'))continue;
  assert.ok(url.endsWith('/manage/run'));
  assert.equal(body.args.operation,'status');
 }
});

test('a static site or changed webhook stops install before taking over another setup',async t=>{
 for(const [field,want] of [['static','native_project_not_empty'],['schedules','native_project_not_empty'],['hook','unrelated_webhook_present']]){
  const f=fixture(t,{respond:(url)=>{
   if(field==='hook'&&url.endsWith('/manage/webhook'))return envelope({url:'https://other.example/handler'});
   if(field!=='hook'&&url.endsWith('/manage/get'))return envelope({revision:0,canonical_modules:{},[field]:{foreign:{}}});
  }});
  const result=await f.call('install');
  assert.equal(result.code,want);
  assert.equal(f.calls.filter(c=>c.init.method!=='GET').length,0);
  assert.equal(f.sql.prepare('SELECT count(*) n FROM telegram_serverless_native_migration').get().n,0);
 }
});

test('a new third-party webhook after deploy must survive a resumed install',async t=>{
 let changed=false;
 const f=fixture(t,{respond:url=>changed&&url.endsWith('/manage/webhook')?envelope({url:'https://other.example/handler'}):undefined});
 assert.equal((await f.call('prepare')).ok,true);
 assert.equal((await f.call('deploy')).ok,true);
 changed=true;
 const result=await f.call('install');
 assert.equal(result.code,'unrelated_webhook_present');
 assert.equal(result.phase,'deployed');
 assert.ok(!f.calls.some(c=>c.url.endsWith('/manage/webhook/sync')||c.body?.args?.operation==='activate_rich_only'));
});
