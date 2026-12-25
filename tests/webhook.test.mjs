import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { Response } from 'miniflare';
import { bridge, callback, message, fail } from './bridge.mjs';

async function post(b, id, extra = {}) {
  assert.equal((await b.webhook(message(id, extra))).status, 200);
}
const inThread = (id, fields = {}) => ({ message_thread_id: id, ...fields });
const resetCooldown = b => b.run('UPDATE installation SET last_command_at=0');
const eventId = (update, msg = update) => 'evt_tg_' + createHash('sha256').update([123, 42, update, msg].join(':')).digest('hex');

test('only owner messages admitted; service, edited and replayed updates cannot create duplicate events', async t => {
  const b = await bridge(t);
  await b.subscribe();
  await post(b, 1);
  for (const patch of [{ chat: { id: 42, type: 'group' } }, { from: { id: 9, is_bot: false } },
    { from: { id: 42, is_bot: true } }, { edit_date: 1 }, { sticker: {} },
    { animation: {}, document: { file_id: 'x' } }, { text: undefined, pinned_message: {} },
    { text: '/drain', forward_origin: {} }, { text: '/status', quote: {} }, { text: '/help', reply_to_message: {} },
    { text: '/brief', business_connection_id: 'x' }]) await post(b, 3, patch);
  await b.webhook({ update_id: 4, edited_message: message(4).message });
  assert.equal(b.by('event').length, 0);
  assert.equal(b.by('sendMessage').length, 0);
  await post(b, 6);
  await post(b, 6);
  assert.equal(b.by('event').length, 1);
  const event = b.by('event')[0];
  assert.equal(event.body.eventId, eventId(6));
  assert.equal(event.headers.get('webhook-id'), eventId(6));
  assert.deepEqual(event.body.data, { event_id: eventId(6), update_id: 6, message_id: 6, type: 'text' });
  assert.equal(b.by('setMessageReaction').length, 1);
  assert.equal(b.by('setMessageReaction')[0].body.reaction[0].emoji, '⚡');
});

test('owner can reply with /status in the same topic under the shared cooldown', async t => {
  const b = await bridge(t);
  await b.subscribe();
  const reply = inThread(8, { text: '/status',
    reply_to_message: { message_id: 5, from: { id: 123, is_bot: true }, text: '/drain' } });
  for (const [i, patch] of [
    { from: { id: 9, is_bot: false } }, { forward_origin: {} }, { forward_date: 1 },
    { quote: { text: '/status', position: 0 } }, { external_reply: {} }, { via_bot: {} },
    { text: '/brief change' }, { text: '/drain' }, { text: '/status extra' },
  ].entries()) await post(b, 10 + i, { ...reply, ...patch });
  assert.equal(b.by('sendMessage').length, 0);
  await post(b, 20, reply);
  assert.equal(b.by('sendMessage').length, 1);
  const { chat_id, message_thread_id, text } = b.by('sendMessage')[0].body;
  assert.equal(chat_id, 42);
  assert.equal(message_thread_id, 8);
  assert.match(text, /^Queue.*Pending.*Next retry/s);
  await post(b, 21, { text: '/status' });
  assert.equal(b.by('sendMessage').length, 1);
  assert.equal(await b.first('SELECT * FROM messages'), null);
  assert.equal(b.by('event').length, 0);

  await resetCooldown(b);
  await post(b, 22, inThread(8, { text: 'hello', reply_to_message: { message_id: 20, text: '/status' } }));
  assert.equal(b.by('sendMessage').length, 1);
  assert.equal(b.by('event').length, 1);
});

test('topic lifecycle watermark survives late service messages and display changes', async t => {
  const b = await bridge(t);
  const row = () => b.first("SELECT * FROM topics WHERE topic_key='thread:8'");
  await post(b, 10, inThread(8, { forum_topic_closed: {} }));
  await post(b, 7, inThread(8, { forum_topic_created: { name: 'older' } }));
  await post(b, 11, inThread(8, { forum_topic_edited: { name: 'new' } }));
  await post(b, 9, inThread(8, { forum_topic_reopened: {} }));
  assert.equal((await row()).is_closed, 1);
  assert.equal((await row()).name, 'new');
  await post(b, 12, inThread(8, { forum_topic_reopened: {} }));
  assert.equal((await row()).is_closed, 0);
  await post(b, 13, { general_forum_topic_hidden: {} });
  assert.equal((await b.first("SELECT * FROM topics WHERE topic_key='general'")).is_closed, 1);
  await post(b, 14, { general_forum_topic_unhidden: {} });
  assert.equal((await b.first("SELECT * FROM topics WHERE topic_key='general'")).is_closed, 0);
  assert.equal(await b.first('SELECT * FROM messages'), null);
});

test('accepted albums are ordered within one topic, snapshot the brief and sanitize reply and photo metadata', async t => {
  const b = await bridge(t);
  await post(b, 2, inThread(3, { forum_topic_created: { name: 'alpha' } }));
  await post(b, 3, inThread(3, { text: '/brief short' }));
  const common = { media_group_id: 'g', text: undefined, caption: 'caption',
    photo: [{ file_id: 'big', width: 32, height: 32 }, { file_id: 'thumb', width: 1, height: 1 }],
    reply_to_message: { message_id: 4, from: { is_bot: true }, text: '😀 hi',
      entities: [{ type: 'bold', offset: 3, length: 2 }], reply_to_message: { text: 'hidden' } } };
  await post(b, 5, inThread(3, { ...common, message_id: 50 }));
  await post(b, 6, inThread(3, { ...common, message_id: 49 }));
  await post(b, 7, inThread(4, common));
  await post(b, 8, inThread(3, { forum_topic_edited: { name: 'beta' } }));
  await resetCooldown(b);
  await post(b, 9, inThread(3, { text: '/brief -' }));
  await b.run("UPDATE messages SET received_at=1, delivery_state='delivering', delivery_claim_until=?,delivery_claim_holder='lost'",
    Date.now() + 10000);
  const result = await b.tool('telegram_read_message', { event_id: eventId(5, 50), include_album: true });
  assert.deepEqual(result.album.map(m => m.message_id), [49, 50]);
  assert.equal(result.topic_key, 'thread:3');
  assert.equal(result.topic_name_snapshot, 'alpha');
  assert.equal(result.topic_brief_snapshot, 'short');
  assert.equal(result.attachments[0].width, 32);
  assert.equal(JSON.stringify(result).includes('file_id'), false);
  assert.deepEqual(result.reply_to, { message_id: 4, from_is_bot: true, text: '😀 hi',
    entities: [{ type: 'bold', offset: 3, length: 2 }] });
  const row = await b.first("SELECT COUNT(*) AS n FROM messages WHERE read_at IS NOT NULL AND delivery_state='delivered'");
  assert.equal(row.n, 2);
  assert.equal((await b.first('SELECT * FROM messages WHERE message_id=7')).read_at, null);
  await b.tool('telegram_read_message', { event_id: eventId(5, 50), include_album: true });
  assert.equal(b.by('setMessageReaction').filter(c => c.body.reaction[0].emoji === '👀').length, 2);
});

test('a timeout retries the identical signed event ID and envelope', async t => {
  const b = await bridge(t);
  await b.subscribe();
  b.handlers.event = async () => {
    if (b.by('event').length === 1) await delay(8500);
    return new Response(null, { status: 204 });
  };
  await post(b, 3);
  const events = b.by('event');
  assert.equal(events.length, 2);
  assert.deepEqual(events[0].body, events[1].body);
  assert.equal(events[0].headers.get('webhook-id'), events[1].headers.get('webhook-id'));
  assert.equal((await b.first('SELECT delivery_state FROM messages')).delivery_state, 'delivered');
});

test('429 and 5xx produce durable 503; a blocked topic does not prevent another topic or permit overtaking', async t => {
  const b = await bridge(t);
  await b.subscribe();
  b.handlers.event = ({ body }) => {
    if (body.data.update_id === 3) return new Response(null, { status: 429, headers: { 'retry-after': '5' } });
    if (body.data.update_id === 6) return fail(503);
    return new Response(null, { status: 200 });
  };
  const first = await b.webhook(message(3, inThread(8)));
  assert.equal(first.status, 503);
  assert.equal(first.headers.get('retry-after'), '5');
  assert.equal((await b.webhook(message(3, inThread(8)))).status, 503);
  await post(b, 4, inThread(8));
  await post(b, 5, inThread(9));
  assert.deepEqual(b.by('event').map(e => e.body.data.update_id), [3, 5]);
  const error = await b.webhook(message(6));
  assert.equal(error.status, 503);
  assert.equal(error.headers.get('retry-after'), '1');
  assert.equal(b.by('event').length, 4);
  delete b.handlers.event;
  await b.run('UPDATE messages SET next_attempt_at=0');
  await post(b, 3, inThread(8));
  await post(b, 4, inThread(8));
  assert.deepEqual(b.by('event').slice(-2).map(x => x.body.data.update_id), [3, 4]);
});

test('callback race with read settles a lost ACK without redelivery', async t => {
  const b = await bridge(t);
  await b.subscribe();
  let read;
  b.handlers.event = async ({ body }) => {
    read = await b.tool('telegram_read_message', { event_id: body.eventId });
    return fail(500);
  };
  await post(b, 3);
  assert.equal(read.text, 'hello');
  assert.equal(b.by('event').length, 1);
  assert.equal((await b.first('SELECT delivery_state FROM messages')).delivery_state, 'delivered');
});

test('shared command cooldown advances the replay watermark and brief is topic-local, bounded in UTF-16', async t => {
  const b = await bridge(t);
  const cmd = (id, text, thread = 2) => post(b, id, inThread(thread, { text }));
  const last = () => b.by('sendMessage').at(-1).body;
  await cmd(3, '/start');
  assert.deepEqual(last().reply_markup.inline_keyboard[0].map(k => k.callback_data), ['m:q', 'm:h', 'm:t']);
  await cmd(4, '/brief throttled');
  assert.equal((await b.first('SELECT * FROM installation')).last_command_update_id, 4);
  await resetCooldown(b);
  await cmd(4, '/brief throttled');
  assert.equal(b.by('sendMessage').length, 1);
  const brief = '😀'.repeat(160);
  await cmd(5, '/brief ' + brief);
  await resetCooldown(b);
  await cmd(6, '/brief ' + brief + 'x');
  assert.match(last().text, /320/);
  await resetCooldown(b);
  await cmd(7, '/brief', 5);
  assert.match(last().text, /No brief set/);
  await resetCooldown(b);
  await cmd(8, '/brief');
  assert.equal(last().text, brief);
  await resetCooldown(b);
  await cmd(9, '/brief -');
  assert.equal((await b.first('SELECT brief FROM topics WHERE thread_id=2')).brief, null);
  await resetCooldown(b);
  await post(b, 10, { text: '/help' });
  assert.deepEqual(last().reply_markup.inline_keyboard[0].map(k => k.callback_data), ['m:q', 'm:h']);
  assert.doesNotMatch(last().text,/Send a message here/);
  await resetCooldown(b);
  await cmd(11, '/status');
  assert.match(last().text, /Queue.*Pending.*Next retry.*Topics/s);
  assert.equal(await b.first('SELECT * FROM messages'), null);
});

test('menu verifies author and age, reads D1 without waking dot; explicit drain retries up to three topic heads', async t => {
  const b = await bridge(t);
  await b.subscribe();
  for (let i = 2; i <= 5; i++) await b.seed('e' + i, i, { id: i, state: i === 2 ? 'failed' : 'pending' });
  const valid = callback('m:q').callback_query.message;
  for (const extra of [{ date: valid.date - 901 }, { from: { id: 456 } }, { chat: { id: 456 } }]) {
    assert.equal((await b.webhook(callback('m:q', { message: { ...valid, ...extra } }))).status, 200);
  }
  assert.equal(b.by('editMessageText').length, 0);
  for (const [action, pattern] of [['m:h', /Help/], ['m:q', /Pending 3.*Failed 1/], ['m:t', /Topic/]]) {
    await b.webhook(callback(action, { message: { ...valid, message_thread_id: 2 } }));
    assert.match(b.by('editMessageText').at(-1).body.text, pattern);
  }
  assert.equal(b.by('answerCallbackQuery').length, 3);
  assert.equal(b.by('event').length, 0);
  await post(b, 10, { text: '/drain' });
  assert.deepEqual(b.by('event').map(e => e.body.data.update_id).sort(), [2, 3, 4]);
  assert.match(b.by('sendMessage').at(-1).body.text, /3 of 3/);
  assert.equal((await b.first('SELECT delivery_state FROM messages WHERE update_id=5')).delivery_state, 'pending');
});

test('parallel topics proceed independently, and only authenticated work drains pending events', async t => {
  const b = await bridge(t);
  const sub = await b.subscribe();
  const entered = Promise.withResolvers();
  const blocked = Promise.withResolvers();
  b.handlers.event = async ({ body }) => {
    if (body.data.update_id === 11) {
      entered.resolve();
      await blocked.promise;
    }
    return new Response(null, { status: 204 });
  };
  const first = post(b, 11, inThread(3));
  await entered.promise;
  try {
    await post(b, 12, inThread(4));
    await post(b, 13, inThread(3));
    assert.equal((await b.first('SELECT delivery_state FROM messages WHERE update_id=12')).delivery_state, 'delivered');
    assert.equal((await b.first('SELECT delivery_state FROM messages WHERE update_id=13')).delivery_state, 'pending');
  } finally {
    blocked.resolve();
    await first;
  }
  assert.deepEqual(b.by('event').map(c => c.body.data.update_id), [11, 12, 13]);
  await b.seed('waiting', 6, { id: 15, state: 'pending' });
  await b.rpc('tools/list', {}, null);
  assert.equal(b.by('event').length, 3);
  const status = await b.tool('bridge_status');
  assert.equal(status.queue.pending, 1);
  assert.equal(status.queue.event_ids[0], 'waiting');
  assert.ok(status.queue.event_ids.includes(eventId(13)));
  for (let i = 0; i < 100 && b.by('event').length < 4; i++) await delay(20);
  assert.deepEqual(b.by('event').map(c => c.body.data.update_id), [11, 12, 13, 15]);
  assert.equal((await b.rpc('events/unsubscribe', { id: sub.id }, 'other')).status, 403);
  assert.equal((await b.rpc('events/unsubscribe', { id: sub.id })).status, 200);
  await post(b, 14);
  assert.equal(b.by('event').length, 4);
  assert.equal((await b.tool('telegram_read_message', { event_id: eventId(14) })).ok, true);
});

test('after inactivity a lower update_id admits fresh messages, commands, callbacks and topic changes', async t => {
  const b = await bridge(t);
  const date = Math.floor(Date.now() / 1000) - 8 * 86400;
  await b.run('UPDATE installation SET pairing_update_id=5000, paired_at=?', date * 1000);
  await post(b, 5001, { message_id: 1, forum_topic_closed: {}, message_thread_id: 8 });
  await post(b, 5002, { message_id: 2, forum_topic_created: { name: 'old' }, message_thread_id: 8 });
  await post(b, 5003, { message_id: 3, text: '/help' });
  await b.run('UPDATE installation SET last_command_at=?', date * 1000);
  await post(b, 5000);
  await post(b, 5006, { date: date - 61, general_forum_topic_hidden: {} });
  await post(b, 5004, { date: date - 61 });
  await post(b, 5005, { date: date - 61, text: '/brief stale' });
  assert.equal(await b.first('SELECT * FROM messages'), null);
  await post(b, 10, { message_id: 4, forum_topic_reopened: {}, message_thread_id: 8 });
  await post(b, 11, { message_id: 5, forum_topic_edited: { name: 'new' }, message_thread_id: 8 });
  await post(b, 12, { message_id: 6, general_forum_topic_edited: { name: 'main' } });
  await post(b, 13, { message_id: 7, text: '/brief fresh', message_thread_id: 8 });
  await post(b, 14, { message_id: 8, text: undefined, video_note: { file_id: 'f', length: 320 } });
  await b.webhook(callback('m:q'));
  assert.equal(b.by('editMessageText').length, 1);
  assert.equal(b.by('sendMessage').length, 2);
  assert.deepEqual(await b.first('SELECT name, is_closed, brief FROM topics WHERE thread_id=8'),
    { name: 'new', is_closed: 0, brief: 'fresh' });
  assert.equal((await b.first("SELECT name FROM topics WHERE topic_key='general' AND is_closed=0")).name, 'main');
  const note = await b.tool('telegram_read_message', { event_id: eventId(14, 8) });
  assert.equal(note.attachments[0].width, 320);
  assert.equal(note.attachments[0].height, 320);
});

test('resubscription heals failed heads and queue summary puts unresolved events first', async t => {
  const b = await bridge(t);
  await b.seed('failed', 2, { id: 2, state: 'failed' });
  for (let i = 3; i <= 13; i++) await b.seed('e' + i, null, { id: i });
  const snapshot = await b.tool('bridge_status');
  assert.deepEqual(snapshot.queue.event_ids.slice(0, 2), ['failed', 'e13']);
  await b.subscribe();
  for (let i = 0; i < 100; i++) {
    if ((await b.first('SELECT delivery_state FROM messages WHERE update_id=2')).delivery_state === 'delivered') break;
    await delay(20);
  }
  assert.equal((await b.first('SELECT delivery_state FROM messages WHERE update_id=2')).delivery_state, 'delivered');
  assert.deepEqual(b.by('event').map(e => e.body.eventId), ['failed']);
});

test('a burst drains four consecutive heads in order; a younger update never inherits a sleeping head retry', async t => {
  const b = await bridge(t);
  await b.subscribe();
  for (let id = 2; id <= 4; id++) await b.seed('e' + id, 9, { id, state: 'pending' });
  await b.run('UPDATE messages SET delivery_attempts=1, next_attempt_at=? WHERE update_id=2', Date.now() + 30000);
  await post(b, 5, inThread(9));
  assert.equal(b.by('event').length, 0);
  await b.run('UPDATE messages SET next_attempt_at=0');
  await post(b, 5, inThread(9));
  assert.deepEqual(b.by('event').map(e => e.body.data.update_id), [2, 3, 4, 5]);
  await b.run("UPDATE messages SET delivery_state='pending', delivery_attempts=7, next_attempt_at=? WHERE update_id=5",
    Date.now() + 30000);
  await post(b, 5, inThread(9));
});
