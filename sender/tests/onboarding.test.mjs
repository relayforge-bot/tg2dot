import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { bridgeReceiverUrl } from '../lib/telegram-bridge-config.mjs';
import { handleMcp } from '../lib/probe.mjs';
import { database } from './helpers/database.mjs';

const migration = 'telegram_serverless_native_migration';
const maintenance = 'telegram_serverless_maintenance';
const secret = 'synthetic_webhook_secret_0123456789abcdef';
const token = 'app123:synthetic_management_secret_only';
const hash = value => createHash('sha256').update(value).digest('hex');

function setup(t, {activate = true, bind = true} = {}) {
  const f = database();
  t.after(()=>f.sql.close());
  const env = {DB:f.DB,TELEGRAM_WEBHOOK_SECRET:secret,TELEGRAM_BOT_TOKEN:'0:'+'synthetic'.repeat(5),TGCLOUD_MANAGEMENT_TOKEN:token};
  f.sql.prepare("INSERT INTO probe_owner VALUES(1,'owner')").run();
  if (bind) f.sql.prepare("INSERT INTO telegram_binding VALUES(1,'owner',9001,101,101,1,1,'fixture',1)").run();
  if (activate) f.sql.prepare("INSERT INTO telegram_bridge_config VALUES(1,'owner',?,?,1)").run(bridgeReceiverUrl,hash(secret));
  function journal(phase,revision=null,code=null) {
    f.sql.prepare("INSERT OR REPLACE INTO telegram_serverless_native_migration VALUES(1,'owner',?,?,?,?,?)")
      .run(phase,'a'.repeat(64),revision,code,new Date().toISOString());
  }
  let probes = 0;
  const serverless = {fetcher:async (url,init)=>{
    probes++;
    assert.ok(url.endsWith('/manage/run'));
    assert.ok(['endpoints/dotReadOnlyProbe','endpoints/dotTransportProbe'].includes(JSON.parse(init.body).module));
    return Response.json({ok:true,result:{result:{probe_version:1,bot_id:9001}}});
  }};
  async function rpc(method,params,user='owner',path='/mcp') {
    const req = new Request('https://sender.example.com'+path,{method:'POST',
      headers:{'content-type':'application/json','mcp-protocol-version':'2026-07-28',
        ...(user?{'oai-authenticated-user-id':user}:{})},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
    return (await handleMcp(req,env,{serverless})).json();
  }
  const list = async (...args)=>(await rpc('tools/list',{},...args)).result.tools;
  const call = (name,args={},...opts)=>rpc('tools/call',{name,arguments:args},...opts);
  const status = async ()=>(await call('connector_status')).result.structuredContent;
  return {...f,env,rpc,list,call,status,journal,get probes(){return probes;}};
}

const operations = (tools,name)=>tools.find(t=>t.name===name)?.inputSchema.properties.operation.enum;
const setupNames = tools=>tools.filter(t=>[maintenance,migration,'telegram_activate_bridge','telegram_health',
  'bootstrap_sender_owner','telegram_pair_owner','telegram_bind_test_chat','telegram_inspect_test','telegram_send_test_reply'].includes(t.name))
  .map(t=>t.name).sort();

test('a resumed base bridge can inspect and finish on the published Sender endpoint alone',async t=>{
  const f=setup(t);
  const visible=await f.list();
  assert.deepEqual(setupNames(visible),[maintenance,migration]);
  assert.deepEqual(operations(visible,migration),['install','status']);
  assert.deepEqual(operations(visible,maintenance),['status','inspect_runtime']);
  assert.equal(visible.find(tool=>tool.name===migration).annotations.readOnlyHint,false);
  assert.equal((await f.call('connector_status')).result.structuredContent.serverless_management_verified,false);
  const inspected=await f.call(maintenance,{operation:'inspect_runtime'});
  assert.equal(inspected.result.structuredContent.bot_identity_verified,true);
  assert.equal((await f.status()).serverless_management_verified,true);
  assert.equal(f.probes,2);
  assert.ok(!JSON.stringify(inspected).includes(token));
  for(const operation of ['prepare','deploy','activate','pause','resume','drain']){
    assert.equal((await f.call(migration,{operation})).error.code,-32602,operation);
  }
  for(const name of ['bootstrap_sender_owner','telegram_health','telegram_activate_bridge','telegram_send_test_reply']){
    const args=name==='telegram_activate_bridge'?{activate_approved:true}:name==='telegram_send_test_reply'?{send_approved:true}:{};
    assert.equal((await f.call(name,args)).error.code,-32602,name);
  }
  assert.equal(f.probes,2);
});

test('setup catalogue is safe to cache before activation, but no premature deploy is possible',async t=>{
  const f=setup(t,{activate:false});
  assert.ok(operations(await f.list(),migration).includes('install'));
  const result=await f.call(migration,{operation:'install'});
  assert.equal(result.result.structuredContent.code,'native_active_bridge_required');
  assert.equal((await f.call(migration,{operation:'prepare'})).error.code,-32602);
  assert.equal(f.probes,0);
});

test('a stale catalogue never authorizes owner-only setup tools or arbitrary arguments',async t=>{
  const f=setup(t);
  assert.deepEqual(setupNames(await f.list(null)),[]);
  assert.equal((await f.rpc('tools/list',{},'other')).error.code,-32003);
  for(const [user,code] of [[null,-32001],['other',-32003]]){
    assert.equal((await f.call(maintenance,{operation:'inspect_runtime'},user)).error.code,code);
    assert.equal((await f.call(migration,{operation:'install'},user)).error.code,code);
  }
  assert.equal((await f.call(migration,{operation:'install',url:'https://elsewhere.example'})).error.code,-32602);
  assert.equal((await f.call(maintenance,{operation:'inspect_runtime',token:'never'})).error.code,-32602);
  const invalid=setup(t,{bind:false});
  assert.deepEqual(setupNames(await invalid.list()),[]);
  assert.equal((await invalid.call(maintenance,{operation:'inspect_runtime'})).error.code,-32602);
  assert.equal(f.probes+invalid.probes,0);
});

test('confirmed checkpoints can resume install, uncertain phases can only inspect',async t=>{
  const f=setup(t);
  for (const [phase,revision] of [['prepared',null],['deployed',1]]){
    f.journal(phase,revision);
    assert.deepEqual(operations(await f.list(),migration),['install','status']);
  }
  for (const [phase,code] of [['deploying','native_deploy_pending'],['uncertain','native_prepare_uncertain']]){
    f.journal(phase,null,code);
    assert.deepEqual(operations(await f.list(),migration),['status']);
    assert.equal((await f.call(migration,{operation:'install'})).error.code,-32602);
    assert.equal((await f.status()).install_state.next_action,migration+'.status');
  }
  assert.equal(f.probes,0);
});

test('native success and pause lock setup even with a stale tool list, misplaced secret or token change',async t=>{
  const f=setup(t);
  for(const [phase,code] of [['active',null],['paused',null],['uncertain','native_pause_uncertain']]){
    f.journal(phase,1,code);
    for(const value of [secret,'wrong-secret',undefined]){
      f.env.TELEGRAM_WEBHOOK_SECRET=value;
      assert.deepEqual(setupNames(await f.list()),[]);
      for(const [name,args] of [[maintenance,{operation:'inspect_runtime'}],[migration,{operation:'install'}],
        [migration,{operation:'status'}],['telegram_activate_bridge',{activate_approved:true}]]){
        assert.equal((await f.call(name,args)).error.code,-32602);
      }
      assert.ok(!(await f.status()).install_state.next_action?.startsWith('telegram_serverless_'));
    }
  }
  assert.ok(operations(await f.list('owner','/mcp-admin'),migration).includes('pause'));
  assert.equal(f.probes,0);
});

test('missing or mismatched keys on a recorded bridge lead to review, never fresh bootstrap',async t=>{
  const f=setup(t);
  for (const secret of ['changed',undefined]) {
    f.env.TELEGRAM_WEBHOOK_SECRET=secret;
    assert.equal((await f.status()).install_state.next_action,'review_existing_installation');
    assert.deepEqual(setupNames(await f.list()),[]);
  }
});

test('explicit final check has no effects before activation and no caller-chosen targets',async t=>{
  const f=setup(t);
  assert.equal((await f.call('connector_status',{verify_native:true})).result.structuredContent.code,'native_activation_required');
  for(const args of [{verify_native:'yes'},{verify_native:true,url:'https://example.invalid'}, {code:'run'}]){
    assert.equal((await f.call('connector_status',args)).error.code,-32602);
  }
  assert.equal((await f.call('connector_status',{verify_native:true},'someone')).error.code,-32003);
  assert.equal(f.probes,0);
});

test('the owner sees only personal actions, the dot gets the existing connection and no test prompt',async t=>{
  const f=setup(t,{activate:false,bind:false});
  delete f.env.TELEGRAM_BOT_TOKEN;
  let status=await f.status();
  assert.equal(status.onboarding.actor,'owner');
  assert.equal(status.onboarding.secret_name,'TELEGRAM_BOT_TOKEN');
  assert.equal(status.onboarding.test_message_required,false);
  f.env.TELEGRAM_BOT_TOKEN='0:'+'synthetic'.repeat(5);
  status=await f.status();
  assert.equal(status.next_step,'telegram_health');
  assert.equal(status.onboarding.actor,'dot');
  assert.equal(status.onboarding.endpoint,'/mcp');
  assert.equal(status.onboarding.secret_name,undefined);
  assert.equal(status.onboarding.first_reply_confirmed,false);
  assert.equal(f.probes,0);
});

test('a wrong Serverless bot is a specific credential problem, never an install instruction',async t=>{
  const f=setup(t);
  f.sql.prepare("INSERT INTO telegram_serverless_verification VALUES (1,'owner',?,9001,'failed','serverless_bot_identity_mismatch',?)")
    .run(hash(token),new Date().toISOString());
  const status=await f.status();
  assert.equal(status.next_step,'configure_management_token');
  assert.deepEqual(status.install_state.blockers,['serverless_bot_identity_mismatch']);
  assert.equal(status.onboarding.secret_name,'TGCLOUD_MANAGEMENT_TOKEN');
  assert.equal(status.onboarding.actor,'owner');
  assert.ok(!JSON.stringify(status).includes(token));
});

test('a test send is not exposed during pairing or on a freshly configured Sender',async t=>{
  for(const bind of [false,true]){
    const f=setup(t,{bind,activate:false});
    assert.ok(!(await f.list()).some(tool=>tool.name==='telegram_send_test_reply'));
    assert.equal((await f.call('telegram_send_test_reply',{send_approved:true})).error.code,-32602);
  }
});

test('a single visit to protected settings covers both missing keys and lists no saved values',async t=>{
  const f=setup(t,{activate:false,bind:false});
  delete f.env.TELEGRAM_BOT_TOKEN;
  delete f.env.TGCLOUD_MANAGEMENT_TOKEN;
  let status=await f.status();
  assert.deepEqual(status.onboarding.secret_names,['TELEGRAM_BOT_TOKEN','TGCLOUD_MANAGEMENT_TOKEN']);
  assert.equal(status.onboarding.management_consent_required,true);
  f.env.TGCLOUD_MANAGEMENT_TOKEN=token;
  status=await f.status();
  assert.deepEqual(status.onboarding.secret_names,['TELEGRAM_BOT_TOKEN']);
  assert.equal(status.onboarding.management_consent_required,undefined);
  assert.ok(!JSON.stringify(status).includes(token));
  f.env.TELEGRAM_BOT_TOKEN='0:'+'synthetic'.repeat(5);
  assert.equal((await f.status()).onboarding.secret_names,undefined);
});

test('a pasted key in the wrong field points to that field without any provider request',async t=>{
  const f=setup(t,{activate:false,bind:false});
  f.env.TELEGRAM_BOT_TOKEN=token;
  let status=await f.status();
  assert.equal(status.next_step,'configure_telegram_bot_token');
  assert.deepEqual(status.install_state.blockers,['token_format_invalid']);
  assert.deepEqual(status.onboarding.secret_names,['TELEGRAM_BOT_TOKEN']);
  assert.ok(!JSON.stringify(status).includes(token));
  const g=setup(t);
  const misplaced='0:'+'synthetic'.repeat(4);
  g.env.TGCLOUD_MANAGEMENT_TOKEN=misplaced;
  status=await g.status();
  assert.equal(status.next_step,'configure_management_token');
  assert.deepEqual(status.install_state.blockers,['serverless_management_secret_missing_or_invalid']);
  assert.deepEqual(status.onboarding.secret_names,['TGCLOUD_MANAGEMENT_TOKEN']);
  assert.ok(!JSON.stringify(status).includes(misplaced));
  assert.equal(f.probes+g.probes,0);
});
