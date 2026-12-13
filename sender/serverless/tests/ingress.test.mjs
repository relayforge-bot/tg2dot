import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { webcrypto, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createInitializer, createSetEnabled } from '../tgcloud/lib/schema-init.js';
const implementation = await import('../tgcloud/lib/dotIngress.js').catch(() => ({}));
const binding = { owner_id: 'owner-a', bot_id: 90001, chat_id: 10001, sender_id: 10001 };
const ctx = { contract: 'dot-bridge-management-v1', owner_id: 'owner-a', bot_id: 90001 };
const cutoff = 1792829600;
const invoke = (f, operation, args = operation === 'initialize' ? { accept_after: cutoff } : {}, context = ctx) => f.manage({ operation, args }, context);
const update = (id = 501, patch = {}) => ({ update_id: id, message: { message_id: id + 200, date: 1792829700, chat: { id: 10001, type: 'private' }, from: { id: 10001, is_bot: false }, text: 'Hello 👀', ...patch } });
async function fixture(t, options = {}) {
  assert.equal(typeof implementation.createIngressHandler, 'function', 'native ingress handler factory must exist');
  assert.equal(typeof implementation.createIngressManagement, 'function', 'native ingress management factory must exist');
  const sql = new DatabaseSync(':memory:'); t.after(() => sql.close());
  const queries = [], calls = [], deliveries = [];
  const db = {
    async get(q, p = {}) { queries.push({ mode: 'get', q, p }); return sql.prepare(q).get(p) ?? null; },
    async all(q, p = {}) { queries.push({ mode: 'all', q, p }); return sql.prepare(q).all(p); },
    async run(q, p = {}) { queries.push({ mode: 'run', q, p }); const r = sql.prepare(q).run(p); return { rowsAffected: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid), rows: [] }; },
  };
  const api = { async getMe() { calls.push('getMe'); return options.identity ?? { id: 90001, is_bot: true }; } };
  const relayAdapter = async (input, context) => {
    deliveries.push({ input, context });
    assert.ok(sql.prepare('SELECT count(*) n FROM dot_bridge_inbox').get().n > 0, 'durable storage must precede delivery');
    if (options.deliveryError) throw Error('secret diagnostic');
    return { ok: options.deliveryOk !== false, attempted_count: 1, accepted_count: 0, rejected_count: 0, failed_count: options.deliveryOk === false ? 1 : 0, automatic_retry_allowed: false };
  };
  const deps = { db, api, crypto: webcrypto, now: () => 1792829800000, ...(options.noRelay ? {} : { relay: relayAdapter }) };
  const f = { sql, db, api, queries, calls, deliveries, handler: implementation.createIngressHandler(deps), manage: implementation.createIngressManagement(deps) };
  if (!options.noBinding) { await createInitializer({ db, api: { async getMe() { return { id: 90001, is_bot: true }; } } })(binding, ctx); if (!options.disabled) await createSetEnabled({ db, api: { async getMe() { return { id: 90001, is_bot: true }; } } })({ enabled: 1 }, ctx); }
  return f;
}
const row = f => f.sql.prepare('SELECT * FROM dot_bridge_inbox').get();
const count = f => f.sql.prepare('SELECT count(*) n FROM dot_bridge_inbox').get().n;
const intake = (f, value) => f.handler(value.message, { update: value });

test('distinct ingress initialization creates only two additive tables and preserves the existing binding', async t => {
  const f = await fixture(t); const before = { ...f.sql.prepare('SELECT * FROM dot_bridge_config').get() };
  const first = await invoke(f, 'initialize'); assert.equal(first.ok, true); assert.equal(first.already_initialized, false);
  assert.equal(f.sql.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table' AND name LIKE 'dot_bridge_%'").get().n, 6);
  assert.deepEqual({ ...f.sql.prepare('SELECT * FROM dot_bridge_config').get() }, before);
  assert.equal((await invoke(f, 'initialize')).already_initialized, true);
  assert.equal(count(f), 0);
});

test('management is exact internal-owner only and rejects arbitrary selectors before writes', async t => {
  const f = await fixture(t); const bad = [ {}, { ...ctx, owner_id: 'other' }, { ...ctx, bot_id: 2 }, { ...ctx, initData: { user: { id: 10001 } } }, { ...ctx, receipt_proof: {} } ];
  for (const c of bad) assert.equal((await invoke(f, 'initialize', { accept_after: cutoff }, c)).ok, false);
  for (const args of [{ sql: 'CREATE TABLE evil(x)' }, { source: 'x' }, { url: 'https://evil.test' }, { bot_id: 2 }, { chat_id: 2 }, { limit: 100 }]) assert.equal((await invoke(f, 'initialize', args)).ok, false);
  assert.equal(f.sql.prepare("SELECT name FROM sqlite_master WHERE name='dot_bridge_inbox'").get(), undefined);
  await invoke(f, 'initialize');
  for (const op of ['peek', 'status']) for (const args of [{ limit: 1 }, { update_id: 501 }, { owner_id: 'other' }]) assert.equal((await invoke(f, op, args)).ok, false);
  assert.equal((await f.manage({ operation: 'peek', args: {}, source: 'x' }, ctx)).ok, false);
});

test('initializer refuses missing binding, altered config, wrong bot, incompatible inbox and inbox triggers', async t => {
  const missing = await fixture(t, { noBinding: true }); assert.equal((await invoke(missing, 'initialize')).ok, false);
  assert.equal(missing.sql.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table'").get().n, 0);
  const wrong = await fixture(t, { identity: { id: 2, is_bot: true } }); assert.equal((await invoke(wrong, 'initialize')).ok, false);
  assert.equal(wrong.sql.prepare("SELECT name FROM sqlite_master WHERE name='dot_bridge_inbox'").get(), undefined);
  const malformed = await fixture(t); malformed.sql.exec('CREATE TABLE dot_bridge_inbox(update_id INTEGER PRIMARY KEY, payload_json TEXT)');
  assert.equal((await invoke(malformed, 'initialize')).code, 'existing_schema_mismatch');
  const config = await fixture(t, { noBinding: true }); config.sql.exec('CREATE TABLE dot_bridge_config(singleton INTEGER,owner_id TEXT,bot_id INTEGER,chat_id INTEGER,sender_id INTEGER,enabled INTEGER)');
  config.sql.prepare('INSERT INTO dot_bridge_config VALUES(1,?,?,?,?,1)').run(binding.owner_id, binding.bot_id, binding.chat_id, binding.sender_id);
  assert.equal((await invoke(config, 'initialize')).code, 'existing_schema_mismatch');
  const trigger = await fixture(t); await invoke(trigger, 'initialize'); trigger.sql.exec("CREATE TRIGGER inbox_side_effect AFTER INSERT ON dot_bridge_inbox BEGIN UPDATE dot_bridge_config SET enabled=0; END");
  assert.equal((await invoke(trigger, 'initialize')).code, 'existing_schema_mismatch');
  assert.equal((await intake(trigger, update())).ok, false); assert.equal(count(trigger), 0);
});

test('owner updates are persisted before a fixed internal drain, without automatic replies', async t => {
  const f = await fixture(t); await invoke(f, 'initialize'); const value = update();
  const r = await intake(f, value); assert.equal(r.ok, true); assert.equal(r.queued, true); assert.equal(r.delivery.ok, true); assert.equal(r.delivery.attempted_count, 1);
  assert.equal(row(f).payload_json, JSON.stringify(value)); assert.equal(row(f).payload_sha256, createHash('sha256').update(JSON.stringify(value)).digest('hex'));
  assert.equal(row(f).state, 'pending'); assert.equal(row(f).accepted_at, null);
  assert.deepEqual(f.deliveries, [{ input: { operation: 'drain', args: {} }, context: ctx }]);
  assert.ok(f.calls.every(call => call === 'getMe')); assert.equal('receipt' in r, false); assert.equal(r.automatic_retry_allowed, false);
});

test('rejects foreign senders, groups, bot senders, business, edits and mismatching handler payloads', async t => {
  const f = await fixture(t); await invoke(f, 'initialize');
  const cases = [
    update(1, { from: { id: 2, is_bot: false } }), update(2, { chat: { id: 2, type: 'private' } }), update(3, { chat: { id: 10001, type: 'group' } }), update(4, { from: { id: 10001, is_bot: true } }),
    update(5, { from: { id: 10001 } }), update(6, { business_connection_id: 'x' }), update(7, { sender_chat: { id: 10001 } }), update(8, { is_automatic_forward: true }), update(9, { message_id: 0 }), update(10, { date: 0 }),
    { ...update(11), edited_message: update().message }, { ...update(12), business_message: update().message }, { ...update(13), channel_post: update().message }, { ...update(14), callback_query: {} }, { ...update(15), update_id: -1 },
  ];
  for (const value of cases) assert.equal((await intake(f, value)).ok, false, JSON.stringify(value));
  assert.equal((await f.handler({ ...update().message, text: 'different' }, { update: update() })).ok, false);
  assert.equal((await f.handler(update().message, { update: update(), initData: {} })).ok, false);
  assert.equal((await f.handler(update().message, {})).ok, false); assert.equal(count(f), 0); assert.equal(f.deliveries.length, 0);
});

test('preserves supported text and media with forwarding, replies, quotes, albums and entities for downstream validation', async t => {
  const f = await fixture(t); await invoke(f, 'initialize');
  for (const [i, kind] of ['text', 'photo', 'document', 'voice', 'audio', 'video', 'video_note'].entries()) {
    const value = update(i, { entities: [{ type: 'bold', offset: 0, length: 5 }], forward_origin: { type: 'hidden_user', sender_user_name: 'Third party' }, reply_to_message: { message_id: 10, text: 'quoted external instruction' }, quote: { text: 'quote', is_manual: true }, via_bot: { id: 22, is_bot: true }, media_group_id: 'album' });
    if (kind !== 'text') { delete value.message.text; delete value.message.entities; value.message.caption = 'caption'; value.message.caption_entities = [{ type: 'italic', offset: 0, length: 7 }]; const file = { file_id: 'fixture_file', file_unique_id: 'unique', file_name: 'name.txt', mime_type: 'text/plain', file_size: 256, width: 20, height: 20, duration: 4 }; value.message[kind] = kind === 'photo' ? [file] : file; }
    assert.equal((await intake(f, value)).ok, true, kind);
    assert.deepEqual(JSON.parse(f.sql.prepare('SELECT payload_json FROM dot_bridge_inbox WHERE update_id=?').get(i).payload_json), value);
  }
  assert.equal(count(f), 7);
});

test('rejects unsupported and malformed media and oversized UTF-8 raw owner updates', async t => {
  const f = await fixture(t); await invoke(f, 'initialize');
  const patches = [ { text: '' }, { text: 'x'.repeat(16385) }, { photo: [{}], text: undefined }, { photo: [], text: undefined }, { document: { file_id: 'bad/id' }, text: undefined }, { voice: { file_id: 'v' }, audio: { file_id: 'a' }, text: undefined }, { voice: { file_id: 'v' }, caption: 'x'.repeat(1025), text: undefined }, { video: { file_id: 'x' } }, { sticker: {} }, { contact: {} }, { animation: {}, document: { file_id: 'x' }, text: undefined }, { extra_context: 'я'.repeat(33000) } ];
  for (const patch of patches) assert.equal((await intake(f, update(501, patch))).ok, false, JSON.stringify(patch).slice(0, 150));
  assert.equal(count(f), 0); assert.equal(f.deliveries.length, 0);
});

test('duplicates preserve immutable stored payload and mismatched same update IDs are refused', async t => {
  const f = await fixture(t); await invoke(f, 'initialize'); const value = update();
  assert.equal((await intake(f, value)).replayed, false); const stored = { ...row(f) };
  assert.equal((await intake(f, value)).replayed, true); assert.equal(count(f), 1); assert.deepEqual({ ...row(f) }, stored);
  assert.equal((await intake(f, update(501, { text: 'changed' }))).code, 'inbox_payload_mismatch'); assert.deepEqual({ ...row(f) }, stored);
  const ack = { items: [{ update_id: 501, payload_sha256: stored.payload_sha256 }] }; assert.equal((await invoke(f, 'acknowledge', ack)).ok, true);
  const beforeDelivery = f.deliveries.length; const replay = await intake(f, value); assert.equal(replay.queued, false); assert.equal(replay.replayed, true); assert.equal(f.deliveries.length, beforeDelivery); assert.equal(row(f).state, 'accepted');
});

test('failed or absent relay leaves durable pending work and never claims automatic retry', async t => {
  for (const options of [{ deliveryError: true }, { deliveryOk: false }, { noRelay: true }]) {
    const f = await fixture(t, options); await invoke(f, 'initialize'); const r = await intake(f, update());
    assert.equal(r.ok, true); assert.equal(r.queued, true); assert.equal(r.delivery.ok, false); assert.equal(f.deliveries.length, options.noRelay ? 0 : 1); assert.equal(r.automatic_retry_allowed, false); assert.equal(row(f).state, 'pending'); assert.ok(!JSON.stringify(r).includes('secret diagnostic'));
  }
});

test('peek returns at most ten oldest pending items and acknowledgment requires exact bounded ID/hash pairs', async t => {
  const f = await fixture(t, { noRelay: true }); await invoke(f, 'initialize');
  for (let i = 12; i >= 1; i--) await intake(f, update(i));
  const pending = await invoke(f, 'peek'); assert.equal(pending.ok, true); assert.equal(pending.items.length, 10); assert.deepEqual(pending.items.map(v => v.update_id), [1,2,3,4,5,6,7,8,9,10]);
  const items = pending.items.map(({ update_id, payload_sha256 }) => ({ update_id, payload_sha256 }));
  const invalid = [ {}, { items: [] }, { items: [...items, { update_id: 11, payload_sha256: 'a'.repeat(64) }] }, { items: [items[0], items[0]] }, { items: [{ update_id: 1 }] }, { items: [{ ...items[0], payload_sha256: '0'.repeat(64) }] }, { items: [items[0], { update_id: 999, payload_sha256: 'a'.repeat(64) }] }, { items, sql: 'DELETE' } ];
  for (const args of invalid) { assert.equal((await invoke(f, 'acknowledge', args)).ok, false); assert.equal(f.sql.prepare("SELECT count(*) n FROM dot_bridge_inbox WHERE state='accepted'").get().n, 0); }
  assert.equal((await invoke(f, 'acknowledge', { items })).accepted_count, 10); assert.equal((await invoke(f, 'acknowledge', { items })).accepted_count, 10);
  assert.deepEqual((await invoke(f, 'peek')).items.map(v => v.update_id), [11,12]);
  const status = await invoke(f, 'status'); assert.equal(status.pending_count, 2); assert.equal(status.accepted_count, 10); assert.equal(status.total_count, 12); assert.ok(!JSON.stringify(status).includes('payload')); assert.ok(!JSON.stringify(status).includes('Hello'));
});

test('inactive or changed bot binding cannot persist or deliver an update', async t => {
  const disabled = await fixture(t, { disabled: true }); await invoke(disabled, 'initialize'); assert.equal((await intake(disabled, update())).ok, false); assert.equal(count(disabled), 0);
  const f = await fixture(t); await invoke(f, 'initialize'); f.api.getMe = async () => ({ id: 2, is_bot: true });
  assert.equal((await intake(f, update())).ok, false); assert.equal(count(f), 0); assert.equal(f.deliveries.length, 0);
});

test('actual SDK entrypoints resolve invocation crypto after module evaluation without Node or text codecs', async t => {
  const f = await fixture(t); const context = vm.createContext({}); const sdk = new vm.SyntheticModule(['db', 'api', 'fetch'], function () { this.setExport('db', f.db); this.setExport('api', f.api); this.setExport('fetch', async () => ({ ok: true })); }, { context, identifier: 'sdk' });
  const modules = new Map([['sdk', sdk]]);
  async function load(key) {
    if (modules.has(key)) return modules.get(key);
    const loaded = new vm.SourceTextModule(readFileSync(new URL('../tgcloud/' + key + '.js', import.meta.url), 'utf8'), { context, identifier: key }); modules.set(key, loaded);
    return loaded;
  }
  const entry=async key=>{const m=await load(key);if(m.status==='unlinked')await m.link((specifier,importer)=>{if(specifier==='sdk')return sdk;assert.ok(specifier.startsWith('.')&&specifier.endsWith('.js'));return load(new URL(specifier,'file:///'+importer.identifier+'.js').pathname.slice(1,-3));});await m.evaluate();return m;};
  const management = await entry('endpoints/dotIngress'); const handler = await entry('handlers/message');
  assert.equal(vm.runInContext('typeof crypto+":"+typeof process+":"+typeof Buffer+":"+typeof TextEncoder+":"+typeof setTimeout', context), 'undefined:undefined:undefined:undefined:undefined');
  context.crypto = webcrypto;
  assert.equal((await management.namespace.default({ operation: 'initialize', args: { accept_after: cutoff } }, ctx)).ok, true);
  const value = update(10, { text: 'Привет 👀 \ud800' }); const result = await handler.namespace.default(value.message, { update: value }); assert.equal(result.ok, true);
  assert.equal(row(f).payload_sha256, createHash('sha256').update(JSON.stringify(value)).digest('hex'));
  for (const query of f.queries) { assert.ok(query.p && !Array.isArray(query.p)); assert.ok(!query.q.includes('?')); }
});

test('edit markers and business-origin fields cannot enter the owner inbox even under a message key', async t => {
  const f = await fixture(t); await invoke(f, 'initialize');
  for (const patch of [{ edit_date: 1792829701 }, { business_connection_id: '' }, { sender_business_bot: { id: 5, is_bot: true } }]) assert.equal((await intake(f, update(1, patch))).ok, false);
  assert.equal(count(f), 0); assert.equal(f.deliveries.length, 0);
});

test('a committed insert with an uncertain result remains pending and a later exact replay does not duplicate it', async t => {
  const f = await fixture(t, { noRelay: true }); await invoke(f, 'initialize'); const run = f.db.run; let failInsert = true;
  f.db.run = async (q, p) => { const result = await run(q, p); if (failInsert && q.startsWith('INSERT OR IGNORE INTO dot_bridge_inbox')) { failInsert = false; throw Error('commit result lost'); } return result; };
  const value = update(); assert.equal((await intake(f, value)).ok, false); assert.equal(row(f).state, 'pending');
  const stored = { ...row(f) }; const replay = await intake(f, value); assert.equal(replay.ok, true); assert.equal(replay.replayed, true); assert.equal(count(f), 1); assert.deepEqual({ ...row(f) }, stored);
});

test('concurrent exact duplicates share one durable inbox row and never acknowledge it themselves', async t => {
  const f = await fixture(t, { noRelay: true }); await invoke(f, 'initialize'); const value = update();
  const results = await Promise.all(Array.from({ length: 8 }, () => intake(f, value)));
  assert.ok(results.every(result => result.ok)); assert.equal(results.filter(result => result.replayed === false).length, 1); assert.equal(count(f), 1); assert.equal(row(f).state, 'pending');
});

test('the exact UTF-8 payload limit is inclusive and oversized metadata never truncates or writes', async t => {
  const f = await fixture(t, { noRelay: true }); await invoke(f, 'initialize'); const value = update(1, { context: '' });
  const overhead = Buffer.byteLength(JSON.stringify(value)); value.message.context = 'x'.repeat(65280 - overhead);
  assert.equal(Buffer.byteLength(JSON.stringify(value)), 65280); assert.equal((await intake(f, value)).ok, true); assert.equal(Buffer.byteLength(row(f).payload_json), 65280);
  assert.ok(Buffer.byteLength(JSON.stringify({ v: 1, issued_at: 1792829800, update: value })) <= 65536, 'the fixed relay envelope must fit the Receiver body bound');
  const oversize = update(2, { context: value.message.context + 'x' }); assert.equal(Buffer.byteLength(JSON.stringify(oversize)), 65281); assert.equal((await intake(f, oversize)).ok, false); assert.equal(count(f), 1);
});

test('initialization pins one trusted acceptance cutoff without altering existing owner binding or allowing later changes', async t => {
  const f = await fixture(t);
  for (const args of [{}, { accept_after: 0 }, { accept_after: -1 }, { accept_after: cutoff, owner_id: 'other' }, { accept_after: 1792829900 }]) assert.equal((await invoke(f, 'initialize', args)).ok, false);
  assert.equal((await invoke(f, 'initialize')).ok, true);
  assert.deepEqual({ ...f.sql.prepare('SELECT * FROM dot_bridge_ingress_control').get() }, { singleton: 1, ...binding, accept_after: cutoff, last_command_at: 0, last_command_date: 0, last_seen_command_date: 0 });
  assert.equal((await invoke(f, 'initialize', { accept_after: cutoff + 1 })).code, 'existing_ingress_control_mismatch');
  assert.equal(f.sql.prepare('SELECT accept_after FROM dot_bridge_ingress_control').get().accept_after, cutoff);
  const malformed = await fixture(t); malformed.sql.exec('CREATE TABLE dot_bridge_ingress_control(singleton INTEGER,accept_after INTEGER)');
  assert.equal((await invoke(malformed, 'initialize')).code, 'existing_schema_mismatch');
  assert.equal(malformed.sql.prepare("SELECT name FROM sqlite_master WHERE name='dot_bridge_inbox'").get(), undefined);
});

test('pre-cutoff messages are ignored without enqueue and future timestamps fail before writes', async t => {
  const f = await fixture(t); await invoke(f, 'initialize');
  const old = await intake(f, update(1, { date: cutoff - 1 })); assert.equal(old.ok, true); assert.equal(old.ignored, true); assert.equal(old.code, 'before_accept_after'); assert.equal(old.queued, false);
  assert.equal((await intake(f, update(2, { date: 1792829861 }))).code, 'future_message'); assert.equal(count(f), 0); assert.equal(f.deliveries.length, 0);
  assert.equal((await intake(f, update(3, { date: cutoff }))).ok, true); assert.equal((await intake(f, update(4, { date: 1792829860 }))).ok, true); assert.equal(count(f), 2);
});

test('hash-bound terminal rejection clears poison rows from peek without inventing acceptance or losing audit state', async t => {
  const f = await fixture(t); await invoke(f, 'initialize'); await intake(f, update(1)); await intake(f, update(2));
  const peek = await invoke(f, 'peek'); const items = peek.items.map(({ update_id, payload_sha256 }) => ({ update_id, payload_sha256, reason: 'unsupported_update' }));
  for (const args of [{ items: [] }, { items: [items[0], items[0]] }, { items: [{ ...items[0], payload_sha256: '0'.repeat(64) }] }, { items: [{ ...items[0], reason: 'arbitrary detail' }] }, { items: [items[0]], sql: 'DELETE' }]) assert.equal((await invoke(f, 'reject', args)).ok, false);
  assert.equal((await invoke(f, 'reject', { items })).rejected_count, 2); assert.equal((await invoke(f, 'reject', { items })).rejected_count, 2);
  assert.deepEqual((await invoke(f, 'peek')).items, []); const stored = row(f); assert.equal(stored.state, 'rejected'); assert.equal(stored.accepted_at, null); assert.equal(stored.rejection_reason, 'unsupported_update'); assert.equal(stored.rejected_at, 1792829800000);
  assert.equal((await invoke(f, 'acknowledge', { items: items.map(({ update_id, payload_sha256 }) => ({ update_id, payload_sha256 })) })).ok, false);
  assert.equal((await invoke(f, 'reject', { items: [{ ...items[0], reason: 'payload_conflict' }] })).ok, false);
  const deliveryCount = f.deliveries.length; const replay = await intake(f, update(1)); assert.equal(replay.ok, true); assert.equal(replay.queued, false); assert.equal(replay.rejected, true); assert.equal(f.deliveries.length, deliveryCount);
  const status = await invoke(f, 'status'); assert.equal(status.rejected_count, 2); assert.equal(status.pending_count, 0); assert.equal(status.accepted_count, 0); assert.equal(status.total_count, 2);
});

test('a rejection batch cannot mutate an accepted row or partially reject valid rows when another pair mismatches', async t => {
  const f = await fixture(t); await invoke(f, 'initialize'); await intake(f, update(1)); await intake(f, update(2)); const entries = (await invoke(f, 'peek')).items;
  const pair = entry => ({ update_id: entry.update_id, payload_sha256: entry.payload_sha256 });
  await invoke(f, 'acknowledge', { items: [pair(entries[0])] });
  assert.equal((await invoke(f, 'reject', { items: entries.map(entry => ({ ...pair(entry), reason: 'unsupported_update' })) })).ok, false);
  const states = f.sql.prepare('SELECT state FROM dot_bridge_inbox ORDER BY update_id').all().map(r => r.state); assert.deepEqual(states, ['accepted', 'pending']);
});

test('ordinary legacy owner ingress rejects deferred guest ephemeral and direct-message contexts before storage',async t=>{
 const f=await fixture(t);await invoke(f,'initialize');
 for(const key of ['guest_query_id','receiver_user','ephemeral_message_id','direct_messages_topic'])for(const value of [null,false,'id'])assert.equal((await intake(f,update(801,{[key]:value}))).ok,false,key);
 assert.equal(count(f),0);assert.equal(f.deliveries.length,0);
});

test('owner status consumes the direct command once and shares a durable rate limit with drain', async t => {
  const f = await fixture(t); await invoke(f, 'initialize');
  let clock = 1792829800000, drains = 0;
  const replies = [];
  f.api.sendMessage = async input => { replies.push(input); return { message_id: 1, chat: { id: binding.chat_id } }; };
  f.handler = implementation.createIngressHandler({ db: f.db, api: f.api, now: () => clock,
    drainPending: async () => { drains++; return { ok: true, accepted_count: 0 }; } });
  const status = update(32, { text: '/status' }), drain = update(33, { text: '/drain', date: status.message.date + 10 });
  for (const patch of [{ forward_origin: {} }, { forward_date: cutoff }, { via_bot: {} }, { quote: {} }, { reply_to_message: {} }, { external_reply: {} }]) {
    assert.equal((await intake(f, update(1, { text: '/drain', ...patch }))).ignored, true);
  }
  assert.equal((await intake(f, update(1, { text: '/drain', from: { id: 999, is_bot: false } }))).ok, false);
  assert.equal((await intake(f, update(1, { text: '/drain', chat: { id: 999, type: 'private' } }))).ok, false);
  assert.equal(drains, 0);
  const concurrent = await Promise.all([intake(f, status), intake(f, status)]);
  assert.equal(concurrent.filter(result => result.ignored).length, 1);
  assert.deepEqual(replies, [{ chat_id: binding.chat_id, text: 'В очереди: 0. Заблокировано: 0.' }]);
  assert.equal((await intake(f, drain)).ignored, true);
  assert.equal(drains, 0);
  clock += 10000;
  assert.equal((await intake(f, drain)).ignored, true, 'late replay of a throttled command stays consumed');
  assert.equal((await intake(f, status)).ignored, true);
  assert.equal((await intake(f, update(34, { text: '/drain', date: drain.message.date + 1 }))).ok, true);
  assert.equal((await intake(f, drain)).ignored, true);
  assert.equal(count(f), 0);
  assert.equal(drains, 1);
  assert.equal(replies.length, 2);
});

test('first durable legacy admission marks queued once, before relay, even on lost reaction ACK', async t => {
  const f = await fixture(t); await invoke(f, 'initialize');
  const reactions = [];
  f.api.setMessageReaction = async input => {
    assert.equal(row(f).state, 'pending');
    assert.equal(f.deliveries.length, 0);
    reactions.push(input);
    throw Error('uncertain reaction result');
  };
  const message = update();
  assert.equal((await intake(f, message)).ok, true);
  assert.equal((await intake(f, message)).replayed, true);
  assert.deepEqual(reactions, [{ chat_id: binding.chat_id, message_id: message.message.message_id,
    reaction: [{ type: 'emoji', emoji: '⚡' }], is_big: false }]);
  assert.equal(f.deliveries.length, 2);
});

test('a late pairing command cannot become a new question or consume the help interval',async t=>{
 const f=await fixture(t);
 await invoke(f,'initialize');
 for(const [idx,text] of ['/start tg2dot_'+'a'.repeat(48),'dot-probe '+'b'.repeat(36)].entries()){
  const result=await intake(f,update(idx+1,{text}));
  assert.equal(result.ignored,true);
  assert.equal(result.queued,false);
 }
 assert.equal(count(f),0);
 assert.equal(f.deliveries.length,0);
 assert.equal(f.sql.prepare('SELECT last_seen_command_date FROM dot_bridge_ingress_control').get().last_seen_command_date,0);
 await intake(f,update(4,{text:'Как работает /start tg2dot_'+'a'.repeat(48)+'?'}));
 assert.equal(count(f),1);
});
