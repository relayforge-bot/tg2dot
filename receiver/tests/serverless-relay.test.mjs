import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { Miniflare } from 'miniflare';
import * as receiver from '../worker/index.js';
import { eventLifecycle, armReceiver } from '../worker/lib/callback.mjs';
import { handleServerlessRelay } from '../worker/lib/serverless-relay.mjs';
import { database } from './helpers/database.mjs';

const secret = 'fixture_only_relay_webhook_secret_abcdefghijklmnopqrstuvwxyz';
const relayKey = createHmac('sha256', secret).update('dot-serverless-relay-key-v1').digest();
const timestamp = 1_790_800_001;
const update = (id = 101) => ({ update_id: id, message: { message_id: id, date: timestamp,
  from: { id: 100000001, is_bot: false }, chat: { id: 100000001, type: 'private' }, text: 'Relay fixture text' } });
const envelope = (value = update(), issuedAt = timestamp) => ({ v: 1, update: value, issued_at: issuedAt });
const signature = (body, key = relayKey) => createHmac('sha256', key).update('dot-serverless-relay-v1.').update(body).digest('hex');
const request = (body = JSON.stringify(envelope()), supplied = signature(body), extra = {}) => new Request('https://receiver.test/bridge/serverless/events', {
  method: 'POST', headers: { 'content-type': 'application/json', 'X-Dot-Relay-Signature': supplied, ...extra }, body,
});
const accept = (...args) => {
  assert.equal(typeof receiver.acceptServerlessUpdate, 'function', 'The authenticated relay intake must exist');
  return receiver.acceptServerlessUpdate(...args);
};
const readyRequest = (args = { nonce: 'fresh_fixture_nonce_0123456789_abcdef' }, token = secret) => new Request('https://receiver.test/bridge/serverless/ready', {
  method: 'POST', headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': token }, body: JSON.stringify(args),
});
const ready = (...args) => {
  assert.equal(typeof receiver.handleServerlessReady, 'function', 'The authenticated serverless readiness endpoint must exist');
  return receiver.handleServerlessReady(...args);
};
async function assertNotReady(response, status) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('X-Dot-Serverless-Readiness'), null);
  assert.deepEqual(await response.json(), { v: 1, ready: false });
}
async function fixture(t, status = 204) {
  const f = database(), calls = [];
  f.sql.prepare('INSERT INTO receiver_owner VALUES (1,?,?,1)').run('relay-owner', timestamp - 1);
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'Cloudflare');
  Object.defineProperty(globalThis, 'Cloudflare', { value: { compatibilityFlags: { global_fetch_strictly_public: true } }, configurable: true });
  t.after(() => { f.sql.close(); if (previous) Object.defineProperty(globalThis, 'Cloudflare', previous); else delete globalThis.Cloudflare; });
  let now = timestamp * 1000;
  const fetcher = async (url, options) => {
    assert.equal(url, 'https://callback.example.com/relay-fixture');
    assert.equal(options.redirect, 'manual');
    const body = JSON.parse(options.body);
    if (body.type === 'verification') return Response.json({ challenge: body.challenge });
    calls.push({ body, raw: options.body });
    return new Response(null, { status });
  };
  const events = { now: () => now, fetcher };
  const context = { ...events, db: f.DB, userId: 'relay-owner', webhookSecret: secret };
  const subscription = await eventLifecycle('events/subscribe', { name: 'telegram.message', arguments: {}, delivery: {
    mode: 'webhook', url: 'https://callback.example.com/relay-fixture', secret: 'whsec_' + Buffer.alloc(32, 7).toString('base64'),
  } }, context);
  assert.ok(subscription.value?.id);
  assert.equal((await armReceiver({ activate_approved: true }, context)).ok, true);
  return { ...f, calls, events, env: { DB: f.DB, TELEGRAM_WEBHOOK_SECRET: secret }, tick: ms => { now += ms; } };
}
async function assertNoAck(response, status) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('X-Dot-Relay-Ack'), null);
  assert.notEqual((await response.json()).accepted, true);
}
async function assertAck(response, value = update()) {
  assert.equal(response.status, 200);
  const raw = await response.text();
  assert.equal(response.headers.get('X-Dot-Relay-Ack'), createHmac('sha256', relayKey).update('dot-serverless-ack-v1.' + raw).digest('hex'));
  assert.deepEqual(JSON.parse(raw), { ok: true, update_id: value.update_id,
    payload_sha256: createHash('sha256').update(JSON.stringify(value)).digest('hex'), accepted: true });
  assert.ok(!raw.includes(value.message.text));
  return raw;
}
async function assertRejection(response, value, reason) {
  assert.equal(response.status, 200);
  const raw = await response.text(), result = JSON.parse(raw);
  assert.equal(response.headers.get('X-Dot-Relay-Ack'), createHmac('sha256', relayKey).update('dot-serverless-ack-v1.' + raw).digest('hex'));
  assert.deepEqual(result, { ok: true, update_id: value.update_id,
    payload_sha256: createHash('sha256').update(JSON.stringify(value)).digest('hex'), accepted: false, rejected: true, reason });
  assert.equal(result.accepted === true, false);
  for (const forbidden of [secret, relayKey.toString('hex'), relayKey.toString('base64'), 'relay-owner', 'callback.example.com']) assert.ok(!raw.includes(forbidden));
  if (value.message?.text) assert.ok(!raw.includes(value.message.text));
  assert.equal(response.headers.get('Retry-After'), null);
  return raw;
}

test('approved relay routing still authenticates every incoming request before storage access', async () => {
  const response = await receiver.default.fetch(request(undefined, '0'.repeat(64)), {
    TELEGRAM_WEBHOOK_SECRET: secret,
    DB: { prepare() { assert.fail('Unauthenticated relay must never access storage'); } },
  });
  await assertNoAck(response, 403);
});

test('serverless readiness authenticates the existing secret and public mode before storage access', async () => {
  const env = { TELEGRAM_WEBHOOK_SECRET: secret, DB: { prepare() { assert.fail('Unauthorized readiness must not access storage'); } } };
  await assertNotReady(await ready(readyRequest(undefined, 'wrong'), env, { publicMode: true }), 403);
  await assertNotReady(await ready(readyRequest(undefined, ''), env, { publicMode: true }), 403);
  await assertNotReady(await ready(readyRequest(), env), 503);
  await assertNotReady(await ready(readyRequest(), { DB: env.DB }, { publicMode: true }), 503);
  await assertNotReady(await ready(new Request('https://receiver.test/bridge/serverless/ready'), env, { publicMode: true }), 405);
  await assertNotReady(await receiver.default.fetch(readyRequest(undefined, 'wrong'), env), 403);
});

test('serverless readiness signs fixed binding, immutable cutoff and approved relay with the complete fresh nonce', async t => {
  const f = await fixture(t), nonce = 'fresh_fixture_nonce_0123456789_abcdef';
  const response = await ready(readyRequest({ nonce }), { ...f.env, TELEGRAM_WEBHOOK_SECRET: ' ' + secret + '\n' }, { ...f.events, publicMode: true });
  assert.equal(response.status, 200);
  const raw = await response.text(), signed = response.headers.get('X-Dot-Serverless-Readiness');
  assert.equal(raw, '{"v":1,"ready":true,"bot_id":100000002,"chat_id":100000001,"sender_id":100000001,"accept_after":1790800001,"relay_enabled":true,"subscription_active":true,"nonce":"fresh_fixture_nonce_0123456789_abcdef"}');
  assert.equal(signed, createHmac('sha256', secret).update('dot-serverless-readiness-v1.' + raw).digest('hex'));
  assert.notEqual(signed, createHmac('sha256', relayKey).update('dot-serverless-readiness-v1.' + raw).digest('hex'));
  assert.deepEqual(JSON.parse(raw), { v: 1, ready: true, bot_id: 100000002, chat_id: 100000001, sender_id: 100000001,
    accept_after: timestamp, relay_enabled: true, subscription_active: true, nonce });
  assert.ok(Buffer.byteLength(raw) < 1024);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.ok(!raw.includes(secret)); assert.ok(!raw.includes('relay-owner')); assert.ok(!raw.includes('callback.example.com'));
  f.tick(3000);
  const anotherNonce = 'another_fixture_nonce_0123456789_abcdef';
  const second = await ready(readyRequest({ nonce: anotherNonce }), f.env, { ...f.events, publicMode: true });
  assert.notEqual(second.headers.get('X-Dot-Serverless-Readiness'), signed);
  assert.equal((await second.json()).accept_after, timestamp);
  assert.equal(f.calls.length, 0);
  assert.equal(f.sql.prepare('SELECT COUNT(*) AS n FROM telegram_updates').get().n, 0);
  await assertNoAck(await receiver.default.fetch(request(undefined, '0'.repeat(64)), f.env), 403);
});

test('serverless readiness requires sealed matching owner, armed cutoff and a live verified subscription', async t => {
  const f = await fixture(t), check = () => ready(readyRequest(), f.env, { ...f.events, publicMode: true });
  const mutations = [
    ["UPDATE receiver_owner SET bootstrap_sealed=0", "UPDATE receiver_owner SET bootstrap_sealed=1"],
    ["UPDATE receiver_owner SET user_id='other-owner'", "UPDATE receiver_owner SET user_id='relay-owner'"],
    ["UPDATE receiver_control SET user_id='other-owner'", "UPDATE receiver_control SET user_id='relay-owner'"],
    ["UPDATE receiver_control SET accept_after=0", `UPDATE receiver_control SET accept_after=${timestamp}`],
    ["UPDATE receiver_subscription SET state='pending'", "UPDATE receiver_subscription SET state='active'"],
    ["UPDATE receiver_subscription SET state='closed'", "UPDATE receiver_subscription SET state='active'"],
    ["UPDATE receiver_subscription SET user_id='other-owner'", "UPDATE receiver_subscription SET user_id='relay-owner'"],
    ["UPDATE receiver_subscription SET expires_at=1", `UPDATE receiver_subscription SET expires_at=${timestamp * 1000 + 60_000}`],
  ];
  for (const [mutate, restore] of mutations) {
    f.sql.exec(mutate); await assertNotReady(await check(), 503); f.sql.exec(restore);
  }
  globalThis.Cloudflare.compatibilityFlags.global_fetch_strictly_public = false;
  await assertNotReady(await check(), 503);
  globalThis.Cloudflare.compatibilityFlags.global_fetch_strictly_public = true;
  f.sql.exec('DELETE FROM receiver_control'); await assertNotReady(await check(), 503);
  f.sql.exec('DELETE FROM receiver_owner'); await assertNotReady(await check(), 503);
});

test('serverless readiness bounds and strictly validates nonce-only requests without caller-selected binding or cutoff', async t => {
  const f = await fixture(t), options = { ...f.events, publicMode: true };
  for (const args of [{ nonce: 'short' }, { nonce: 'x'.repeat(129) }, { nonce: '!'.repeat(32) }, {}, [],
    { nonce: 'x'.repeat(32), accept_after: 1 }, { nonce: 'x'.repeat(32), bot_id: 1 }, { nonce: 'x'.repeat(32), relay_enabled: true }]) {
    await assertNotReady(await ready(readyRequest(args), f.env, options), 400);
  }
  await assertNotReady(await ready(readyRequest({ nonce: 'x'.repeat(2000) }), f.env, options), 413);
  assert.equal(f.sql.prepare('SELECT accept_after FROM receiver_control').get().accept_after, timestamp);
  assert.equal(f.calls.length, 0);
});

test('relay rejects malformed and wrong-key signatures before accessing owner storage', async () => {
  const env = { TELEGRAM_WEBHOOK_SECRET: secret, DB: { prepare() { assert.fail('Unauthenticated request must not access storage'); } } };
  const raw = JSON.stringify(envelope());
  for (const supplied of ['', '0'.repeat(64), 'f'.repeat(63), 'g'.repeat(64), signature(raw, secret)]) {
    await assertNoAck(await accept(request(raw, supplied), env, { now: () => timestamp * 1000 }), 403);
  }
  await assertNoAck(await accept(request(raw + ' ', signature(raw)), env, { now: () => timestamp * 1000 }), 403);
});

test('relay enforces an exact envelope and a five-minute issuance window before storage', async () => {
  const env = { TELEGRAM_WEBHOOK_SECRET: secret, DB: { prepare() { assert.fail('Rejected envelope must not access storage'); } } };
  for (const body of [
    envelope(update(), timestamp - 301), envelope(update(), timestamp + 301), envelope(update(), timestamp + 0.5),
    { ...envelope(), callback_url: 'https://unrequested.example/' }, { ...envelope(), owner: 100000001 },
    { ...envelope(), key: 'unrequested' }, { ...envelope(), v: 2 }, { ...envelope(), update: null },
    { ...envelope(), update: [] }, { ...envelope(), update: {} }, envelope({ update_id: -1 }), envelope({ update_id: 1.5 }), { v: 1, update: update() }, [],
  ]) {
    const raw=JSON.stringify(body),signed=body?.v===2?createHmac('sha256',relayKey).update('dot-serverless-relay-v2.'+raw).digest('hex'):signature(raw);
    await assertNoAck(await accept(request(raw,signed), env, { now: () => timestamp * 1000 }), 400);
  }
});

test('relay rejects oversized, malformed, non-JSON and invalid UTF-8 bodies without storage', async () => {
  const env = { TELEGRAM_WEBHOOK_SECRET: secret, DB: { prepare() { assert.fail('Invalid body must not access storage'); } } };
  const events = { now: () => timestamp * 1000 };
  await assertNoAck(await accept(request(JSON.stringify({ ...envelope(), padding: 'x'.repeat(65_536) })), env, events), 413);
  await assertNoAck(await accept(request('{'), env, events), 400);
  await assertNoAck(await accept(request(Buffer.from([0xff, 0xfe])), env, events), 400);
  await assertNoAck(await accept(request(JSON.stringify(envelope()), undefined, { 'content-type': 'text/plain' }), env, events), 415);
  await assertNoAck(await accept(new Request('https://receiver.test/bridge/serverless/events'), env, events), 405);
  await assertNoAck(await accept(request(), { DB: env.DB }, events), 503);
});

test('relay signs explicit terminal rejections for foreign, unsupported and out-of-cutoff messages without creating events', async t => {
  const f = await fixture(t);
  const foreign = update(); foreign.message.from.id = 999;
  const group = update(); group.message.chat.type = 'group';
  const bot = update(); bot.message.from.is_bot = true;
  const old = update(); old.message.date = timestamp - 1;
  const future = update(); future.message.date = timestamp + 61;
  const unsupported = update(); unsupported.message.video = { file_id: 'fixture' };
  const longText = update(); longText.message.text = 'x'.repeat(16385);
  const longCaption = update(); delete longCaption.message.text;
  longCaption.message.caption = 'x'.repeat(1025); longCaption.message.document = { file_id: 'fixture_file' };
  for (const [value, reason] of [[foreign, 'unsupported_update'], [group, 'unsupported_update'], [bot, 'unsupported_update'],
    [old, 'before_accept_after'], [future, 'future_message'], [unsupported, 'unsupported_update'],
    [{ update_id: 101, channel_post: update().message }, 'unsupported_update'], [longText, 'payload_too_large'], [longCaption, 'payload_too_large']]) {
    await assertRejection(await accept(request(JSON.stringify(envelope(value))), f.env, f.events), value, reason);
  }
  const first = await assertRejection(await accept(request(JSON.stringify(envelope(old))), f.env, f.events), old, 'before_accept_after');
  assert.equal(await assertRejection(await accept(request(JSON.stringify(envelope(old, timestamp + 1))), f.env, f.events), old, 'before_accept_after'), first);
  assert.equal(f.sql.prepare('SELECT COUNT(*) AS n FROM telegram_updates').get().n, 0);
  assert.equal(f.calls.length, 0);
});

test('relay signs success only after durable acceptance and retry after a lost ACK preserves one event', async t => {
  const f = await fixture(t);
  const first = await accept(request(), f.env, f.events);
  const stored = f.sql.prepare('SELECT state,event_id,attempts FROM telegram_updates WHERE update_id=101').get();
  assert.equal(stored.state, 'accepted'); assert.equal(stored.attempts, 1);
  const raw = await assertAck(first);
  f.tick(2000);
  const duplicate = await accept(request(JSON.stringify(envelope(update(), timestamp + 2))), f.env, f.events);
  assert.equal(await assertAck(duplicate), raw);
  assert.equal(f.calls.length, 1);
  assert.equal(f.sql.prepare('SELECT COUNT(*) AS n FROM telegram_updates').get().n, 1);
  assert.equal(f.sql.prepare('SELECT event_id FROM telegram_updates').get().event_id, stored.event_id);
  assert.ok(!f.calls[0].raw.includes(update().message.text));
  const conflicting = update(); conflicting.message.text = 'Different owner content';
  await assertRejection(await accept(request(JSON.stringify(envelope(conflicting))), f.env, f.events), conflicting, 'payload_conflict');
  assert.equal(await assertAck(await accept(request(), f.env, f.events)), raw);
  assert.equal(f.calls.length, 1);
});

test('terminal ACK signing is restricted to the allowlist and never signs a transient outcome', async () => {
  const env = { TELEGRAM_WEBHOOK_SECRET: secret }, options = { now: () => timestamp * 1000 };
  for (const outcome of [{ status: 503, rejection: 'payload_conflict' }, { status: 429, rejection: 'unsupported_update' },
    { status: 422, rejection: 'arbitrary_reason' }, { status: 400, rejection: secret }]) {
    const response = await handleServerlessRelay(request(), env, async () => outcome, options);
    await assertNoAck(response, outcome.status);
  }
});

test('authenticated unsupported updates are not signed without the sealed stored receiver owner', async t => {
  const f = await fixture(t), foreign = update(); foreign.message.from.id = 999;
  f.sql.exec('UPDATE receiver_owner SET bootstrap_sealed=0');
  await assertNoAck(await accept(request(JSON.stringify(envelope(foreign))), f.env, f.events), 503);
  f.sql.exec('DELETE FROM receiver_owner');
  await assertNoAck(await accept(request(JSON.stringify(envelope(foreign))), f.env, f.events), 503);
  assert.equal(f.calls.length, 0);
});

test('callback rate limits remain unsigned retryable failures rather than terminal rejection ACKs', async t => {
  const f = await fixture(t, 429);
  await assertNoAck(await accept(request(), f.env, f.events), 503);
  assert.equal(f.sql.prepare('SELECT state,http_status FROM telegram_updates').get().state, 'pending');
  assert.equal(f.sql.prepare('SELECT http_status FROM telegram_updates').get().http_status, 429);
});

test('relay signs neither transient callback failures nor delivery backoff', async t => {
  const f = await fixture(t, 503);
  const failed = await accept(request(), f.env, f.events);
  assert.equal(failed.headers.get('Retry-After'), '1');
  await assertNoAck(failed, 503);
  await assertNoAck(await accept(request(), f.env, f.events), 503);
  assert.equal(f.calls.length, 1);
  assert.equal(f.sql.prepare('SELECT state FROM telegram_updates').get().state, 'pending');
});

test('relay withholds ACK after acceptance persistence fails and blocks ambiguous retry', async t => {
  const f = await fixture(t); let fail = true;
  const DB = { prepare(query) {
    const statement = f.DB.prepare(query);
    if (query.startsWith('UPDATE telegram_updates SET state=?,result_code')) {
      const bind = statement.bind;
      statement.bind = (...args) => {
        const bound = bind(...args);
        return { ...bound, async run() { if (fail) { fail = false; throw Error('Fixture interrupted commit'); } return bound.run(); } };
      };
    }
    return statement;
  } };
  await assertNoAck(await accept(request(), { ...f.env, DB }, f.events), 503);
  assert.equal(f.sql.prepare('SELECT state FROM telegram_updates').get().state, 'sending');
  await assertNoAck(await accept(request(), f.env, f.events),503);
  assert.equal(f.calls.length, 1);
  assert.equal(f.sql.prepare('SELECT state FROM telegram_updates').get().state,'sending');
});

test('relay preserves the existing media, forwarded context, owner and subscription checks', async t => {
  const f = await fixture(t), media = update(102);
  delete media.message.text;
  media.message.caption = 'Fixture caption';
  media.message.document = { file_id: 'fixture_file', file_unique_id: 'fixture_unique', file_size: 80, file_name: 'fixture.txt' };
  media.message.forward_origin = { type: 'hidden_user', sender_user_name: 'External author', date: timestamp - 10 };
  media.message.quote = { text: 'Untrusted quote', position: 0 };
  await assertAck(await accept(request(JSON.stringify(envelope(media))), f.env, f.events), media);
  const row = f.sql.prepare('SELECT * FROM telegram_updates WHERE update_id=102').get();
  assert.equal(row.kind, 'document'); assert.equal(row.text, 'Fixture caption');
  assert.equal(JSON.parse(row.attachments_json)[0].file_id, 'fixture_file');
  assert.equal(JSON.parse(row.context_json).quote.text, 'Untrusted quote');
  assert.equal(JSON.parse(row.context_json).forward_origin.sender_user_name, 'External author');
  f.sql.prepare("UPDATE receiver_subscription SET state='closed'").run();
  await assertNoAck(await accept(request(), f.env, f.events), 503);
  f.sql.prepare('UPDATE receiver_owner SET bootstrap_sealed=0').run();
  await assertNoAck(await accept(request(), f.env, f.events), 503);
});

test('relay accepts the issuance-window boundaries and normalizes only the existing server-side secret', async t => {
  const f = await fixture(t), env = { ...f.env, TELEGRAM_WEBHOOK_SECRET: '  ' + secret + '\n' };
  await assertAck(await accept(request(JSON.stringify(envelope(update(), timestamp - 300))), env, f.events));
  await assertAck(await accept(request(JSON.stringify(envelope(update(), timestamp + 300))), env, f.events));
  assert.equal(f.calls.length, 1);
});

test('public redirect probes have fixed same-origin destinations and ignore all input independently of relay authorization', async () => {
  const env = new Proxy({}, { get() { assert.fail('Public probes must not access bindings, secrets, or storage'); } });
  for (const method of ['GET', 'POST']) {
    const options = { method, headers: { 'x-untrusted': 'NONSECRET_PROBE_INPUT' }, ...(method === 'POST' ? { body: 'NONSECRET_PROBE_INPUT' } : {}) };
    const redirect = await receiver.default.fetch(new Request('https://receiver.test/bridge/serverless/redirect-probe?target=https://other.example/', options), env);
    assert.equal(redirect.status, 307);
    assert.equal(redirect.headers.get('Location'), '/bridge/serverless/redirect-target');
    assert.equal(await redirect.text(), '');
    const target = await receiver.default.fetch(new Request('https://receiver.test/bridge/serverless/redirect-target?echo=NONSECRET_PROBE_INPUT', options), env);
    assert.equal(target.status, 200);
    assert.deepEqual(await target.json(), { ok: true, marker: 'dot-serverless-redirect-target-v1' });
    assert.equal(target.headers.get('cache-control'), 'no-store');
    assert.equal(target.headers.get('X-Dot-Relay-Ack'), null);
  }
  for (const path of ['redirect-probe', 'redirect-target']) {
    const response = await receiver.default.fetch(new Request('https://receiver.test/bridge/serverless/' + path, { method: 'DELETE' }), env);
    assert.equal(response.status, 405);
  }
});

test('the approved relay executes in the Worker and D1 runtime with real source routing', async () => {
  const source = readFileSync(new URL('../worker/index.js', import.meta.url), 'utf8');
  const modules = [
    { type: 'ESModule', path: '/receiver/worker/entry.js', contents: readFileSync(new URL('../worker/entry.js', import.meta.url), 'utf8') },
    { type: 'ESModule', path: '/receiver/worker/index.js', contents: source },
    {type:'ESModule',path:'/shared/ux-contract.mjs',contents:readFileSync(new URL('../../shared/ux-contract.mjs',import.meta.url),'utf8')},
    ...['home', 'delivery-status','callback', 'message-attachments', 'message-context', 'serverless-relay'].map(name => ({
      type: 'ESModule', path: '/receiver/worker/lib/' + name + '.mjs', contents: readFileSync(new URL('../worker/lib/' + name + '.mjs', import.meta.url), 'utf8'),
    })),
  ];
  const deliveries = [];
  const mf = new Miniflare({ modulesRoot: '/', modules, compatibilityDate: '2026-05-15',
    compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'], bindings: { TELEGRAM_WEBHOOK_SECRET: secret }, d1Databases: ['DB'], cf: false,
    outboundService: async request => {
      assert.equal(new URL(request.url).hostname, 'callback.example.com');
      const body = await request.json();
      if (body.type === 'verification') return Response.json({ challenge: body.challenge });
      deliveries.push(body); return new Response(null, { status: 204 });
    },
  });
  const call = async (method, params) => (await mf.dispatchFetch('http://worker.test/mcp', { method: 'POST',
    headers: { 'content-type': 'application/json', 'oai-authenticated-user-id': 'relay-runtime-owner' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })).json();
  try {
    const db = await mf.getD1Database('DB');
    for (const file of readdirSync(new URL('../drizzle/', import.meta.url)).filter(file => file.endsWith('.sql')).sort()) {
      for (const query of readFileSync(new URL('../drizzle/' + file, import.meta.url), 'utf8').split('--> statement-breakpoint').filter(query => query.trim())) await db.prepare(query.trim()).run();
    }
    await db.prepare('INSERT INTO receiver_owner VALUES (1,?,?,1)').bind('relay-runtime-owner', Math.floor(Date.now() / 1000)).run();
    assert.ok((await call('events/subscribe', { name: 'telegram.message', arguments: {}, delivery: {
      mode: 'webhook', url: 'https://callback.example.com/relay-fixture', secret: 'whsec_' + Buffer.alloc(32, 7).toString('base64'),
    } })).result?.id);
    assert.equal((await call('tools/call', { name: 'arm_receiver', arguments: { activate_approved: true } })).result.structuredContent.armed, true);
    const value = update(201); value.message.date = Math.floor(Date.now() / 1000);
    const body = JSON.stringify(envelope(value, value.message.date));
    const options = { method: 'POST', headers: { 'content-type': 'application/json', 'X-Dot-Relay-Signature': signature(body) }, body };
    const first = await assertAck(await mf.dispatchFetch('http://worker.test/bridge/serverless/events', options), value);
    const duplicate = await assertAck(await mf.dispatchFetch('http://worker.test/bridge/serverless/events', options), value);
    assert.equal(first, duplicate); assert.equal(deliveries.length, 1);
    assert.equal((await db.prepare('SELECT state FROM telegram_updates WHERE update_id=201').first()).state, 'accepted');
    const stale = update(202); stale.message.date = value.message.date - 86_400;
    const staleBody = JSON.stringify(envelope(stale, value.message.date));
    await assertRejection(await mf.dispatchFetch('http://worker.test/bridge/serverless/events', { method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Dot-Relay-Signature': signature(staleBody) }, body: staleBody }), stale, 'before_accept_after');
    assert.equal(await db.prepare('SELECT state FROM telegram_updates WHERE update_id=202').first(), null);
    assert.equal(deliveries.length, 1);
    const topic=update(203);topic.message.date=value.message.date;topic.message.message_thread_id=7;
    const v2={v:2,update:topic,issued_at:value.message.date,route:{kind:'topic',thread_id:7},choice:null},v2body=JSON.stringify(v2);
    const v2request={method:'POST',headers:{'content-type':'application/json','X-Dot-Relay-Signature':createHmac('sha256',relayKey).update('dot-serverless-relay-v2.'+v2body).digest('hex')},body:v2body};
    const v2response=await mf.dispatchFetch('http://worker.test/bridge/serverless/events',v2request);assert.equal(v2response.status,200);const v2ack=await v2response.json();assert.equal(v2ack.v,2);assert.equal(v2ack.accepted,true);
    assert.deepEqual(await(await mf.dispatchFetch('http://worker.test/bridge/serverless/events',v2request)).json(),v2ack);assert.equal(deliveries.length,2);
    const v2read=await call('tools/call',{name:'read_bridge_message',arguments:{event_id:deliveries[1].eventId}});
    assert.deepEqual(v2read.result.structuredContent.route,v2.route);assert.equal(JSON.parse(Buffer.from(v2read.result.structuredContent.receipt.split('.')[0],'base64url')).v,2);
    const probe = await mf.dispatchFetch('http://worker.test/bridge/serverless/redirect-probe', { method: 'POST', body: 'NONSECRET_PROBE_INPUT', redirect: 'manual' });
    assert.equal(probe.status, 307); assert.equal(probe.headers.get('Location'), '/bridge/serverless/redirect-target');
  } finally { await mf.dispose(); }
});

// Delivery repair: catches either admission or read/digest truncation in the real pipeline.
test('delivery repair full bounded Unicode text survives relay storage read and receipt digest', async t=>{
 const f=await fixture(t);
 for(const [id,text] of [[901,'я'.repeat(4097)],[902,'я😀'.repeat(2189)+'я'],[903,'😀'.repeat(8192)]]){
  const value=update(id);value.message.text=text;
  const ack=await accept(request(JSON.stringify(envelope(value))),f.env,f.events);
  assert.equal((await ack.json()).accepted,true);
  const row=f.sql.prepare('SELECT * FROM telegram_updates WHERE update_id=?').get(id);
  const {readBridgeMessage}=await import('../worker/lib/callback.mjs');
  const read=await readBridgeMessage({event_id:row.event_id},{...f.events,db:f.DB,userId:'relay-owner',webhookSecret:secret});
  assert.equal(read.text,text);assert.equal(row.text,text);
  assert.equal(JSON.parse(Buffer.from(read.receipt.split('.')[0],'base64url')).text_sha256,createHash('sha256').update(text).digest('hex'));
 }
});
test('delivery repair signed readonly status reconciles accepted ACK loss without a callback',async t=>{
 const f=await fixture(t);await accept(request(),f.env,f.events);
 const value={v:1,relay_version:1,update_id:101,payload_sha256:createHash('sha256').update(JSON.stringify(update())).digest('hex'),nonce:'n'.repeat(32),issued_at:timestamp};
 const body=JSON.stringify(value),req=new Request('https://receiver.test/bridge/serverless/delivery-status',{method:'POST',headers:{'content-type':'application/json','X-Dot-Relay-Status-Signature':createHmac('sha256',relayKey).update('dot-serverless-delivery-status-v1.'+body).digest('hex')},body});
 assert.equal(typeof receiver.handleDeliveryStatus,'function','read-only signed status handler');
 const response=await receiver.handleDeliveryStatus(req,f.env,f.events);assert.equal(response.status,200);assert.equal((await response.json()).state,'accepted');assert.equal(f.calls.length,1);
});
test('delivery repair uncertain callback is not blindly repeated after a lost settlement',async t=>{
 const f=await fixture(t);let fail=true;
 const DB={prepare(query){const stmt=f.DB.prepare(query);if(query.startsWith('UPDATE telegram_updates SET state=?,result_code')){const bind=stmt.bind;stmt.bind=(...args)=>{const bound=bind(...args);return {...bound,async run(){if(fail){fail=false;throw Error('commit interrupted');}return bound.run();}};};}return stmt;}};
 await assertNoAck(await accept(request(),{...f.env,DB},f.events),503);
 await assertNoAck(await accept(request(),f.env,f.events),503);
 assert.equal(f.calls.length,1);assert.equal(f.sql.prepare('SELECT state FROM telegram_updates').get().state,'sending');
});

async function statusQuery(f,patch={},signingKey=relayKey){
 const p={v:1,relay_version:1,update_id:101,payload_sha256:createHash('sha256').update(JSON.stringify(update())).digest('hex'),nonce:'fresh_status_nonce_0123456789_abcdef',issued_at:timestamp,...patch},body=JSON.stringify(p);
 return receiver.handleDeliveryStatus(new Request('https://receiver.test/bridge/serverless/delivery-status',{method:'POST',headers:{'content-type':'application/json','X-Dot-Relay-Status-Signature':createHmac('sha256',signingKey).update('dot-serverless-delivery-status-v1.'+body).digest('hex')},body}),f.env,f.events);
}
test('delivery repair readonly status denies wrong key binding malformed nonce and stale issuance without writes',async t=>{
 const f=await fixture(t);await accept(request(),f.env,f.events);const before=f.sql.prepare('SELECT total_changes() n').get().n;
 assert.equal((await statusQuery(f,{},Buffer.alloc(32))).status,403);
 for(const patch of [{nonce:'short'},{nonce:'!'.repeat(32)},{issued_at:timestamp-301},{issued_at:timestamp+301},{update_id:-1},{relay_version:3},{payload_sha256:'f'.repeat(63)},{sql:'SELECT 1'},{nonce:'n'.repeat(1200)}])assert.ok([400,413].includes((await statusQuery(f,patch)).status));
 const response=await statusQuery(f),raw=await response.text();assert.equal(response.headers.get('X-Dot-Delivery-Status'),createHmac('sha256',relayKey).update('dot-serverless-delivery-status-ack-v1.'+raw).digest('hex'));
 assert.equal(JSON.parse(raw).nonce,'fresh_status_nonce_0123456789_abcdef');assert.ok(!raw.includes(update().message.text));assert.ok(!raw.includes(secret));assert.equal(f.sql.prepare('SELECT total_changes() n').get().n,before);
 f.sql.exec("UPDATE receiver_owner SET user_id='other-owner'");assert.equal((await(await statusQuery(f)).json()).state,'absent');
 f.sql.exec('UPDATE receiver_owner SET bootstrap_sealed=0');assert.equal((await statusQuery(f)).status,503);
});
test('delivery repair status reports retryable, ambiguous, in-flight and historical unverifiable without manufacturing provenance',async t=>{
 const f=await fixture(t,503);await accept(request(),f.env,f.events);
 assert.deepEqual(Object.fromEntries(Object.entries(await(await statusQuery(f)).json()).filter(([k])=>['state','reason','retry_after_ms'].includes(k))),{state:'retryable',reason:'retryable',retry_after_ms:1000});
 f.sql.exec("UPDATE telegram_updates SET state='sending'");assert.equal((await(await statusQuery(f)).json()).state,'ambiguous');
 f.sql.prepare('INSERT INTO receiver_lease VALUES(1,?,?)').run('other-holder',timestamp*1000+60000);assert.equal((await(await statusQuery(f)).json()).state,'in_flight');
 f.sql.exec("DELETE FROM receiver_lease;DELETE FROM telegram_relay_provenance;UPDATE telegram_updates SET state='accepted'");
 const row=f.sql.prepare('SELECT * FROM telegram_updates').get();assert.equal((await(await statusQuery(f)).json()).state,'unverifiable');assert.deepEqual(f.sql.prepare('SELECT * FROM telegram_updates').get(),row);assert.equal(f.sql.prepare('SELECT count(*) n FROM telegram_relay_provenance').get().n,0);
 assert.equal((await(await statusQuery(f,{update_id:999})).json()).state,'absent');
});
test('delivery repair new v1 raw hash cannot change on a normalized-equivalent duplicate',async t=>{
 const f=await fixture(t);await accept(request(),f.env,f.events);const changed=update();changed.message.unprojected_field='different raw bytes';
 const response=await accept(request(JSON.stringify(envelope(changed))),f.env,f.events);assert.equal((await response.json()).rejected,true);assert.equal(f.calls.length,1);
});
