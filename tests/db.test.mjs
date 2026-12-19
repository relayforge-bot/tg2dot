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

test('migration defines six tables with singleton and state constraints', async () => {
  const { results } = await db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all();
  assert.deepEqual(results.map(row => row.name).filter(name => !name.startsWith('_')),
    ['approvals', 'installation', 'messages', 'outbox', 'subscription', 'topics']);
  await assert.rejects(db.prepare('INSERT INTO installation(id, updated_at) VALUES(2,0)').run(), /CHECK/);
  await assert.rejects(db.prepare("INSERT INTO installation(id, state, updated_at) VALUES(1,'other',0)").run(), /CHECK/);
});

test('only one owner binds and only one matching unexpired pairing succeeds', async () => {
  assert.equal(await store.bindOwner(db, 'owner', 10), true);
  assert.equal(await store.bindOwner(db, 'other', 11), false);
  assert.equal(await store.bindOwner(db, 'owner', 12), true);
  assert.equal((await store.getInstallation(db)).owner_bound_at, 10);
  const save = stamp => store.savePairingToken(db, 'https://site.example.org', stamp, 'hash', 30, 15);
  assert.equal(await save(10), false);
  await db.prepare(`UPDATE installation SET state='activating', updated_at=13, bot_id=8,
    site_origin='https://site.example.org' WHERE state='bound_private'`).run();
  assert.equal(await save(12), false);
  assert.equal(await save(13), true);
  assert.equal(await store.consumePairingToken(db, 'hash', 7, 8, 2, 30), false);
  assert.equal(await store.consumePairingToken(db, 'hash', 7, 9, 2, 16), false);
  assert.equal(await store.consumePairingToken(db, 'wrong', 7, 8, 2, 16), false);
  const paired = await Promise.all([5, 6].map(chat => store.consumePairingToken(db, 'hash', chat, 8, 3, 17)));
  assert.equal(paired.filter(Boolean).length, 1);
  assert.equal((await store.getInstallation(db)).pairing_token_hash, null);
  assert.equal((await store.getInstallation(db)).paired_at, 17);
  assert.equal(await save(17), false);
});

test('throttled updates advance watermark without extending cooldown', async () => {
  await store.bindOwner(db, 'owner', 10);
  assert.equal(await store.recordCommandAttempt(db, 10, 1), true);
  assert.equal(await store.recordCommandAttempt(db, 12, 10000), false);
  assert.equal(await store.recordCommandAttempt(db, 12, 10001), false);
  assert.equal(await store.recordCommandAttempt(db, 11, 10001), false);
  assert.equal(await store.recordCommandAttempt(db, 13, 10001), true);
  assert.equal(await store.recordCommandAttempt(db, 2, 610000), false);
  assert.equal(await store.recordCommandAttempt(db, 13, 610001), false);
  assert.equal(await store.recordCommandAttempt(db, 2, 610001), true);
  assert.equal(await store.recordCommandAttempt(db, 2, 1210001), false);
});

test('independent lifecycle and display watermarks preserve briefs', async () => {
  const key = store.topicKeyFor(2);
  await store.upsertTopicLifecycle(db, 2, true, 10, 10);
  await store.setTopicBrief(db, key, 'notes', 11);
  await store.upsertTopicDisplay(db, 2, 'name', 6, 12);
  assert.equal(await store.upsertTopicDisplay(db, 2, 'old', 5, 13), false);
  assert.equal(await store.upsertTopicLifecycle(db, 2, false, 9, 14), false);
  const topic = await store.getTopic(db, key);
  assert.deepEqual([topic.name, topic.is_closed, topic.brief], ['name', 1, 'notes']);
  assert.deepEqual(await store.listTopics(db), [topic]);
});

test('FIFO, duplicate suppression, leases, failure, backoff and read fencing', async () => {
  for (const id of [3, 1, 2]) {
    assert.ok(await store.insertMessage(db, { ...message(id, id === 2 ? 'b' : 'a'), media_group_id: 'album' }));
  }
  assert.equal(await store.insertMessage(db, { ...message(1), event_id: 'different' }), false);
  assert.equal((await store.getMessageByEventId(db, 'e1')).update_id, 1);
  assert.deepEqual((await store.getAlbumMessages(db, 'a', 'album')).map(m => m.message_id), [1, 3]);
  const claims = await Promise.all(['x', 'y'].map(h => store.claimPendingTopics(db, 3, h, 10, 10)));
  const heads = claims.flat();
  assert.deepEqual(heads.map(m => m.update_id), [1, 2]);
  assert.equal(await store.claimNextForTopic(db, 'a', 'z', 19, 10), null);
  assert.equal((await store.getQueueSummary(db, 20)).expired_leases, 2);
  assert.equal((await store.claimNextForTopic(db, 'a', 'z', 20, 10)).delivery_attempts, 2);
  assert.equal(await store.settleDelivery(db, 'e1', heads[0].delivery_claim_holder, 'delivered'), false);
  assert.ok(await store.settleDelivery(db, 'e1', 'z', 'failed', { next_attempt_at: 40 }));
  assert.equal(await store.claimNextForTopic(db, 'a', 'w', 39, 10, true), null);
  assert.equal(await store.claimNextForTopic(db, 'a', 'w', 40, 10), null);
  assert.equal((await store.claimNextForTopic(db, 'a', 'w', 40, 10, true)).update_id, 1);
  await store.markMessageRead(db, 'e1', 41);
  await store.markMessageRead(db, 'e1', 42);
  assert.equal(await store.settleDelivery(db, 'e1', 'w', 'failed'), false);
  assert.equal((await store.getMessageByEventId(db, 'e1')).read_at, 41);
  assert.equal((await store.claimNextForTopic(db, 'a', 'w', 42, 10)).update_id, 3);
});

test('sending and ambiguous reservations never expire or change payload', async () => {
  const entry = { op_key: 'a', kind: 'send', payload_hash: 'h', created_at: 1 };
  const results = await Promise.all([store.reserveOutbox(db, entry), store.reserveOutbox(db, entry)]);
  assert.equal(results.filter(r => r.reserved).length, 1);
  for (const status of ['sending', 'ambiguous']) {
    const result = await store.reserveOutbox(db, { ...entry, payload_hash: 'other', created_at: 1e12 });
    assert.equal(result.reserved, false);
    assert.equal(result.row.status, status);
    assert.equal(result.row.payload_hash, 'h');
    assert.equal(await store.settleOutbox(db, 'a', 'ambiguous', { updated_at: 4 }), status === 'sending');
  }
});

test('nearest-rank latency over the most recent 50 confirmed samples', async () => {
  assert.equal((await store.getReplyLatencyStats(db)).last_s, null);
  for (let n = 0; n < 53; n++) {
    const key = 'reply' + n;
    await store.reserveOutbox(db, { op_key: key, kind: 'send', payload_hash: key, created_at: n });
    await store.settleOutbox(db, key, n === 51 ? 'rejected' : 'sent',
      { updated_at: n, reply_elapsed_s: n === 52 ? null : 51 - n });
  }
  assert.deepEqual(await store.getReplyLatencyStats(db),
    { confirmed: 50, samples: 50, last_s: 1, p50_s: 25, p95_s: 48, max_s: 50 });
  assert.deepEqual(await store.getReplyLatencyStats(db, 2),
    { confirmed: 2, samples: 2, last_s: 1, p50_s: 1, p95_s: 2, max_s: 2 });
});

test('approvals are event-bound, single-use and expire at both transitions', async () => {
  for (const id of ['one', 'two', 'three', 'four']) {
    const input = { approval_id: id, event_id: 'e', nonce: id, action_hash: 'hash', description: 'action',
      topic_key: 'general', thread_id: null, expires_at: 20, created_at: 10 };
    assert.ok(await store.createApproval(db, input));
    assert.ok(await store.setApprovalPromptMessageId(db, id, 7));
    assert.equal(await store.createApproval(db, input), false);
  }
  assert.equal(await store.decideApproval(db, 'one', 'approved', 20), false);
  assert.ok(await store.decideApproval(db, 'two', 'approved', 11));
  assert.equal(await store.consumeApproval(db, 'two', 'e', 20), false);
  assert.ok(await store.decideApproval(db, 'three', 'rejected', 12));
  assert.equal(await store.decideApproval(db, 'three', 'approved', 13), false);
  assert.equal(await store.consumeApproval(db, 'three', 'e', 14), false);
  assert.ok(await store.decideApproval(db, 'four', 'approved', 11));
  assert.equal(await store.consumeApproval(db, 'four', 'other', 12), false);
  assert.ok(await store.consumeApproval(db, 'four', 'e', 13));
  assert.equal(await store.consumeApproval(db, 'four', 'e', 14), false);
  assert.equal((await store.getApproval(db, 'four')).status, 'consumed');
});
