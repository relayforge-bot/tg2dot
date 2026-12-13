// Runs only inside the disposable guarded Sender built by verify-release.py.
// stdout is piped to the pair step. All identities here are synthetic.
import assert from 'node:assert/strict';
import sender from '../../../sender/dist/server/index.js';
import { database } from '../../../sender/tests/helpers/database.mjs';

const db = database(process.argv[2]);
const owner = 'fixture-owner';
const bot = { id: 200000002, is_bot: true, first_name: 'Fixture' };
const challenge = 'dot-probe fresh_local_setup_fixture_123456';
const update = { update_id: 501, message: {
  message_id: 1, date: Math.floor(Date.now()/1000), chat: { type: 'private', id: 200000001 },
  from: { id: 200000001, is_bot: false, first_name: 'Fixture' }, text: challenge,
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
  assert.equal((await call('telegram_health')).installation_binding,undefined);
  const {candidates} = await call('telegram_inspect_test',{challenge,no_other_consumer_confirmed:true});
  assert.equal(candidates.length,1);
  const bound = await call('telegram_bind_test_chat',{candidate_ref:candidates[0].candidate_ref,challenge,
    owner_confirmed_in_original_chat:true});
  assert.equal(bound.bound,true);
  assert.deepEqual(bound.installation_binding,{verified_bot_id:bot.id,verified_owner_chat_id:update.message.chat.id});
  assert.deepEqual((await call('telegram_health')).installation_binding,bound.installation_binding);
  assert.equal((await call('connector_status')).install_state.phase,'configure');
  process.stdout.write(JSON.stringify(bound.installation_binding));
} finally {
  db.sql.close();
}
