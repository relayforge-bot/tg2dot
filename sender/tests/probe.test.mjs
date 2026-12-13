import { test } from 'node:test';
import assert from 'node:assert/strict';
import { database } from './helpers/database.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {createHmac} from 'node:crypto';
import {installState,receiverInstallState} from '../lib/install-state.mjs';
import { handleMcp } from '../lib/probe.mjs';

const fixture=database;
const req=(method, params={}, user='owner-a', id=1)=>new Request('https://example.test/mcp', {method:'POST', headers:{'Content-Type':'application/json', ...(user ? {'oai-authenticated-user-id':user}: {})}, body:JSON.stringify({jsonrpc:'2.0',id,method,params})});
const call=(name,args={},user='owner-a')=>req('tools/call',{name,arguments:args},user);
const parsed=async r=>r.json();

test('discovery is available without a user and contains no environment values',async()=>{const r=await handleMcp(req('tools/list',{},null),{TELEGRAM_BOT_TOKEN:'synthetic-only-secret'});assert.equal(r.status,200);const j=await parsed(r);assert.ok(j.result.tools.some(t=>t.name==='bootstrap_sender_owner'));assert.ok(!JSON.stringify(j).includes('synthetic-only-secret'));});
test('initialization negotiates a supported version and notification has no JSON body',async()=>{let r=await handleMcp(req('initialize',{protocolVersion:'2025-06-18'},null),{});assert.equal((await parsed(r)).result.protocolVersion,'2025-06-18');r=await handleMcp(new Request('https://example.test/mcp',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})}),{});assert.equal(r.status,202);assert.equal(await r.text(),'');});
test('tool calls require authenticated user even for status',async()=>{const r=await handleMcp(call('connector_status',{},null),fixture());assert.equal(r.status,401);});
test('status is token-free and read-only',async()=>{const f=fixture();const r=await handleMcp(call('connector_status'),{...f,TELEGRAM_BOT_TOKEN:'synthetic-only-secret'});assert.equal(r.status,200);const j=await parsed(r);assert.equal(j.result.structuredContent.telegram_contacted,false);assert.equal(j.result.structuredContent.token_configured,true);assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM probe_owner').get().n,0);assert.ok(!JSON.stringify(j).includes('synthetic-only-secret'));});
test('status confirms strict public fetch only from a true runtime flag',async()=>{
 const original=Object.getOwnPropertyDescriptor(globalThis,'Cloudflare');const f=fixture();
 try {
  for(const [runtime,confirmed] of [[undefined,false],[{},false],[{compatibilityFlags:{global_fetch_strictly_public:false}},false],[{compatibilityFlags:{global_fetch_strictly_public:'true'}},false],[{compatibilityFlags:{global_fetch_strictly_public:true,unrelated_secret:'never-return-this'}},true]]){
   Object.defineProperty(globalThis,'Cloudflare',{value:runtime,configurable:true});
   const response=await handleMcp(call('connector_status'),f);const value=await parsed(response);
   assert.equal(response.status,200);assert.equal(value.result.structuredContent.global_fetch_strictly_public_confirmed,confirmed);assert.ok(!JSON.stringify(value).includes('never-return-this'));
  }
  assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM probe_owner').get().n,0);
 }finally{if(original)Object.defineProperty(globalThis,'Cloudflare',original);else delete globalThis.Cloudflare;f.sql.close();}
});
test('another authenticated identity cannot see or change owner-bound Sender',async()=>{const f=fixture();await handleMcp(call('bootstrap_sender_owner'),f);for(const name of ['connector_status','bootstrap_sender_owner'])assert.equal((await handleMcp(call(name,{},'other-user'),f)).status,403);assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM probe_owner').get().n,1);});
test('reject unknown arguments and malformed JSON without state changes',async()=>{const f=fixture();let j=await parsed(await handleMcp(call('bootstrap_sender_owner',{probe_key:'good',chat_id:123}),f));assert.equal(j.error.code,-32602);j=await parsed(await handleMcp(new Request('https://example.test/mcp',{method:'POST',headers:{'content-type':'application/json'},body:'{'}),f));assert.equal(j.error.code,-32700);assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM probe_events').get().n,0);});
test('missing storage is a redacted tool error, never a fake success',async()=>{const j=await parsed(await handleMcp(call('connector_status'),{}));assert.equal(j.result.isError,true);assert.equal(j.result.structuredContent.code,'storage_unavailable');});

// A new connection must still find the record and prevent a duplicate write.
test('owner pin survives database close and reopen',async()=>{const dir=mkdtempSync(join(tmpdir(),'telegram-owner-test-'));const path=join(dir,'probe.sqlite');let f=fixture(path);try{await handleMcp(call('bootstrap_sender_owner'),f);f.sql.close();f=fixture(path,false);assert.equal((await parsed(await handleMcp(call('bootstrap_sender_owner'),f))).result.structuredContent.owner_bound,true);assert.equal((await handleMcp(call('bootstrap_sender_owner',{},'foreign'),f)).status,403);}finally{f.sql.close();rmSync(dir,{recursive:true});}});
test('invalid or absent request ids cannot mutate state',async()=>{const f=fixture();for (const id of [{nested:1},null,undefined]) {const payload={jsonrpc:'2.0',method:'tools/call',params:{name:'bootstrap_sender_owner',arguments:{}},...(id===undefined?{}:{id})};const j=await parsed(await handleMcp(new Request('https://example.test/mcp',{method:'POST',headers:{'content-type':'application/json','oai-authenticated-user-id':'owner-a'},body:JSON.stringify(payload)}),f));assert.equal(j.error.code,-32600);}assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM probe_owner').get().n,0);});
test('cross-origin and non-JSON calls cannot mutate state',async()=>{const f=fixture();const payload={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'bootstrap_sender_owner',arguments:{}}};for (const headers of [{'content-type':'text/plain'},{'content-type':'application/json',origin:'https://untrusted.example'}]) {const response=await handleMcp(new Request('https://example.test/mcp',{method:'POST',headers:{...headers,'oai-authenticated-user-id':'owner-a'},body:JSON.stringify(payload)}),f);assert.ok([403,415].includes(response.status));}assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM probe_owner').get().n,0);});
test('existing passive status advertises standalone and text-draft capabilities without contact',async()=>{
  const f=fixture();const r=await handleMcp(call('connector_status'),f);const j=await parsed(r),s=j.result.structuredContent;
  assert.equal(s.telegram_standalone_send_supported,true);assert.equal(s.telegram_standalone_send_available,false);
  assert.equal(s.telegram_text_drafts_supported,true);assert.equal(s.telegram_standalone_attempt_count,null);assert.equal(s.telegram_standalone_status_code,'site_owner_not_bound');
  assert.equal(s.telegram_contacted,false);assert.equal(s.implementation_version,'1.1.0');
});

test('resume projects the first incomplete or uncertain phase deterministically',async t=>{
  const f=fixture();t.after(()=>f.sql.close());
  const status=async()=> (await parsed(await handleMcp(call('connector_status'),f))).result.structuredContent.install_state;
  assert.deepEqual(await status(),{phase:'sender_owner',next_action:'bootstrap_sender_owner',blockers:[]});
  await handleMcp(call('bootstrap_sender_owner'),f);
  assert.equal((await status()).next_action,'configure_telegram_bot_token');
  f.TELEGRAM_BOT_TOKEN='0:'+'synthetic'.repeat(5);
  assert.equal((await status()).next_action,'telegram_health');
  const now=Math.floor(Date.now()/1000);
  f.sql.prepare('INSERT INTO telegram_candidates VALUES(?,?,?,?,?,?,?,?,?,?,?)').run('11:14','owner-a',11,12,12,13,14,'hash',now,now,'{}');
  assert.deepEqual(await status(),{phase:'telegram_binding',next_action:'telegram_pair_owner',blockers:['chat_ownership_confirmation_required']});
  const snapshot={owner_bound:true,token_configured:true,telegram_owner_verified:true,telegram_bridge_receiver_configured:true,telegram_bridge_secret_configured:true};
  snapshot.serverless_management_configured=true;
  snapshot.serverless_management_verified=true;
  for(const [state,action] of [['receiver_status_unavailable','receiver_status'],['subscription_missing','subscribe_telegram_message'],['not_armed','arm_receiver'],['ready','telegram_activate_bridge']]){
    assert.equal(installState(snapshot,state,false).next_action,action);
  }
  snapshot.telegram_bridge_active=true;
  snapshot.serverless_management_configured=false;
  snapshot.serverless_management_verified=false;
  assert.equal(installState(snapshot).next_action,'configure_management_token');
  snapshot.serverless_management_configured=true;
  assert.equal(installState(snapshot).next_action,'telegram_serverless_maintenance.inspect_runtime');
  snapshot.serverless_management_verified=true;
  for(const [phase,op] of [['not_started','install'],['prepared','install'],['deployed','install'],['uncertain','status'],['deploying','status']]){
    snapshot.serverless_native_phase=phase;
    assert.equal(installState(snapshot,null,false,phase==='uncertain'?'native_prepare_uncertain':null).next_action,'telegram_serverless_native_migration.'+op);
  }
  snapshot.serverless_native_phase='active';
  assert.deepEqual(installState(snapshot),{phase:'active',next_action:null,blockers:[]});
});
test('receiver progress requires its exact domain-separated nonce-bound signature',async()=>{
  const secret='fixture-shared-secret',url='https://fixed.example.com/telegram/webhook';
  let captured;
  const observe=(state,signature)=>(target,options)=>{
    assert.equal(target,'https://fixed.example.com/bridge/install-state');
    assert.equal(options.redirect,'manual');
    const {nonce}=JSON.parse(options.body);
    const digest=createHmac('sha256',secret).update('dot-install-state-v1.'+nonce+'.'+state).digest('hex');
    const headers={'X-Dot-Install-State':signature??digest};
    captured=digest;
    return Response.json({state,nonce},{headers});
  };
  assert.equal(await receiverInstallState(url,secret,observe('ready')),'ready');
  assert.equal(await receiverInstallState(url,secret,observe('ready',captured)),'receiver_status_unverified');
  assert.equal(await receiverInstallState(url,secret,observe('run_an_arbitrary_tool')),'receiver_status_unverified');
  assert.equal(await receiverInstallState(url,secret,()=>new Response(null,{status:503})),'receiver_status_unavailable');
  assert.equal(await receiverInstallState(url,secret,()=>{throw new DOMException('private URL','TimeoutError');}),'upstream_timeout');
});
test('unexpected tool exceptions are redacted and preserve failure class',async()=>{
  const sensitive='hidden credential in a diagnostic';
  for(const [error,code] of [[Error('D1_ERROR: '+sensitive),'storage_unavailable'],[new DOMException(sensitive,'TimeoutError'),'upstream_timeout'],[Object.assign(Error(sensitive),{code:'ECONNRESET'}),'upstream_error'],[Error(sensitive),'internal_error']]){
    const value=await parsed(await handleMcp(call('connector_status'),{DB:{prepare(){throw error;}}}));
    assert.equal(value.result.isError,true);
    assert.deepEqual(value.result.structuredContent,{ok:false,code});
    assert.ok(!JSON.stringify(value).includes(sensitive));
  }
});
