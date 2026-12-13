import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { database } from './helpers/database.mjs';
import { eventLifecycle, armReceiver, deliverTextUpdate, readBridgeMessage, bridgeReadiness, bridgeStatus } from '../worker/lib/callback.mjs';
const webhookSecret = 'fixture_only_abcdefghijklmnopqrstuvwxyz_1234567890';
const secret = 'whsec_' + Buffer.alloc(32, 17).toString('base64');
const replacement = 'whsec_' + Buffer.alloc(32, 29).toString('base64');
const base = { name: 'telegram.message', arguments: {}, delivery: { mode: 'webhook', url: 'https://callback.example.com/events/opaque', secret }, cursor: null };
const item = (id = 1, date = 1_790_800_001) => ({ updateId: id, messageId: id, messageDate: date, text: 'A verified private text' });
function fixture(t) {
  const f = database(); f.sql.prepare('INSERT INTO receiver_owner VALUES (1,?,?,1)').run('owner-a', 1_790_800_000);
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'Cloudflare');
  Object.defineProperty(globalThis, 'Cloudflare', { value: { compatibilityFlags: { global_fetch_strictly_public: true } }, configurable: true });
  t.after(() => { f.sql.close(); if (previous) Object.defineProperty(globalThis, 'Cloudflare', previous); else delete globalThis.Cloudflare; });
  let now = 1_790_800_000_000;
  return { ...f, ctx: { db: f.DB, userId: 'owner-a', webhookSecret, now: () => now }, tick: ms => { now += ms; } };
}
function receiver(calls, status = 204) {
  return async (url, options) => {
    calls.push({ url, options }); const body = JSON.parse(options.body), h = new Headers(options.headers);
    assert.equal(options.redirect, 'manual'); assert.equal(options.method, 'POST');
    const signed = h.get('webhook-id') + '.' + h.get('webhook-timestamp') + '.' + options.body;
    assert.ok([secret, replacement].some(s => h.get('webhook-signature').split(' ').includes('v1,' + createHmac('sha256', Buffer.from(s.slice(6), 'base64')).update(signed).digest('base64'))));
    return body.type === 'verification' ? Response.json({ challenge: body.challenge }) : new Response(null, { status });
  };
}
async function prepare(f, fetcher) {
  const sub = await eventLifecycle('events/subscribe', base, { ...f.ctx, fetcher }); assert.ok(sub.value?.id);
  const arm = await armReceiver({ activate_approved: true }, f.ctx); assert.equal(arm.ok, true);
  f.tick(1500); return sub.value.id;
}
test('verified subscription and immutable arming require pinned owner and configured shared secret', async t => {
  const f = fixture(t), calls = [], fetcher = receiver(calls);
  assert.equal((await armReceiver({ activate_approved: true }, f.ctx)).ok, false);
  assert.ok((await eventLifecycle('events/subscribe', base, { ...f.ctx, userId: 'other', fetcher })).error);
  const sub = await eventLifecycle('events/subscribe', base, { ...f.ctx, fetcher }); assert.ok(sub.value?.id);
  assert.equal((await armReceiver({ activate_approved: true }, { ...f.ctx, webhookSecret: '' })).ok, false);
  assert.equal((await armReceiver({ activate_approved: false }, f.ctx)).ok, false);
  const first = await armReceiver({ activate_approved: true }, f.ctx); f.tick(3000);
  const second = await armReceiver({ activate_approved: true }, f.ctx);
  assert.equal(first.accept_after, second.accept_after); assert.equal(first.accept_after, 1_790_800_000);
  assert.equal(calls.length, 1);
});
test('transport flag and invalid callbacks fail before network or signing-secret persistence', async t => {
  const f = fixture(t); let calls = 0; const fetcher = async () => { calls++; throw Error('unexpected'); };
  globalThis.Cloudflare.compatibilityFlags.global_fetch_strictly_public = false;
  assert.equal((await eventLifecycle('events/subscribe', base, { ...f.ctx, fetcher })).error?.data?.reason, 'callback_transport_unverified');
  globalThis.Cloudflare.compatibilityFlags.global_fetch_strictly_public = true;
  for (const url of ['http://example.com/', 'https://127.0.0.1/', 'https://[::1]/', 'https://user:pass@example.com/', 'https://example.com:8443/', 'https://example.com/#x']) assert.ok((await eventLifecycle('events/subscribe', { ...base, delivery: { ...base.delivery, url } }, { ...f.ctx, fetcher })).error);
  assert.equal(calls, 0); assert.equal(f.sql.prepare('SELECT count(*) n FROM receiver_subscription').get().n, 0);
});
test('thin event is durably deduplicated and receipts bind the exact original text', async t => {
  const f = fixture(t), calls = [], fetcher = receiver(calls); await prepare(f, fetcher);
  const first = await deliverTextUpdate(item(), { ...f.ctx, fetcher }); assert.equal(first.status, 200);
  assert.equal((await deliverTextUpdate(item(), { ...f.ctx, fetcher })).status, 200); assert.equal(calls.length, 2);
  const event = JSON.parse(calls[1].options.body); assert.equal(event.name, 'telegram.message');
  assert.deepEqual(event.data, { event_id: event.eventId, update_id: 1, message_id: 1, type: 'text' });
  assert.ok(!calls[1].options.body.includes(item().text));
  const read = await readBridgeMessage({ event_id: event.eventId }, f.ctx); assert.equal(read.ok, true); assert.equal(read.text, item().text);
  const [encoded, sig] = read.receipt.split('.');
  assert.equal(sig, createHmac('sha256', webhookSecret).update('telegram-bridge-receipt-v1.' + encoded).digest('base64url'));
  const receipt = JSON.parse(Buffer.from(encoded, 'base64url').toString());
  assert.deepEqual(Object.keys(receipt), ['v', 'bot_id', 'chat_id', 'sender_id', 'message_id', 'update_id', 'message_date', 'received_at', 'text_sha256']);
  assert.equal(receipt.text_sha256, createHash('sha256').update(item().text).digest('hex'));
  assert.equal(receipt.chat_id, 100000001); assert.equal(receipt.bot_id, 100000002);
  assert.equal((await readBridgeMessage({ event_id: event.eventId }, { ...f.ctx, userId: 'other' })).ok, false);
  assert.equal((await deliverTextUpdate({ ...item(), text: 'changed' }, { ...f.ctx, fetcher })).status, 409);
  assert.equal(calls.length, 2);
});
test('pre-upgrade pending rows accept unchanged text retries when context capture is new', async t => {
  const f = fixture(t), calls = [], failing = receiver(calls, 503); await prepare(f, failing);
  await deliverTextUpdate(item(), { ...f.ctx, fetcher: failing });
  f.sql.prepare("UPDATE telegram_updates SET context_json='{}' WHERE update_id=1").run();
  const oldEnvelope = f.sql.prepare('SELECT envelope FROM telegram_updates WHERE update_id=1').get().envelope;
  f.tick(300_001);
  const retry = await deliverTextUpdate({ ...item(), context: { entities: [{ type: 'bold', offset: 0, length: 1 }] } }, { ...f.ctx, fetcher: receiver(calls) });
  assert.equal(retry.status, 200);
  const saved = f.sql.prepare('SELECT context_json,envelope,state FROM telegram_updates WHERE update_id=1').get();
  assert.equal(saved.envelope, oldEnvelope); assert.equal(saved.context_json, '{}'); assert.equal(saved.state, 'accepted');
  assert.equal((await deliverTextUpdate({ ...item(), text: 'Changed original text' }, { ...f.ctx, fetcher: receiver(calls) })).status, 409);
});
test('transient failures respect 24 durable attempts and immutable envelope with five-minute maximum backoff', async t => {
  const f = fixture(t), calls = [], fetcher = receiver(calls, 503); await prepare(f, fetcher);
  for (let attempt = 0; attempt < 24; attempt++) {
    assert.equal((await deliverTextUpdate(item(), { ...f.ctx, fetcher })).status, 503);
    const row = f.sql.prepare('SELECT attempts,next_attempt_at,state FROM telegram_updates').get(); assert.equal(row.attempts, attempt + 1);
    if (attempt < 23) { assert.ok(row.next_attempt_at - f.ctx.now() <= 300_000); const count = calls.length; await deliverTextUpdate(item(), { ...f.ctx, fetcher }); assert.equal(calls.length, count); }
    f.tick(300_001);
  }
  await deliverTextUpdate(item(), { ...f.ctx, fetcher }); assert.equal(calls.length, 25);
  assert.equal(f.sql.prepare('SELECT state FROM telegram_updates').get().state, 'failed');
  assert.equal(new Set(calls.slice(1).map(c => c.options.body)).size, 1);
  const status = await bridgeStatus(f.ctx); assert.equal(status.max_delivery_attempts, 24); assert.ok(status.queue.failed >= 1);
  assert.ok(!JSON.stringify(status).includes(webhookSecret)); assert.ok(!JSON.stringify(status).includes(base.delivery.url)); assert.ok(!JSON.stringify(status).includes(item().text));
});
test('permanent HTTP failures and response-disposal errors never retry', async t => {
  const f = fixture(t); let deliveries = 0;
  const fetcher = async (_url, options) => { const b = JSON.parse(options.body); if (b.type === 'verification') return Response.json({ challenge: b.challenge }); deliveries++; return new Response(new ReadableStream({ cancel() { throw Error('disposal'); } }), { status: 413 }); };
  await prepare(f, fetcher); await deliverTextUpdate(item(), { ...f.ctx, fetcher }); f.tick(999_999); await deliverTextUpdate(item(), { ...f.ctx, fetcher });
  assert.equal(deliveries, 1); assert.equal(f.sql.prepare('SELECT http_status FROM telegram_updates').get().http_status, 413);
});
test('readiness proves the same shared secret only for armed, verified, unexpired public ingress', async t => {
  const f = fixture(t), calls = [], fetcher = receiver(calls), nonce = 'a'.repeat(32);
  assert.equal((await bridgeReadiness({ nonce }, { ...f.ctx, publicMode: true })).status, 503);
  await prepare(f, fetcher);
  assert.equal((await bridgeReadiness({ nonce }, { ...f.ctx, publicMode: false })).status, 503);
  const ready = await bridgeReadiness({ nonce }, { ...f.ctx, publicMode: true }); assert.equal(ready.status, 200);
  assert.deepEqual(ready.value, { ready: true, nonce, signature: createHmac('sha256', webhookSecret).update('telegram-bridge-ready-v1.' + nonce).digest('base64url') });
  f.tick(86_400_001); assert.equal((await bridgeReadiness({ nonce }, { ...f.ctx, publicMode: true })).status, 503);
});
test('shared secret whitespace normalization matches the private reply host for receipts and readiness', async t => {
  const f = fixture(t), calls = [], fetcher = receiver(calls);
  f.ctx.webhookSecret = '  ' + webhookSecret + '\n'; await prepare(f, fetcher);
  const sent = await deliverTextUpdate(item(), { ...f.ctx, fetcher }); assert.equal(sent.status, 200);
  const read = await readBridgeMessage({ event_id: sent.event_id }, f.ctx); assert.equal(read.ok, true);
  const [encoded, signature] = read.receipt.split('.'); assert.equal(signature, createHmac('sha256', webhookSecret).update('telegram-bridge-receipt-v1.' + encoded).digest('base64url'));
  const nonce = 'n'.repeat(32), ready = await bridgeReadiness({ nonce }, { ...f.ctx, publicMode: true });
  assert.equal(ready.value.signature, createHmac('sha256', webhookSecret).update('telegram-bridge-ready-v1.' + nonce).digest('base64url'));
});
test('new events require arming cutoff and duplicate retry never changes subscription identity', async t => {
  const f = fixture(t), calls = [], fetcher = receiver(calls, 503); await prepare(f, fetcher);
  assert.equal((await deliverTextUpdate(item(9, 1_790_799_999), { ...f.ctx, fetcher })).status, 200); assert.equal(f.sql.prepare('SELECT count(*) n FROM telegram_updates').get().n, 0);
  await deliverTextUpdate(item(), { ...f.ctx, fetcher });
  await eventLifecycle('events/unsubscribe', base, { ...f.ctx, fetcher });
  const changed = { ...base, delivery: { ...base.delivery, url: 'https://other.example.com/callback' } };
  assert.ok((await eventLifecycle('events/subscribe', changed, { ...f.ctx, fetcher })).value.id);
  f.tick(300_001); assert.equal((await deliverTextUpdate(item(), { ...f.ctx, fetcher })).status, 503);
  assert.equal(calls.filter(c => JSON.parse(c.options.body).name).length, 1);
});
test('failed challenge, redirect, and oversized challenge responses never activate or reveal response data', async t => {
  const f = fixture(t);
  for (const response of [Response.json({ challenge: 'wrong', private: 'do-not-reveal' }), new Response('do-not-reveal', { status: 302 }), new Response('x'.repeat(5000))]) {
    const result = await eventLifecycle('events/subscribe', base, { ...f.ctx, fetcher: async () => response });
    assert.equal(result.error?.code, -32015); assert.ok(!JSON.stringify(result).includes('do-not-reveal'));
    const row = f.sql.prepare('SELECT state,secret FROM receiver_subscription').get(); assert.notEqual(row.state, 'active'); assert.equal(row.secret, null);
  }
});
test('refresh is idempotent, rotation uses overlapping signatures, unsubscribe clears every signing key', async t => {
  const f = fixture(t), calls = [], fetcher = receiver(calls); const first = await eventLifecycle('events/subscribe', base, { ...f.ctx, fetcher });
  const again = await eventLifecycle('events/subscribe', base, { ...f.ctx, fetcher }); assert.equal(again.value.id, first.value.id); assert.equal(calls.length, 1);
  await armReceiver({ activate_approved: true }, f.ctx); f.tick(1500);
  const rotated = await eventLifecycle('events/subscribe', { ...base, delivery: { ...base.delivery, secret: replacement } }, { ...f.ctx, fetcher }); assert.equal(rotated.value.id, first.value.id);
  await deliverTextUpdate(item(), { ...f.ctx, fetcher }); assert.equal(new Headers(calls[2].options.headers).get('webhook-signature').split(' ').length, 2);
  assert.deepEqual((await eventLifecycle('events/unsubscribe', base, f.ctx)).value, {});
  const row = f.sql.prepare('SELECT state,secret,previous_secret,url FROM receiver_subscription').get();
  assert.equal(row.state, 'closed'); assert.equal(row.secret, null); assert.equal(row.previous_secret, null); assert.equal(row.url, null);
  const count = calls.length; assert.equal((await deliverTextUpdate(item(2), { ...f.ctx, fetcher })).status, 503); assert.equal(calls.length, count);
});
test('acknowledgement storage interruption blocks ambiguous replay without allocating another', async t => {
  const f = fixture(t), calls = [], fetcher = receiver(calls); await prepare(f, fetcher);
  let fail = true;
  const db = { prepare(query) { const statement = f.DB.prepare(query); if (query.startsWith('UPDATE telegram_updates SET state=?,result_code')) { const bind = statement.bind; statement.bind = (...args) => { const bound = bind(...args); return { ...bound, async run() { if (fail) { fail = false; throw Error('test storage interruption'); } return bound.run(); } }; }; } return statement; } };
  assert.equal((await deliverTextUpdate(item(), { ...f.ctx, db, fetcher })).status, 503);
  assert.equal((await deliverTextUpdate(item(), { ...f.ctx, fetcher })).status, 503);
  assert.equal(calls.length, 2);
  assert.equal(f.sql.prepare('SELECT attempts FROM telegram_updates').get().attempts, 1);
});
test('an expired lease holder cannot send after unsubscribe takes its lease', { timeout: 5000 }, async t => {
  const f = fixture(t), calls = [], fetcher = receiver(calls); await prepare(f, fetcher);
  let started, release, blocked = false;
  const waiting = new Promise(resolve => { started = resolve; }); const resume = new Promise(resolve => { release = resolve; });
  const db = { prepare(query) { const statement = f.DB.prepare(query); if (query.startsWith("UPDATE telegram_updates SET state='sending'")) { const bind = statement.bind; statement.bind = (...args) => { const bound = bind(...args); return { ...bound, async run() { if (!blocked) { blocked = true; started(); await resume; } return bound.run(); } }; }; } return statement; } };
  const pending = deliverTextUpdate(item(), { ...f.ctx, db, fetcher }); await waiting; f.tick(61_001);
  assert.deepEqual((await eventLifecycle('events/unsubscribe', base, f.ctx)).value, {}); release();
  assert.equal((await pending).status, 503); assert.equal(calls.length, 1);
  assert.equal(f.sql.prepare('SELECT secret FROM receiver_subscription').get().secret, null);
});
test('concurrent duplicate requests perform only one callback', { timeout: 5000 }, async t => {
  const f = fixture(t), calls = []; let start, release;
  const started = new Promise(resolve => { start = resolve; }), wait = new Promise(resolve => { release = resolve; });
  const normal = receiver(calls);
  const fetcher = async (url, opts) => { if (JSON.parse(opts.body).name) { start(); await wait; } return normal(url, opts); };
  await prepare(f, fetcher); const one = deliverTextUpdate(item(), { ...f.ctx, fetcher }); await started;
  assert.equal((await deliverTextUpdate(item(), { ...f.ctx, fetcher })).status, 503); release();
  assert.equal((await one).status, 200); assert.equal(calls.length, 2);
});
test('interrupted final attempt cannot exceed the durable attempt budget', async t => {
  const f = fixture(t), calls = [], fetcher = receiver(calls, 503); await prepare(f, fetcher);
  await deliverTextUpdate(item(), { ...f.ctx, fetcher });
  f.sql.prepare("UPDATE telegram_updates SET attempts=24,state='sending'").run(); f.tick(300_001);
  const count = calls.length; assert.equal((await deliverTextUpdate(item(), { ...f.ctx, fetcher })).status, 503);
  assert.equal(calls.length, count); assert.equal(f.sql.prepare('SELECT state,result_code FROM telegram_updates').get().state, 'sending');
});
test('owner, arm timestamp and accepted event remain durable across database reopen', async t => {
  fixture(t); const dir = mkdtempSync(join(tmpdir(), 'receiver-reopen-')), path = join(dir, 'state.sqlite');
  let d = database(path); const calls = [], fetcher = receiver(calls); let now = 1_790_800_000_000;
  const ctx = () => ({ db: d.DB, userId: 'owner-a', webhookSecret, now: () => now, fetcher });
  try {
    d.sql.prepare('INSERT INTO receiver_owner VALUES (1,?,?,1)').run('owner-a', 1_790_800_000);
    await eventLifecycle('events/subscribe', base, ctx()); const armed = await armReceiver({ activate_approved: true }, ctx()); now += 1500;
    const delivered = await deliverTextUpdate(item(), ctx()); assert.equal(delivered.status, 200); d.sql.close(); d = database(path, false);
    assert.equal((await deliverTextUpdate(item(), ctx())).event_id, delivered.event_id); assert.equal(calls.length, 2);
    assert.equal((await armReceiver({ activate_approved: true }, ctx())).accept_after, armed.accept_after);
  } finally { d.sql.close(); rmSync(dir, { recursive: true }); }
});

test('delivery timing separates original Telegram time, callback response and authenticated read', async t => {
  const f = fixture(t), calls = [], baseFetcher = receiver(calls);
  const fetcher = async (...args) => { const response = await baseFetcher(...args); if (JSON.parse(args[1].body).type !== 'verification') f.tick(725); return response; };
  await prepare(f, fetcher);
  const delivered = await deliverTextUpdate(item(), { ...f.ctx, fetcher });
  assert.equal(delivered.status, 200);
  const event = JSON.parse(calls[1].options.body);
  assert.equal(event.timestamp, '2026-09-30T20:26:41.000Z');
  f.tick(20000);
  const read = await readBridgeMessage({ event_id: delivered.event_id }, f.ctx);
  assert.deepEqual(read.timing, { scope: 'receiver_delivery_and_read_handler', callback_attempt_started_at_ms: 1790800001500, callback_response_at_ms: 1790800002225, first_callback_accepted_at_ms: 1790800002225, read_started_at_ms: 1790800022225, read_finished_at_ms: 1790800022225 });
  const before = (await bridgeStatus(f.ctx)).recent[0];
  await deliverTextUpdate(item(), { ...f.ctx, fetcher });
  const after = (await bridgeStatus(f.ctx)).recent[0];
  assert.equal(after.first_callback_accepted_at_ms, 1790800002225);
  assert.deepEqual(after, before);
  assert.equal(calls.length, 2);
  assert.equal((await readBridgeMessage({ event_id: delivered.event_id }, { ...f.ctx, userId: 'other' })).timing, undefined);
});

test('failed callback timing never fabricates acceptance and retry records first success', async t => {
  const f = fixture(t), calls = []; await prepare(f, receiver(calls));
  const failure = async (...args) => { f.tick(250); return receiver(calls, 503)(...args); };
  assert.equal((await deliverTextUpdate(item(), { ...f.ctx, fetcher: failure })).status, 503);
  let recent = (await bridgeStatus(f.ctx)).recent[0];
  assert.equal(recent.callback_attempt_started_at_ms, 1790800001500);
  assert.equal(recent.callback_response_at_ms, 1790800001750);
  assert.equal(recent.first_callback_accepted_at_ms, null);
  f.tick(1000);
  assert.equal((await deliverTextUpdate(item(), { ...f.ctx, fetcher: async (...args) => { f.tick(100); return receiver(calls)(...args); } })).status, 200);
  recent = (await bridgeStatus(f.ctx)).recent[0];
  assert.equal(recent.callback_attempt_started_at_ms, 1790800002750);
  assert.equal(recent.callback_response_at_ms, 1790800002850);
  assert.equal(recent.first_callback_accepted_at_ms, 1790800002850);
});

test('network uncertainty has attempt time but no fabricated response or acceptance timestamp', async t => {
  const f = fixture(t); await prepare(f, receiver([]));
  await deliverTextUpdate(item(), { ...f.ctx, fetcher: async () => { f.tick(8000); throw Error('network'); } });
  const recent = (await bridgeStatus(f.ctx)).recent[0];
  assert.equal(recent.callback_attempt_started_at_ms, 1790800001500);
  assert.equal(recent.callback_response_at_ms, null);
  assert.equal(recent.first_callback_accepted_at_ms, null);
});


test('accepted rows without historical timing retain unknown timestamps', t => {
  const f = database(); t.after(() => f.sql.close());
  f.sql.prepare("INSERT INTO telegram_updates (update_id,bot_id,chat_id,sender_id,message_id,message_date,received_at,kind,text,state,attempts) VALUES (1,100000002,100000001,100000001,1,1790800001,1790800001,'text','historic','accepted',1)").run();
  const row = f.sql.prepare('SELECT * FROM telegram_updates').get();
  assert.equal(row.state, 'accepted'); assert.equal(row.text, 'historic'); assert.equal(row.attempts, 1);
  assert.equal(row.callback_attempt_started_at_ms, null); assert.equal(row.callback_response_at_ms, null); assert.equal(row.first_callback_accepted_at_ms, null);
});

test('callback latency uses the latest 50 events, excludes missing and invalid samples, and leaks no rows', async t => {
  const f = fixture(t), calls = [], send = receiver(calls);
  await prepare(f, send);
  const snapshot = async () => (await bridgeStatus(f.ctx)).callback_http;
  assert.deepEqual(await snapshot(), {window:50, events:0, samples:0, p50_ms:null, p95_ms:null, max_ms:null});
  for (let i = 1; i <= 51; i++) {
    const result = await deliverTextUpdate(item(i), {...f.ctx, fetcher: async (...args) => {
      f.tick(i === 1 ? 2000 : i);
      return send(...args);
    }});
    assert.equal(result.status, 200);
  }
  assert.deepEqual(await snapshot(), {window:50, events:50, samples:50, p50_ms:26, p95_ms:49, max_ms:51});
  f.sql.exec('UPDATE telegram_updates SET callback_response_at_ms=NULL WHERE update_id=51');
  f.sql.exec('UPDATE telegram_updates SET callback_response_at_ms=1 WHERE update_id=50');
  assert.deepEqual(await snapshot(), {window:50, events:50, samples:48, p50_ms:25, p95_ms:47, max_ms:49});
  assert.equal((await bridgeStatus(f.ctx)).recent.length, 5);
  await assert.rejects(bridgeStatus({...f.ctx,userId:'foreign'}));
});
