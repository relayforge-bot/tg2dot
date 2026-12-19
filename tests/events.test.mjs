import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { Miniflare } from 'miniflare';
import * as store from '../src/db.ts';

const mf = new Miniflare({
  workers: [{ config: {
    name: 'test', compatibilityDate: '2026-09-01',
    manifest: { mainModule: 'index.js', modules: { 'index.js': { type: 'esm', contents: 'export default {}' } } },
    env: { DB: { type: 'd1', id: 'DB' } },
  } }],
});
let db;
after(() => mf.dispose());
before(async () => {
  db = await mf.getD1Database('DB');
  const sql = readFileSync(new URL('../drizzle/0000_init.sql', import.meta.url), 'utf8');
  await db.batch(sql.split('--> statement-breakpoint').map(statement => db.prepare(statement.trim())));
});

function message(id, topic = 'general') {
  return { event_id: 'e' + id, update_id: id, message_id: id, topic_key: topic,
    message_type: 'text', message_date: 123, received_at: 123000 };
}

import { createHmac } from 'node:crypto';
import { beforeEach } from 'node:test';
import {
  decodeWhsecSecret, deliverMessageEvent, drainPending, isPublicFetchStrictlyEnabled, parseRetryAfterMs,
  signWebhookPayload, subscribeEvent, unsubscribeEvent, validateCallbackUrl,
} from '../src/events.ts';

const now = 1_800_000_000_000;
const url = 'https://hooks.example.com/receiver';
const key = (n, size = 32) => 'whsec_' + Buffer.alloc(size, n).toString('base64');
const params = (secret = key(1), target = url) => ({
  name: 'telegram.message', arguments: {}, delivery: { mode: 'webhook', url: target, secret },
});
const transport = { requirePublicFetch: false, now: () => now, userId: 'owner' };
const echo = async (_, init) => Response.json({ challenge: JSON.parse(init.body).challenge });
const subscribe = (secret, time = now, target = url) =>
  subscribeEvent(db, 'owner', params(secret, target), time, { ...transport, fetcher: echo });

beforeEach(async () => {
  await db.batch([db.prepare('DELETE FROM messages'), db.prepare('DELETE FROM subscription')]);
  await store.bindOwner(db, 'owner', now);
});

async function claim(id = 1, clock = now) {
  await store.insertMessage(db, message(id, 'topic' + id));
  return store.claimNextForTopic(db, 'topic' + id, 'worker', clock, 30000);
}

test('public HTTPS callbacks only and production transport fails closed', async () => {
  assert.equal(validateCallbackUrl('https://hooks.example.com:443/a?b=c'), 'https://hooks.example.com/a?b=c');
  for (const raw of ['http://example.com', 'https://a@host.org', 'https://@host.org', url + '#',
    'https://host.org:444', 'https://127.1', 'https://2130706433', 'https://[::1]', 'https://localhost',
    'https://foo.localhost', 'https://a.internal', 'https://abc.invalid', 'https://a.test',
    'https://host.org.', 'https://foo..org', 'https://abc.\ncom', url + 'a'.repeat(2048)]) {
    assert.throws(() => validateCallbackUrl(raw), /invalid_callback_url/);
  }
  assert.equal(isPublicFetchStrictlyEnabled(), false);
  await assert.rejects(subscribeEvent(db, 'owner', params(), now, echo), /transport_unverified/);
});

test('canonical signing keys and independent Standard Webhooks vector', async () => {
  for (const n of [24, 32, 64]) assert.equal(decodeWhsecSecret(key(1, n)).length, n);
  for (const bad of [key(1, 23), key(1, 65), key(1).slice(0, -1), key(1) + '=', key(1).slice(6),
    key(0).slice(0, -2) + 'B=', 'whsec_bad']) assert.throws(() => decodeWhsecSecret(bad));
  const expected = [1, 2].map(n => 'v1,' + createHmac('sha256', Buffer.alloc(32, n))
    .update('evt.123.🌿').digest('base64')).join(' ');
  assert.equal(await signWebhookPayload('evt', 123, '🌿', [key(1), key(2)]), expected);
});

test('verification is signed, synchronous and owner-only, with strict parameter checks', async () => {
  const calls = [];
  const fetcher = async function (target, init) {
    assert.equal(this, globalThis);
    calls.push({ target, ...init });
    return echo(target, init);
  };
  const opts = { ...transport, fetcher };
  await assert.rejects(subscribeEvent(db, 'other', params(), now, opts), /owner_required/);
  for (const invalid of [{ name: 'other' }, { arguments: { chat_id: 1 } }, { thread_id: 1 }, { cursor: 'a' },
    { ttlMs: -1 }, { delivery: { ...params().delivery, mode: 'sse' } }]) {
    await assert.rejects(subscribeEvent(db, 'owner', { ...params(), ...invalid }, now, opts), /invalid_/);
  }
  assert.equal(calls.length, 0);
  const response = await subscribeEvent(db, 'owner', params(), now, opts);
  assert.deepEqual(response, { id: (await store.getSubscription(db)).sub_id,
    refreshBefore: new Date(now + 86400000).toISOString(), cursor: null, truncated: false });
  const [request] = calls;
  assert.equal(request.target, url);
  assert.equal(request.method, 'POST');
  assert.equal(request.redirect, 'manual');
  assert.equal(JSON.parse(request.body).type, 'verification');
  assert.ok(JSON.parse(request.body).challenge);
  assert.equal(request.headers['X-MCP-Subscription-Id'], response.id);
  assert.equal(request.headers['webhook-signature'],
    await signWebhookPayload(request.headers['webhook-id'], now / 1000, request.body, [key(1)]));
  for (const invalid of [Response.json({ challenge: 'bad' }), new Response('a'.repeat(4097)), new Response(null, { status: 307 })]) {
    await assert.rejects(subscribeEvent(db, 'owner', params(key(2)), now, {
      ...transport, fetcher: async () => invalid,
    }), /challenge_failed/);
  }
  assert.equal((await store.getSubscription(db)).generation, 1);
});

test('refresh preserves generation and rotation signs with both keys for exactly 120s', async () => {
  const { id } = await subscribe();
  await subscribe(key(2), now + 1);
  await subscribe(key(2), now + 2);
  const sub = await store.getSubscription(db);
  assert.equal(sub.generation, 2);
  assert.equal(sub.previous_until, now + 120001);
  for (const offset of [120000, 120001]) {
    const clock = now + offset;
    const msg = await claim(offset, clock);
    let request;
    const outcome = await deliverMessageEvent(db, msg, sub, { ...transport, now: () => clock,
      fetcher: async (_, init) => { request = init; return new Response(); } });
    assert.equal(outcome.outcome, 'delivered');
    const keys = offset === 120000 ? [key(2), key(1)] : [key(2)];
    assert.equal(request.headers['webhook-signature'],
      await signWebhookPayload(msg.event_id, Math.floor(clock / 1000), request.body, keys));
  }
  const replacement = await subscribe(key(3), now + 130000, url + '/new');
  const current = await store.getSubscription(db);
  assert.equal(current.generation, 3);
  assert.equal(current.previous_secret, null);
  assert.notEqual(replacement.id, id);
  await unsubscribeEvent(db, 'owner', { id }, now + 130001);
  assert.equal((await store.getSubscription(db)).state, 'active');
  await unsubscribeEvent(db, 'owner', params(key(3), url + '/new'), now + 130002);
  assert.equal((await store.getSubscription(db)).state, 'closed');
});

test('concurrent close fences slow challenge completion', async () => {
  const { id } = await subscribe();
  await assert.rejects(subscribeEvent(db, 'owner', params(key(2)), now + 1, {
    ...transport, fetcher: async (target, init) => {
      await unsubscribeEvent(db, 'owner', { id }, now + 2);
      return echo(target, init);
    },
  }), /subscription_changed/);
  assert.equal((await store.getSubscription(db)).state, 'closed');
});

test('an expired subscription refresh retains identity and old claims cannot use a rotated key', async () => {
  await subscribe();
  const clock = now + 86400000;
  await subscribe(key(1), clock);
  const prior = await store.getSubscription(db);
  assert.equal(prior.generation, 1);
  const msg = await claim(1, clock);
  await subscribe(key(2), clock + 1);
  let calls = 0;
  const outcome = await deliverMessageEvent(db, msg, prior, {
    ...transport, now: () => clock + 2, fetcher: async () => { calls++; return new Response(); },
  });
  assert.equal(calls, 0);
  assert.equal(outcome.errorCode, 'subscription_changed');
  assert.equal(outcome.shouldReturn503, false);
  assert.equal((await store.getMessageByEventId(db, msg.event_id)).delivery_state, 'pending');
});

test('Retry-After supports seconds, HTTP dates and bounds', () => {
  assert.equal(parseRetryAfterMs(' 12 ', now), 12000);
  assert.equal(parseRetryAfterMs(new Date(now + 61000).toUTCString(), now), 61000);
  assert.equal(parseRetryAfterMs(new Date(now - 1000).toUTCString(), now), 0);
  assert.equal(parseRetryAfterMs('9999999', now), 86400000);
  for (const bad of [null, '', 'soon', '-1', '0.5']) assert.equal(parseRetryAfterMs(bad, now), null);
});

test('timeout retries the exact same webhook ID and event body inline', async () => {
  const { id } = await subscribe();
  const msg = await claim();
  const calls = [];
  const outcome = await deliverMessageEvent(db, msg, await store.getSubscription(db), {
    ...transport, allowInlineRetry: true, fetcher: async (_, init) => {
      calls.push(init);
      if (calls.length === 1) throw new DOMException('timeout', 'TimeoutError');
      return new Response(null, { status: 204 });
    },
  });
  assert.equal(outcome.outcome, 'delivered');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body, calls[1].body);
  for (const call of calls) {
    assert.equal(call.headers['webhook-id'], msg.event_id);
    assert.equal(call.headers['X-MCP-Subscription-Id'], id);
    assert.equal(call.redirect, 'manual');
    assert.deepEqual(JSON.parse(call.body).data, { event_id: 'e1', update_id: 1, message_id: 1, type: 'text' });
  }
  assert.equal((await store.getMessageByEventId(db, msg.event_id)).delivery_state, 'delivered');
});

test('read during lost ACK settles immediately and prevents all retries', async () => {
  await subscribe();
  const msg = await claim();
  let calls = 0;
  const opts = { ...transport, allowInlineRetry: true, fetcher: async () => {
    calls++;
    await store.markMessageRead(db, msg.event_id, now);
    throw new Error('lost ACK');
  } };
  const sub = await store.getSubscription(db);
  for (let i = 0; i < 2; i++) {
    const outcome = await deliverMessageEvent(db, msg, sub, opts);
    assert.equal(outcome.outcome, 'already_read');
    assert.equal(outcome.shouldReturn503, false);
  }
  assert.equal(calls, 1);
  assert.equal((await store.getMessageByEventId(db, msg.event_id)).delivery_claim_holder, null);
});

test('persistent errors bound 503 by attempt, retry delay and response class', async () => {
  await subscribe();
  const sub = await store.getSubscription(db);
  let id = 0;
  for (const [status, delay, attempts, retry503, state] of [
    [429, 60, 6, true, 'pending'], [503, 61, 1, false, 'pending'], [500, 1, 7, false, 'pending'],
    [null, 0, 1, true, 'pending'], [403, 0, 1, false, 'failed'], [302, 0, 1, false, 'failed'],
  ]) {
    const msg = await claim(++id);
    await db.prepare('UPDATE messages SET delivery_attempts=? WHERE event_id=?').bind(attempts, msg.event_id).run();
    let calls = 0;
    const result = await deliverMessageEvent(db, msg, sub, { ...transport, allowInlineRetry: true, fetcher: async () => {
      calls++;
      if (!status) throw new DOMException('lost', 'TimeoutError');
      return new Response(null, { status, headers: { 'retry-after': String(delay) } });
    } });
    assert.equal(result.shouldReturn503, retry503);
    assert.equal(result.outcome, state === 'failed' ? 'failed' : 'transient_retry');
    assert.equal(calls, !status || status === 500 ? 2 : 1);
    const saved = await store.getMessageByEventId(db, msg.event_id);
    assert.equal(saved.delivery_state, state);
    assert.equal(saved.next_attempt_at, state === 'pending' ? now + result.retryAfterMs : null);
  }
});

test('authenticated drain claims at most three heads and respects backoff', async () => {
  await subscribe();
  for (const id of [1, 2, 3, 4, 5]) await store.insertMessage(db, message(id, id < 3 ? 'a' : String(id)));
  const ids = [];
  const opts = { ...transport, fetcher: async (_, init) => {
    const id = init.headers['webhook-id'];
    ids.push(id);
    return new Response(null, { status: id === 'e1' ? 503 : 200 });
  } };
  await assert.rejects(drainPending(db, { ...opts, userId: 'other' }), /owner_required/);
  await assert.rejects(drainPending(db), /owner_required/);
  assert.equal((await drainPending(db, opts)).length, 3);
  assert.deepEqual(ids.sort(), ['e1', 'e3', 'e4']);
  assert.equal((await drainPending(db, opts)).length, 1);
  assert.equal(ids.at(-1), 'e5');
  assert.deepEqual(await drainPending(db, opts), []);
  await drainPending(db, { ...opts, now: () => now + 1000 });
  assert.equal(ids.at(-1), 'e1');
});
