import test from 'node:test';
import assert from 'node:assert/strict';
import {handleMcp} from '../lib/probe.mjs';
import {database} from './helpers/database.mjs';
const token='app123:synthetic_management_secret_only';
function fixture(t){const f=database();t.after(()=>f.sql.close());f.sql.prepare('INSERT INTO probe_owner VALUES(1,?)').run('owner');f.sql.prepare('INSERT INTO telegram_binding VALUES(1,?,?,?,?,?,?,?,?)').run('owner',9001,101,101,1,1,'fixture',1);return f;}
const request=(name,args={},user='owner')=>new Request('https://sender.test/mcp',{method:'POST',headers:{'content-type':'application/json',...(user?{'oai-authenticated-user-id':user}:{})},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
test('existing connector status reports Serverless secret presence without remote requests or verification',async t=>{
 const f=fixture(t);let calls=0;
 const response=await handleMcp(request('connector_status'),{DB:f.DB,TGCLOUD_MANAGEMENT_TOKEN:token},{serverless:{fetcher:()=>{calls++;throw Error('must not fetch');}}});
 const result=(await response.json()).result.structuredContent;
 assert.equal(result.serverless_management_configured,true);assert.equal(result.serverless_management_verified,false);assert.equal(result.serverless_management_verification_state,'not_checked');assert.equal(calls,0);assert.ok(!JSON.stringify(result).includes(token));
});
test('fixed read-only canary binds verification to current secret and unchanged bot',async t=>{
 const f=fixture(t);let calls=0;
 const deps={serverless:{fetcher:async()=>{calls++;return Response.json({ok:true,result:{result:{probe_version:1,bot_id:9001,sdk_db:true,sdk_fetch:true,abort_timeout:false,web_crypto:true,set_timeout:false}}});}}};
 const response=await handleMcp(request('telegram_serverless_maintenance',{operation:'inspect_runtime'}),{DB:f.DB,TGCLOUD_MANAGEMENT_TOKEN:token},deps);
 assert.equal((await response.json()).result.structuredContent.bot_identity_verified,true);
 const status=async(secret)=>{const r=await handleMcp(request('connector_status'),{DB:f.DB,TGCLOUD_MANAGEMENT_TOKEN:secret},deps);return (await r.json()).result.structuredContent;};
 assert.equal((await status(token)).serverless_management_verified,true);
 assert.equal((await status('app123:rotated_synthetic_secret')).serverless_management_verified,false);
 assert.equal(calls,2);
});
test('maintenance entry rejects anonymous callers and extra arbitrary source arguments',async t=>{
 const f=fixture(t);
 assert.equal((await handleMcp(request('telegram_serverless_maintenance',{operation:'status'},null),{DB:f.DB,TGCLOUD_MANAGEMENT_TOKEN:token})).status,401);
 const r=await handleMcp(request('telegram_serverless_maintenance',{operation:'inspect_runtime',source:'arbitrary'}),{DB:f.DB,TGCLOUD_MANAGEMENT_TOKEN:token});
 assert.equal((await r.json()).error.code,-32602);
});
test('failed inspection replaces success and changed bot binding invalidates cached verification',async t=>{
 const f=fixture(t);let reject=false;
 const deps={serverless:{fetcher:async()=>reject?new Response(null,{status:403}):Response.json({ok:true,result:{result:{probe_version:1,bot_id:9001}}})}};
 const call=async(name,args={})=>(await(await handleMcp(request(name,args),{DB:f.DB,TGCLOUD_MANAGEMENT_TOKEN:token},deps)).json()).result.structuredContent;
 await call('telegram_serverless_maintenance',{operation:'inspect_runtime'});
 assert.equal((await call('connector_status')).serverless_management_verified,true);
 f.sql.prepare('UPDATE telegram_binding SET bot_id=9002').run();assert.equal((await call('connector_status')).serverless_management_verification_state,'not_checked_for_current_binding');
 f.sql.prepare('UPDATE telegram_binding SET bot_id=9001').run();reject=true;
 assert.equal((await call('telegram_serverless_maintenance',{operation:'inspect_runtime'})).code,'serverless_access_rejected');
 const status=await call('connector_status');assert.equal(status.serverless_management_verified,false);assert.equal(status.serverless_management_verification_state,'failed');assert.equal(status.serverless_management_status_code,'serverless_access_rejected');
});

test('native migration is distinct mutating metadata, owner guarded and rejects arbitrary inputs',async t=>{
 const f=fixture(t);
 assert.equal((await handleMcp(request('telegram_serverless_native_migration',{operation:'status'},null),{DB:f.DB,TGCLOUD_MANAGEMENT_TOKEN:token})).status,401);
 const invalid=await handleMcp(request('telegram_serverless_native_migration',{operation:'prepare',sources:{evil:'code'}}),{DB:f.DB,TGCLOUD_MANAGEMENT_TOKEN:token});assert.equal((await invalid.json()).error.code,-32602);
 const catalog=await handleMcp(new Request('https://sender.test/mcp-admin',{method:'POST',headers:{'content-type':'application/json','oai-authenticated-user-id':'owner'},body:JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/list'})}),{DB:f.DB});
 const migration=(await catalog.json()).result.tools.find(t=>t.name==='telegram_serverless_native_migration');assert.equal(migration.annotations.readOnlyHint,false);assert.deepEqual(migration.inputSchema.properties.operation.enum,['install','prepare','deploy','activate','status','pause','resume','drain']);
 const status=await handleMcp(request('connector_status'),{DB:f.DB});const snapshot=(await status.json()).result.structuredContent;assert.equal(snapshot.serverless_native_phase,'not_started');assert.equal(snapshot.serverless_source_mode,'site_bundle');
});
test('both routes enforce the locally active verified bridge for combined install',async t=>{
 const f=fixture(t),env={DB:f.DB,TGCLOUD_MANAGEMENT_TOKEN:token};
 const tool='telegram_serverless_native_migration';
 const privateCall=req=>new Request('https://sender.test/mcp-admin',{method:'POST',headers:req.headers,body:req.body,duplex:'half'});
 const visible=await handleMcp(privateCall(new Request('https://sender.test/mcp',{method:'POST',headers:{'oai-authenticated-user-id':'owner','content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/list'})})),env);
 const catalog=(await visible.json()).result.tools;
 assert.ok(catalog.find(t=>t.name===tool).inputSchema.properties.operation.enum.includes('install'));
 const invoke=()=>request(tool,{operation:'install'});
 assert.equal((await (await handleMcp(invoke(),env)).json()).result.structuredContent.code,'native_active_bridge_required');
 const response=await handleMcp(privateCall(invoke()),env);
 assert.equal((await response.json()).result.structuredContent.code,'native_active_bridge_required');
});
