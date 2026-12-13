import test from 'node:test';
import assert from 'node:assert/strict';
import {handleMcp} from '../lib/probe.mjs';
import {createHash} from 'node:crypto';
import worker from '../worker/entry.mjs';
import {bridgeReceiverUrl} from '../lib/telegram-bridge-config.mjs';
import {database} from './helpers/database.mjs';
const request=(method,params={},user='owner-a')=>new Request('https://example.test/mcp',{method:'POST',headers:{'content-type':'application/json',...(user?{'oai-authenticated-user-id':user}:{})},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
const rpc=async(method,params={},env={},user='owner-a')=>(await handleMcp(request(method,params,user),env)).json();
const excluded=['telegram_begin_response','telegram_keep_response_active','telegram_end_response','synthetic_roundtrip','read_synthetic_probe','emit_synthetic_event','cleanup_synthetic_event','telegram_send_voice_test','telegram_voice_test_status','telegram_clear_command_menu','telegram_command_menu_status','telegram_serverless_reservation_diagnostic','telegram_serverless_transport_probe','telegram_serverless_ux_upgrade'];
test('lite discovery exposes current working scope and no experiments',async()=>{const r=await rpc('tools/list');const names=r.result.tools.map(t=>t.name);for(const n of excluded)assert.ok(!names.includes(n),n);for(const n of ['bootstrap_sender_owner','telegram_reply_to_bridge','telegram_read_attachment','telegram_send_owner_message','telegram_response_status'])assert.ok(names.includes(n),n);assert.ok(!names.includes('telegram_serverless_native_migration'));assert.equal(r.result.tools.find(t=>t.name==='telegram_reply_to_bridge').inputSchema.properties.question,undefined);});
test('excluded tools and synthetic events are rejected, not only hidden',async()=>{for(const name of excluded)assert.equal((await rpc('tools/call',{name,arguments:{}})).error?.code,-32602,name);assert.deepEqual((await rpc('events/list')).result.events,[]);for(const method of ['events/subscribe','events/unsubscribe'])assert.ok((await rpc(method,{})).error);});
test('owner bootstrap pins once, is idempotent and cannot be rebound or take selectors',async()=>{const f=database();try{const call=(user,args={})=>rpc('tools/call',{name:'bootstrap_sender_owner',arguments:args},f,user);assert.equal((await call(null)).error?.code,-32001);assert.equal((await call('owner-a',{user_id:'other'})).error?.code,-32602);assert.equal((await call('owner-a')).result?.structuredContent.owner_bound,true);assert.equal((await call('owner-a')).result?.structuredContent.owner_bound,true);assert.equal((await call('other')).error?.code,-32003);assert.equal(f.sql.prepare('SELECT user_id FROM probe_owner').get().user_id,'owner-a');assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM probe_events').get().n,0);}finally{f.sql.close();}});
test('question requests rejected before any DB or transport work',async()=>{const r=await rpc('tools/call',{name:'telegram_reply_to_bridge',arguments:{receipt:'x'.repeat(80),content:{kind:'plain',text:'Choose'},question:{question_key:'q',options:[{option_id:'a',label:'A'}],expires_in_seconds:60}}});assert.equal(r.error?.code,-32602);});

test('an active Sender without a valid chat binding exposes no setup on the standard route',async t=>{
  const f=database();t.after(()=>f.sql.close());
  const secret='synthetic_webhook_secret_0123456789abcdef';
  const env={DB:f.DB,TELEGRAM_WEBHOOK_SECRET:secret};
  f.sql.prepare('INSERT INTO probe_owner VALUES (1,?)').run('owner-a');
  f.sql.prepare('INSERT INTO telegram_bridge_config VALUES (1,?,?,?,?)').run('owner-a',bridgeReceiverUrl,createHash('sha256').update(secret).digest('hex'),1);
  const fetchRpc=async(path,method,params={},user='owner-a')=>{
    const req=new Request('https://example.test'+path,request(method,params,user));
    return (await worker.fetch(req,env)).json();
  };
  const setup=['bootstrap_sender_owner','telegram_health','telegram_inspect_test','telegram_pair_owner','telegram_bind_test_chat','telegram_send_test_reply','telegram_activate_bridge','telegram_serverless_native_migration','telegram_serverless_maintenance'];
  const names=value=>value.result.tools.map(tool=>tool.name);
  const admin=names(await fetchRpc('/mcp-admin','tools/list'));
  for(const user of ['owner-a',null]){
    const normal=names(await fetchRpc('/mcp','tools/list',{},user));
    assert.ok(normal.includes('telegram_reply_to_bridge'));
    assert.ok(normal.includes('telegram_response_status'));
    assert.deepEqual(admin.filter(n=>!normal.includes(n)).sort(),setup.slice().sort());
  }
  const params={name:'bootstrap_sender_owner',arguments:{}};
  assert.equal((await fetchRpc('/mcp','tools/call',params)).error.code,-32602);
  assert.equal((await fetchRpc('/mcp-admin','tools/call',params)).result.structuredContent.owner_bound,true);
  for(const method of ['tools/list','tools/call']){
    assert.equal((await fetchRpc('/mcp-admin',method,params,null)).error.code,-32001);
    assert.equal((await fetchRpc('/mcp-admin',method,params,'other')).error.code,-32003);
  }
});
