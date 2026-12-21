import assert from 'node:assert/strict';
import { Response } from 'miniflare';
import { bridge, fail, message, origin, token } from '../tests/bridge.mjs';

// Same Miniflare worker, dist/server/index.js, D1 migration and local outbound mocks as the E2E suite.
const b = await bridge(null, { active: false, initialToken: null });
try {
  const setup = action => b.tool('bridge_setup', { action });
  assert.equal((await setup('bind_owner')).state, 'bound_private');
  await b.rotate(token);
  await b.subscribe();
  const activation = await setup('activate');
  assert.equal(activation.state, 'awaiting_start');
  assert.equal(b.state.webhook, origin + '/webhook');
  console.log('1. Private Site pinned the owner (bind_owner). telegram.message subscription and webhook are active.');

  const start = new URL(activation.pairing_url).searchParams.get('start');
  assert.equal((await b.webhook(message(1, { text: '/start ' + start }))).status, 200);
  assert.equal((await b.tool('bridge_status')).installation.state, 'active');
  console.log('2. Owner tapped Start via the one-time link. Private chat is paired.');

  const brief = 'Trip to Kazan';
  const post = (id, text) => b.webhook(message(id, { text, message_thread_id: 7 }));
  assert.equal((await post(2, '/brief ' + brief)).status, 200);
  assert.equal((await b.first('SELECT brief FROM topics WHERE thread_id=7')).brief, brief);
  console.log('3. Command "/brief ' + brief + '" saved the topic brief.');

  b.handlers.event = () => b.by('event').length === 1 ? fail(503) : new Response(null, { status: 204 });
  const question = 'Where should I start the walk?';
  assert.equal((await post(3, question)).status, 200);
  const events = b.by('event');
  assert.equal(events.length, 2);
  assert.deepEqual(events[0].body, events[1].body);
  const { event_id } = events[0].body.data;
  assert.equal((await b.first('SELECT delivery_state FROM messages WHERE event_id=?', event_id)).delivery_state, 'delivered');
  console.log('4. "' + question + '" — dot returned 503. Bridge retried with the same event_id and received 204.');

  const incoming = await b.tool('telegram_read_message', { event_id });
  assert.equal(incoming.text, question);
  assert.equal(incoming.topic_brief_snapshot, brief);
  const answer = 'Start at the Kazan Kremlin.';
  const reply = () => b.tool('telegram_reply', { event_id, action: 'send', content: { kind: 'rich',
    blocks: [{ type: 'paragraph', text: [{ type: 'strong', children: [{ type: 'text', text: answer }] }] }] } });
  const first = await reply();
  assert.equal(first.status, 'sent');
  const wire = b.by('sendRichMessage')[0].body;
  assert.equal(wire.message_thread_id, 7);
  assert.equal(wire.rich_message.blocks[0].text[0].type, 'bold');
  console.log('5. telegram_read_message returned the question and topic brief. telegram_reply formatted the reply in bold — "' + answer + '"');

  const calls = b.calls.length;
  const replay = await reply();
  assert.equal(replay.status, 'sent');
  assert.equal(replay.replayed, true);
  assert.equal(replay.telegram_message_id, first.telegram_message_id);
  assert.equal(b.by('sendRichMessage').length, 1);
  assert.equal(b.calls.length, calls);
  console.log('6. Repeated telegram_reply returned the cached sent result. Only one reply was sent to Telegram.');
} finally {
  await b.dispose();
}
