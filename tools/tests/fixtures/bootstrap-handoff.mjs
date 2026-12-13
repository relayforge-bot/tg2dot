// Runs only inside the disposable guarded Sender built by verify-release.py.
// stdout is piped to the pair step. All identities here are synthetic.
import assert from 'node:assert/strict';
import sender from '../../../sender/dist/server/index.js';
import { database } from '../../../sender/tests/helpers/database.mjs';

const db = database(process.argv[2]);
const owner = 'fixture-owner';
const bot = { id: 200000002, is_bot: true, first_name: 'Fixture', username: 'fresh_setup_bot' };

const update = { update_id: 501, message: {
  message_id: 1, date: Math.floor(Date.now()/1000), chat: { type: 'private', id: 200000001 },
  from: { id: 200000001, is_bot: false, first_name: 'Fixture' }, text: '',
}};
const env = { DB:db.DB, TELEGRAM_BOT_TOKEN:'0:'+'synthetic'.repeat(5) };
const fetcher = async url => {
  const name = url.split('/').at(-1);
  const result = {getMe:bot, getWebhookInfo:{url:''}, getUpdates:[update]}[name];
  assert.ok(result, 'Unexpected bootstrap Telegram operation');
  return Response.json({ok:true, result});
};
globalThis.fetch = fetcher;
const call = async (name,args={}) => {
  const request = new Request('https://sender.example.invalid/mcp', {
    method:'POST', headers:{'content-type':'application/json','oai-authenticated-user-id':owner},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}}),
  });
  const rpc = await (await sender.fetch(request,env)).json();
  return rpc.result?.structuredContent ?? rpc.error;
};
try {
  assert.equal((await call('telegram_activate_bridge')).code,-32003);
  assert.equal((await call('bootstrap_sender_owner')).owner_bound,true);
  assert.equal((await call('telegram_send_test_reply',{send_approved:true})).code,-32003);
  for(const user of [owner,'other']){
    const response=await sender.fetch(new Request('https://sender.example.invalid/mcp',{
      method:'POST',headers:{'content-type':'application/json','oai-authenticated-user-id':user},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list',params:{}}),
    }),env);
    if(user!==owner){assert.equal(response.status,403);continue;}
    const catalog=(await response.json()).result.tools;
    assert.deepEqual(catalog.map(t=>t.name).sort(),['bootstrap_sender_owner','connector_status','telegram_health','telegram_pair_owner']);
    assert.equal(catalog.find(t=>t.name==='telegram_pair_owner').annotations.readOnlyHint,false);
  }
  const health=await call('telegram_health');
  assert.equal(health.installation_binding,undefined);
  const link=new URL(health.pairing.url);
  assert.equal(link.origin,'https://t.me');
  assert.equal(link.pathname,'/'+bot.username);
  // Telegram generates this command when the owner presses Start.
  update.message.text='/start '+link.searchParams.get('start');
  const {challenge}=health.pairing;
  assert.equal(challenge,update.message.text);
  assert.equal((await call('telegram_inspect_test',{challenge,no_other_consumer_confirmed:true})).code,-32003);
  const bound = await call('telegram_pair_owner',{challenge,no_other_consumer_confirmed:true,
    owner_confirmed_in_original_chat:true});
  assert.equal(bound.bound,true);
  assert.equal(bound.approved_test_reply,undefined);
  assert.deepEqual(bound.installation_binding,{verified_bot_id:bot.id,verified_owner_chat_id:update.message.chat.id});
  assert.deepEqual((await call('telegram_health')).installation_binding,bound.installation_binding);
  assert.equal((await call('connector_status')).install_state.phase,'configure');
  process.stdout.write(JSON.stringify(bound.installation_binding));
} finally {
  db.sql.close();
}
