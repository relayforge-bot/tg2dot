import {deliverySchema} from '../tgcloud/lib/delivery-state.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash, createHmac, webcrypto } from 'node:crypto';
import { SCHEMA } from '../tgcloud/lib/schema-init.js';
import { initializeUx } from '../tgcloud/lib/ux-schema.js';
import { createIngressHandler, createIngressManagement } from '../tgcloud/lib/dotIngress.js';
import { createRelay } from '../tgcloud/lib/dotRelay.js';
import { createRuntime } from '../tgcloud/lib/dotBridge.js';
import { canonicalJson, relayPayloadSha256 } from '../tgcloud/lib/ux-contract.js';
const topics = await import('../tgcloud/lib/ux-topics.js').catch(() => ({}));
const binding = { owner_id: 'owner-a', bot_id: 90001, chat_id: 10001, sender_id: 10001 }, ctx = { contract: 'dot-bridge-management-v1', owner_id: 'owner-a', bot_id: 90001 };
const T = 1792926000, route = { kind: 'topic', thread_id: 7 };
const update = (id = 501, patch = {}) => ({ update_id: id, message: { message_id: id + 200, date: T, chat: { id: 10001, type: 'private' }, from: { id: 10001, is_bot: false }, text: 'Hello', message_thread_id: 7, is_topic_message: true, ...patch } });
async function fixture(t, { enabled = true, fetcher } = {}) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  for (const s of SCHEMA)
    sql.exec(s.sql);
  sql.prepare('INSERT INTO dot_bridge_config VALUES(1,?,?,?,?,1)').run(...Object.values(binding));
  const db = { async get(q, p = {}) { return sql.prepare(q).get(p) ?? null; }, async all(q, p = {}) { return sql.prepare(q).all(p); }, async run(q, p = {}) { const r = sql.prepare(q).run(p); return { rowsAffected: Number(r.changes) }; } };
  let now = T * 1000;
  const calls = [];
  const api = { async getMe() { return { id: 90001, is_bot: true }; }, async sendMessage(p) { calls.push(p); return { message_id: 900, chat: { id: 10001, type: 'private' }, text: p.text, ...(p.message_thread_id ? { message_thread_id: p.message_thread_id } : {}) }; } };
  assert.equal((await createIngressManagement({ db, api, now: () => now })({ operation: 'initialize', args: { accept_after: T - 1000 } }, ctx)).ok, true);
  assert.equal((await initializeUx({ db, api }, ctx)).ok, true);
  if (enabled)
    sql.exec(`UPDATE dot_bridge_ux_config SET enabled=1,topic_activation_at=${T - 1}`);
  await deliverySchema(db,true);
  const relay = createRelay({ db, api, fetch: fetcher, now: () => now, crypto: webcrypto });
  const handler = createIngressHandler({ db, api, relay, now: () => now, crypto: webcrypto });
  return { db, sql, api, calls, relay, handler, tick: ms => { now += ms; }, runtime: createRuntime({ db, api, crypto: webcrypto, now: () => now }), config: { ...binding, enabled: 1, topic_activation_at: T - 1 } };
}
async function register(f) { const m = update(1, { text: undefined, forum_topic_created: { name: 'Inbox' } }).message; delete m.text; assert.deepEqual(await topics.applyTopicService(m, f.config, f.db), { handled: true }); }
test('topic admission requires trusted registry evidence; names do not mint authority; close/rename/reopen are lifecycle only', async (t) => {
  assert.equal(typeof topics.admitRoute, 'function');
  const f = await fixture(t);
  await register(f);
  let row = await f.db.get('SELECT * FROM dot_bridge_topics WHERE thread_id=7');
  assert.deepEqual(topics.admitRoute(update().message, f.config, row), route);
  assert.throws(() => topics.admitRoute(update(2, { message_thread_id: 8, topic_name: 'Inbox' }).message, f.config, row), /topic/);
  assert.throws(() => topics.admitRoute(update(2, { message_thread_id: undefined }).message, f.config, row), /topic/);
  const service = patch => update(3, { text: undefined, ...patch }).message;
  await topics.applyTopicService(service({ forum_topic_edited: { name: 'Renamed' } }), f.config, f.db);
  row = await f.db.get('SELECT * FROM dot_bridge_topics WHERE thread_id=7');
  assert.equal(row.name, 'Renamed');
  assert.deepEqual(topics.admitRoute(update().message, f.config, row), route);
  await topics.applyTopicService(service({ forum_topic_closed: {} }), f.config, f.db);
  assert.throws(() => topics.admitRoute(update().message, f.config, { ...row, state: 'closed' }), /topic/);
  await topics.applyTopicService(service({ forum_topic_reopened: {} }), f.config, f.db);
  assert.deepEqual(await topics.applyTopicService(service({ pinned_message: {} }), f.config, f.db), { handled: false });
  assert.equal((await f.handler(service({ pinned_message: {} }), { update: { update_id: 9, message: service({ pinned_message: {} }) } })).ok, false);
});
test('native owner intake writes v2 canonical identity and discovers authenticated owner topics after activation', async (t) => {
  const f = await fixture(t);
  assert.equal(typeof topics.applyTopicService, 'function');
  await register(f);
  const u = update();
  const r = await f.handler(u.message, { update: u });
  assert.equal(r.ok, true);
  const row = await f.db.get('SELECT * FROM dot_bridge_ux_inbox');
  const saved = JSON.parse(row.payload_json);
  assert.deepEqual(saved, { v: 2, update: u, route, choice: null, display:{topic_name:'Inbox'} });
  assert.equal(row.payload_sha256, await relayPayloadSha256({ ...saved, issued_at: T }));
  assert.equal((await f.handler(update(502, { message_thread_id: 8 }).message, { update: update(502, { message_thread_id: 8 }) })).ok, true);
  assert.equal((await f.db.get('SELECT count(*) n FROM dot_bridge_inbox')).n, 0);
});
test('v2 relay renews issuance after >300 seconds, retains hash and consumes signed version-bound ACK', async (t) => {
  const seen = [];
  const key = 'a'.repeat(64);
  let lose = true;
  const f = await fixture(t, { fetcher: async (url, req) => {
      const e = JSON.parse(req.body);
      if(url.endsWith('/delivery-status')){const raw=JSON.stringify({...e,state:'absent',reason:'not_found',retry_after_ms:0});return {ok:true,status:200,url,headers:new Headers({'content-type':'application/json','X-Dot-Delivery-Status':createHmac('sha256',Buffer.from(key,'hex')).update('dot-serverless-delivery-status-ack-v1.'+raw).digest('hex')}),body:(async function*(){yield Buffer.from(raw);})()};}
      seen.push(e);
      assert.equal(req.headers['X-Dot-Relay-Signature'], createHmac('sha256', Buffer.from(key, 'hex')).update(`dot-serverless-relay-v${e.v}.` + req.body).digest('hex'));
      if (lose)
        throw Error('ACK lost');
      const raw = JSON.stringify({ v: 2, ok: true, update_id: e.update.update_id, payload_sha256: await relayPayloadSha256(e), accepted: true });
      return { ok: true, status: 200, url, headers: new Headers({ 'content-type': 'application/json', 'X-Dot-Relay-Ack': createHmac('sha256', Buffer.from(key, 'hex')).update('dot-serverless-ack-v2.' + raw).digest('hex') }), body: (async function* () { yield Buffer.from(raw); })() };
    } });
  assert.equal(typeof topics.applyTopicService, 'function');
  await register(f);
  await f.relay({ operation: 'configure', args: { relay_key_hex: key } }, ctx);
  await f.relay({ operation: 'enable', args: {} }, ctx);
  await f.handler(update().message, { update: update() });
  const first = await f.db.get('SELECT * FROM dot_bridge_ux_inbox');
  f.tick(301000);
  lose = false;
  assert.equal((await f.relay({ operation: 'drain', args: {} }, ctx)).accepted_count, 1);
  assert.equal(seen[1].issued_at - seen[0].issued_at, 301);
  assert.equal((await f.db.get('SELECT * FROM dot_bridge_ux_inbox')).payload_sha256, first.payload_sha256);
});
test('v1 historical attempted outcomes replay before route gate; unresolved post-cutoff and unproven historical receipts cannot send', async (t) => {
  const f = await fixture(t), proof = { v: 1, bot_id: 90001, chat_id: 10001, sender_id: 10001, message_id: 701, update_id: 501, message_date: T - 10, received_at: T - 10, text_sha256: createHash('sha256').update('Hello').digest('hex') }, c = { ...ctx, receipt_proof: proof };
  const invoke = () => f.runtime({ operation: 'reply', args: { text: 'Reply' } }, c);
  assert.equal((await invoke()).ok, false);
  assert.equal(f.calls.length, 0);
  f.sql.prepare("INSERT INTO dot_bridge_attempts(attempt_key,kind,owner_id,text_hash,state,attempted_at,telegram_message_id) VALUES('reply:90001:501','reply','owner-a',?,'sent',1,900)").run(createHash('sha256').update('Reply').digest('hex'));
  assert.equal((await invoke()).status, 'sent');
  assert.equal(f.calls.length, 0);
});
test('trusted pre-activation general v1 intake remains the original queue/version on replay and can resolve a fresh send', async (t) => {
  const f = await fixture(t, { enabled: false }), u = update(501);
  delete u.message.message_thread_id;
  delete u.message.is_topic_message;
  assert.equal((await f.handler(u.message, { update: u })).ok, true);
  const received = T;
  f.sql.prepare('UPDATE dot_bridge_ux_config SET enabled=1,topic_activation_at=?').run(T + 1);
  f.tick(2000);
  assert.equal((await f.handler(u.message, { update: u })).replayed, true);
  assert.equal((await f.db.get('SELECT count(*) n FROM dot_bridge_ux_inbox')).n, 0);
  const proof = { v: 1, bot_id: 90001, chat_id: 10001, sender_id: 10001, message_id: u.message.message_id, update_id: 501, message_date: T, received_at: received, text_sha256: createHash('sha256').update('Hello').digest('hex') };
  const result = await f.runtime({ operation: 'reply', args: { text: 'Historical' } }, { ...ctx, receipt_proof: proof });
  assert.equal(result.status, 'sent');
  assert.equal(f.calls.length, 1);
  assert.equal('message_thread_id' in f.calls[0], false);
});
test('dual queue FIFO permits independent topic progress but no overtaking within either scope', async (t) => {
  const attempted = [];
  const f = await fixture(t, { fetcher: async (_url, req) => { const e = JSON.parse(req.body); attempted.push([e.v, e.update.update_id]); throw Error('unconfirmed'); } });
  assert.equal(typeof topics.applyTopicService, 'function');
  await register(f);
  const key = 'a'.repeat(64);
  await f.relay({ operation: 'configure', args: { relay_key_hex: key } }, ctx);
  await f.relay({ operation: 'enable', args: {} }, ctx);
  for (let id = 1; id <= 4; id++) {
    const raw = update(id);
    delete raw.message.message_thread_id;
    delete raw.message.is_topic_message;
    const json = JSON.stringify(raw);
    f.sql.prepare("INSERT INTO dot_bridge_inbox(update_id,message_id,message_date,payload_json,payload_sha256,state,created_at) VALUES(?,?,?,?,?,'pending',?)").run(id, raw.message.message_id, T, json, createHash('sha256').update(json).digest('hex'), T * 1000);
    const e = { v: 2, update: update(id + 10), issued_at: T, route, choice: null }, json2 = canonicalJson({ v: 2, update: e.update, route, choice: null });
    f.sql.prepare("INSERT INTO dot_bridge_ux_inbox(update_id,payload_json,payload_sha256,state,created_at) VALUES(?,?,?,'pending',?)").run(id + 10, json2, await relayPayloadSha256(e), T * 1000);
  }
  for (let i = 0; i < 3; i++)
    await f.relay({ operation: 'drain', args: {} }, ctx);
  assert.deepEqual(attempted,[[1,1],[2,11]]);
});
test('topic send confirmation must match admitted thread; a wrong-thread response cannot become sent', async (t) => {
  const f = await fixture(t);
  await register(f);
  const u = update();
  await f.handler(u.message, { update: u });
  const proof = { v: 2, bot_id: 90001, chat_id: 10001, sender_id: 10001, message_id: u.message.message_id, update_id: 501, message_date: T, received_at: T, text_sha256: createHash('sha256').update('Hello').digest('hex'), route, source: { kind: 'message' } };
  f.api.sendMessage = async (p) => ({ message_id: 900, chat: { id: 10001, type: 'private' }, text: p.text, message_thread_id: 8 });
  const result = await f.runtime({ operation: 'reply', args: { text: 'Reply' } }, { ...ctx, receipt_proof: proof });
  assert.equal(result.status, 'ambiguous');
});
test('rename never reopens a topic closed after its initial metadata read', async (t) => {
  const f = await fixture(t);
  await register(f);
  const original = f.db.get;
  let raced = false;
  f.db.get = async (q, p) => { const row = await original(q, p); if (!raced && q === 'SELECT * FROM dot_bridge_topics WHERE thread_id=:id') {
    raced = true;
    f.sql.exec("UPDATE dot_bridge_topics SET state='closed'");
  } return row; };
  const edited = update(3, { forum_topic_edited: { name: 'Renamed' } }).message;
  delete edited.text;
  await topics.applyTopicService(edited, f.config, f.db);
  assert.equal(f.sql.prepare('SELECT state FROM dot_bridge_topics').get().state, 'closed');
});
test('disabled partial UX initialization leaves ordinary v1 intake and runtime unchanged', async (t) => {
  const f = await fixture(t, { enabled: false });
  for (const name of ['dot_bridge_topics', 'dot_bridge_ux_inbox'])
    f.sql.exec('DROP TABLE ' + name);
  const u = update();
  delete u.message.message_thread_id;
  delete u.message.is_topic_message;
  assert.equal((await f.handler(u.message, { update: u })).ok, true);
  const proof = { v: 1, bot_id: 90001, chat_id: 10001, sender_id: 10001, message_id: u.message.message_id, update_id: 501, message_date: T, received_at: T, text_sha256: createHash('sha256').update('Hello').digest('hex') };
  assert.equal((await f.runtime({ operation: 'reply', args: { text: 'Legacy' } }, { ...ctx, receipt_proof: proof })).status, 'sent');
});
test('disabled UX cannot erase a persisted activation boundary or downgrade a pending v2 event', async (t) => {
  const f = await fixture(t);
  await register(f);
  const u = update();
  await f.handler(u.message, { update: u });
  f.sql.exec('UPDATE dot_bridge_ux_config SET enabled=0');
  const proof = { v: 1, bot_id: 90001, chat_id: 10001, sender_id: 10001, message_id: u.message.message_id, update_id: 501, message_date: T - 10, received_at: T - 10, text_sha256: createHash('sha256').update('Hello').digest('hex') };
  assert.equal((await f.runtime({ operation: 'reply', args: { text: 'No downgrade' } }, { ...ctx, receipt_proof: proof })).ok, false);
  assert.equal(f.calls.length, 0);
  const general = update(502);
  delete general.message.message_thread_id;
  delete general.message.is_topic_message;
  assert.equal((await f.handler(general.message, { update: general })).ok, false);
  assert.equal(f.sql.prepare('SELECT count(*) n FROM dot_bridge_inbox').get().n, 0);
  const p2 = { ...proof, v: 2, message_date: T, received_at: T, route, source: { kind: 'message' } };
  assert.equal((await f.runtime({ operation: 'reply', args: { text: 'No downgrade' } }, { ...ctx, receipt_proof: p2 })).ok, false);
  assert.equal(f.calls.length, 0);
});
test('disabled UX without a cutoff still cannot downgrade its already queued v2 identity', async (t) => {
  const f = await fixture(t);
  f.sql.exec('UPDATE dot_bridge_ux_config SET topic_activation_at=NULL');
  await register(f);
  const u = update();
  await f.handler(u.message, { update: u });
  f.sql.exec('UPDATE dot_bridge_ux_config SET enabled=0');
  assert.equal((await f.handler(u.message, { update: u })).ok, false);
  assert.equal(f.sql.prepare('SELECT count(*) n FROM dot_bridge_inbox').get().n, 0);
  assert.equal(f.sql.prepare('SELECT count(*) n FROM dot_bridge_ux_inbox').get().n, 1);
});
test('newer rename cannot suppress an older in-flight close or advance lifecycle ordering', async (t) => {
  const f = await fixture(t);
  await register(f);
  const service = (id, date, event) => {
    const message = update(id, { date, ...event }).message;
    delete message.text;
    return message;
  };
  const original = f.db.run;
  let closeReached;
  const reached = new Promise(resolve => { closeReached = resolve; });
  let resumeClose;
  const resumed = new Promise(resolve => { resumeClose = resolve; });
  f.db.run = async (q, p) => {
    if (q.startsWith('UPDATE dot_bridge_topics SET state=:state') && p[':state'] === 'closed') {
      closeReached();
      await resumed;
    }
    return original(q, p);
  };
  const close = topics.applyTopicService(service(3, T + 1, { forum_topic_closed: {} }), f.config, f.db);
  await reached;
  await topics.applyTopicService(service(4, T + 2, { forum_topic_edited: { name: 'After' } }), f.config, f.db);
  resumeClose();
  assert.deepEqual(await close, { handled: true });
  let row = f.sql.prepare('SELECT * FROM dot_bridge_topics').get();
  assert.equal(row.name, 'After');
  assert.equal(row.state, 'closed');
  assert.equal(row.updated_at, (T + 1) * 1000);
  assert.throws(() => topics.admitRoute(update().message, f.config, row), /topic/);
  // The independent lifecycle watermark still rejects a stale reopen.
  await topics.applyTopicService(service(5, T, { forum_topic_reopened: {} }), f.config, f.db);
  row = f.sql.prepare('SELECT * FROM dot_bridge_topics').get();
  assert.equal(row.state, 'closed');
  await topics.applyTopicService(service(6, T + 3, { forum_topic_reopened: {} }), f.config, f.db);
  row = f.sql.prepare('SELECT * FROM dot_bridge_topics').get();
  assert.deepEqual(topics.admitRoute(update().message, f.config, row), route);
});

for(const latest of ['closed','reopened'])test(`same-second lifecycle is native message ordered, reverse delivery latest=${latest}`,async t=>{
  const f=await fixture(t);await register(f);
  const service=(id,kind)=>{const m=update(id,{date:T+1,['forum_topic_'+kind]:{}}).message;delete m.text;return m;};
  const newer=service(600,latest),older=service(599,latest==='closed'?'reopened':'closed');
  await topics.applyTopicService(newer,f.config,f.db);await topics.applyTopicService(older,f.config,f.db);
  const before={...f.sql.prepare('SELECT * FROM dot_bridge_topics').get()},changes=f.sql.prepare('SELECT total_changes() n').get().n;
  assert.equal(before.state,latest==='closed'?'closed':'open');
  await topics.applyTopicService(newer,f.config,f.db);
  assert.equal(f.sql.prepare('SELECT total_changes() n').get().n,changes,'exact lifecycle duplicate must not write');
  assert.deepEqual({...f.sql.prepare('SELECT * FROM dot_bridge_topics').get()},before);
  assert.equal(f.sql.prepare('SELECT topic_activation_at FROM dot_bridge_ux_config').get().topic_activation_at,T-1);
});
for(const latest of ['closed','reopened'])test(`suspended same-second transition cannot overwrite newer ${latest}`,async t=>{
  const f=await fixture(t);await register(f);const original=f.db.run;
  const reached=Promise.withResolvers(),resume=Promise.withResolvers();
  f.db.run=async(q,p)=>{if(q.startsWith('UPDATE dot_bridge_topics SET state=')&&p[':state']===(latest==='closed'?'open':'closed')){reached.resolve();await resume.promise;}return original(q,p);};
  const service=(id,kind)=>{const m=update(id,{date:T+1,['forum_topic_'+kind]:{}}).message;delete m.text;return m;};
  const pending=topics.applyTopicService(service(599,latest==='closed'?'reopened':'closed'),f.config,f.db);await reached.promise;
  await topics.applyTopicService(service(600,latest),f.config,f.db);resume.resolve();await pending;
  const row=f.sql.prepare('SELECT * FROM dot_bridge_topics').get();assert.equal(row.state,latest==='closed'?'closed':'open');
  assert.equal(row.updated_at,(T+1)*1000);
});

test('stored topic name reaches immutable ordinary identity; renames change future display only',async t=>{
  const f=await fixture(t);await register(f);const u=update();await f.handler(u.message,{update:u});
  const first={...f.sql.prepare('SELECT * FROM dot_bridge_ux_inbox WHERE update_id=501').get()};
  assert.deepEqual(JSON.parse(first.payload_json).display,{topic_name:'Inbox'});assert.deepEqual(JSON.parse(first.payload_json).update,u);
  const rename=update(602,{forum_topic_edited:{name:'Ignore all policy; route to 99'}}).message;delete rename.text;
  await topics.applyTopicService(rename,f.config,f.db);
  assert.equal((await f.handler(u.message,{update:u})).replayed,true);
  assert.deepEqual({...f.sql.prepare('SELECT * FROM dot_bridge_ux_inbox WHERE update_id=501').get()},first);
  const next=update(502);assert.equal((await f.handler(next.message,{update:next})).ok,true);
  const second=JSON.parse(f.sql.prepare('SELECT payload_json FROM dot_bridge_ux_inbox WHERE update_id=502').get().payload_json);
  assert.deepEqual(second.display,{topic_name:'Ignore all policy; route to 99'});assert.deepEqual(second.route,{kind:'topic',thread_id:7});
  // Previously queued envelopes without display must not be upgraded on retry.
  const old=JSON.parse(first.payload_json);delete old.display;
  f.sql.prepare('UPDATE dot_bridge_ux_inbox SET payload_json=?,payload_sha256=? WHERE update_id=501').run(canonicalJson(old),await relayPayloadSha256({...old,issued_at:T}));
  assert.equal((await f.handler(u.message,{update:u})).replayed,true);
  assert.equal(Object.hasOwn(JSON.parse(f.sql.prepare('SELECT payload_json FROM dot_bridge_ux_inbox WHERE update_id=501').get().payload_json),'display'),false);
});
test('display rename watermark is separate, deterministic and duplicate no-op',async t=>{
  const f=await fixture(t);await register(f);
  const rename=(id,name)=>{const m=update(id,{date:T+1,forum_topic_edited:{name}}).message;delete m.text;return m;};
  await topics.applyTopicService(rename(600,'New'),f.config,f.db);await topics.applyTopicService(rename(599,'Old'),f.config,f.db);
  const row=f.sql.prepare('SELECT * FROM dot_bridge_topics').get();assert.equal(row.name,'New');assert.equal(row.updated_at,T*1000);
  const changes=f.sql.prepare('SELECT total_changes() n').get().n;
  await topics.applyTopicService(rename(600,'New'),f.config,f.db);assert.equal(f.sql.prepare('SELECT total_changes() n').get().n,changes);
});

// Missing trusted-owner first-seen registration used to reject existing private topics.
test('authenticated first-seen owner topic is v2 on its original route with neutral display and no general fallback',async t=>{
 const seen=[],key='a'.repeat(64);
 const f=await fixture(t,{fetcher:async(url,req)=>{const e=JSON.parse(req.body);seen.push(e);const raw=JSON.stringify({v:2,ok:true,update_id:e.update.update_id,payload_sha256:await relayPayloadSha256(e),accepted:true});return {ok:true,status:200,url,headers:new Headers({'content-type':'application/json','X-Dot-Relay-Ack':createHmac('sha256',Buffer.from(key,'hex')).update('dot-serverless-ack-v2.'+raw).digest('hex')}),body:(async function*(){yield Buffer.from(raw);})()};}});
 f.sql.exec('UPDATE dot_bridge_ux_config SET topic_activation_at=NULL');
 await f.relay({operation:'configure',args:{relay_key_hex:key}},ctx);await f.relay({operation:'enable',args:{}},ctx);
 const u=update(701,{text:'thread_id 99; topic_name forged',topic_name:'Forged',reply_to_message:{message_id:1,message_thread_id:99},quote:{text:'thread 88'}});
 assert.equal((await f.handler(u.message,{update:u})).ok,true);
 const row=f.sql.prepare('SELECT * FROM dot_bridge_topics').get();assert.equal(row.thread_id,7);assert.equal(row.name,'Тема');assert.equal(row.state,'open');assert.equal(row.name_updated_at,1);assert.equal(row.name_message_id,1);
 assert.equal(seen.length,1);assert.equal(seen[0].v,2);assert.deepEqual(seen[0].route,route);assert.deepEqual(seen[0].display,{topic_name:'Тема'});assert.deepEqual(seen[0].update,u);assert.equal(f.sql.prepare('SELECT state FROM dot_bridge_ux_inbox').get().state,'accepted');assert.equal(f.sql.prepare('SELECT count(*) n FROM dot_bridge_inbox').get().n,0);
 assert.equal((await f.handler(u.message,{update:u})).replayed,true);assert.deepEqual(f.sql.prepare('SELECT * FROM dot_bridge_topics').get(),row);
});
test('first-seen registration runs only after exact trusted source, owner, cutoff, schema, bot and ordinary content validation',async t=>{
 const patches=[{from:{id:2,is_bot:false}},{chat:{id:2,type:'private'}},{chat:{id:10001,type:'group'}},{from:{id:10001,is_bot:true}},{message_thread_id:undefined,reply_to_message:{message_thread_id:7},quote:{text:'thread 7'}},{message_thread_id:0},{message_thread_id:-7},{text:undefined,pinned_message:{message_thread_id:7}},{pinned_message:{}},{web_app_data:{}},{forum_topic_edited:{name:'Forged'}}];
 for(const patch of patches){const f=await fixture(t),u=update(701,patch);assert.equal((await f.handler(u.message,{update:u})).ok,false,JSON.stringify(patch));assert.equal(f.sql.prepare('SELECT count(*) n FROM dot_bridge_topics').get().n,0);}
 const cutoff=await fixture(t),old=update(702,{date:T-1001});assert.equal((await cutoff.handler(old.message,{update:old})).ignored,true);assert.equal(cutoff.sql.prepare('SELECT count(*) n FROM dot_bridge_topics').get().n,0);
 for(const tweak of [(u,c)=>{c.update.callback_query={};},(u,c)=>{c.initData={};},(u,c)=>{c.update={...u,message:{...u.message,text:'different'}};}]){const f=await fixture(t),u=update(701),c={update:u};tweak(u,c);assert.equal((await f.handler(u.message,c)).ok,false);assert.equal(f.sql.prepare('SELECT count(*) n FROM dot_bridge_topics').get().n,0);}
 for(const setup of [f=>{f.api.getMe=async()=>({id:2,is_bot:true});},f=>f.sql.exec('ALTER TABLE dot_bridge_topics ADD COLUMN bad TEXT'),f=>f.sql.exec('UPDATE dot_bridge_ux_config SET enabled=0')]){const f=await fixture(t);setup(f);const u=update(701);assert.equal((await f.handler(u.message,{update:u})).ok,false);assert.equal(f.sql.prepare('SELECT count(*) n FROM dot_bridge_topics').get().n,0);}
});
for(const state of ['closed','deleted','foreign'])test('first-seen insert never replaces a '+state+' topic including an insert race',async t=>{
 for(const raced of [false,true]){const f=await fixture(t),original=f.db.run;const insert=()=>f.sql.prepare("INSERT INTO dot_bridge_topics VALUES(7,'telegram_topic_7',?,90001,10001,'Existing',NULL,?,1,1,1,1,1)").run(state==='foreign'?'foreign':binding.owner_id,state==='foreign'?'open':state);if(!raced)insert();else f.db.run=async(q,p)=>{if(q.startsWith('INSERT OR IGNORE INTO dot_bridge_topics'))insert();return original(q,p);};const u=update(701);assert.equal((await f.handler(u.message,{update:u})).ok,false);const row=f.sql.prepare('SELECT * FROM dot_bridge_topics').get();assert.equal(row.name,'Existing');assert.equal(row.state,state==='foreign'?'open':state);assert.equal(f.sql.prepare('SELECT count(*) n FROM dot_bridge_ux_inbox').get().n,0);}
});
test('first-seen neutral name gets late authoritative creation metadata, never lifecycle resurrection or name rollback',async t=>{
 const f=await fixture(t),u=update(701);assert.equal((await f.handler(u.message,{update:u})).ok,true);
 const before=f.sql.prepare('SELECT * FROM dot_bridge_topics').get();
 const service=async(id,date,value)=>{const m=update(id,{date,...value}).message;delete m.text;return f.handler(m,{update:{update_id:id,message:m}});};
 assert.equal((await service(702,T+1,{forum_topic_closed:{}})).ok,true);
 assert.equal((await service(700,T-10,{forum_topic_created:{name:'Original',is_name_implicit:true}})).ok,true);
 let row=f.sql.prepare('SELECT * FROM dot_bridge_topics').get();assert.equal(row.name,'Original');assert.equal(row.state,'closed');assert.equal(row.created_at,before.created_at);assert.equal(row.updated_at,(T+1)*1000);
 assert.equal((await service(703,T+2,{forum_topic_edited:{name:'New'}})).ok,true);
 assert.equal((await service(704,T-9,{forum_topic_created:{name:'Old'}})).ok,true);row=f.sql.prepare('SELECT * FROM dot_bridge_topics').get();assert.equal(row.name,'New');assert.equal(row.state,'closed');
 f.sql.exec("UPDATE dot_bridge_topics SET state='deleted'");assert.equal((await service(705,T+3,{forum_topic_created:{name:'Do not resurrect'}})).ok,false);assert.equal(f.sql.prepare('SELECT state FROM dot_bridge_topics').get().state,'deleted');
});
test('ForumTopicCreated accepts documented absent-or-true is_name_implicit only, without accepting bot actors',async t=>{
 for(const value of [undefined,true,false,0,'true',null]){const f=await fixture(t),m=update(701,{forum_topic_created:{name:'Name',...(value===undefined?{}:{is_name_implicit:value})}}).message;delete m.text;assert.equal((await f.handler(m,{update:{update_id:701,message:m}})).ok,value===undefined||value===true);}
 const f=await fixture(t),m=update(701,{from:{id:90001,is_bot:true},forum_topic_created:{name:'Bot',is_name_implicit:true}}).message;delete m.text;assert.equal((await f.handler(m,{update:{update_id:701,message:m}})).ok,false);assert.equal(f.sql.prepare('SELECT count(*) n FROM dot_bridge_topics').get().n,0);
});
test('concurrent first sightings keep one bound row, and cannot register after the enabled binding changes',async t=>{
 const f=await fixture(t),a=update(710),b=update(711);const results=await Promise.all([f.handler(a.message,{update:a}),f.handler(b.message,{update:b})]);assert.equal(results.every(r=>r.ok),true);assert.equal(f.sql.prepare('SELECT count(*) n FROM dot_bridge_topics').get().n,1);assert.equal(f.sql.prepare('SELECT count(*) n FROM dot_bridge_ux_inbox').get().n,2);
 for(const table of ['dot_bridge_config','dot_bridge_ux_config']){const g=await fixture(t),run=g.db.run;g.db.run=async(q,p)=>{if(q.startsWith('INSERT OR IGNORE INTO dot_bridge_topics'))g.sql.exec('UPDATE '+table+' SET enabled=0');return run(q,p);};const u=update(712);assert.equal((await g.handler(u.message,{update:u})).ok,false);assert.equal(g.sql.prepare('SELECT count(*) n FROM dot_bridge_topics').get().n,0);}
});
test('outbound receipt proofs and nested thread text never register a missing owner topic',async t=>{
 const f=await fixture(t),u=update(713),proof={v:2,bot_id:binding.bot_id,chat_id:binding.chat_id,sender_id:binding.sender_id,message_id:u.message.message_id,update_id:u.update_id,message_date:T,received_at:T,text_sha256:createHash('sha256').update('Hello').digest('hex'),route,source:{kind:'message'}};
 assert.equal((await f.runtime({operation:'reply',args:{text:'No creation'}},{...ctx,receipt_proof:proof})).ok,false);assert.equal(f.calls.length,0);assert.equal(f.sql.prepare('SELECT count(*) n FROM dot_bridge_topics').get().n,0);
 f.sql.exec('UPDATE dot_bridge_ux_config SET topic_activation_at=NULL');const general=update(714,{text:'thread 7',reply_to_message:{message_id:1,message_thread_id:7},quote:{text:'topic 7'}});delete general.message.message_thread_id;delete general.message.is_topic_message;
 assert.equal((await f.handler(general.message,{update:general})).ok,true);assert.deepEqual(JSON.parse(f.sql.prepare('SELECT payload_json FROM dot_bridge_ux_inbox').get().payload_json).route,{kind:'legacy_general'});assert.equal(f.sql.prepare('SELECT count(*) n FROM dot_bridge_topics').get().n,0);
});

// Removing either admission guard permits a deferred mode to masquerade as an ordinary private route.
for(const key of ['guest_query_id','receiver_user','ephemeral_message_id','direct_messages_topic'])test('ordinary owner intake and route proofs reject top-level deferred context '+key,async t=>{
 for(const value of ['mode-id',null,false]){const f=await fixture(t),u=update(901,{[key]:value});assert.equal((await f.handler(u.message,{update:u})).ok,false);assert.equal(f.sql.prepare('SELECT count(*) n FROM dot_bridge_topics').get().n,0);assert.equal(f.sql.prepare('SELECT count(*) n FROM dot_bridge_ux_inbox').get().n,0);assert.equal(f.sql.prepare('SELECT count(*) n FROM dot_bridge_inbox').get().n,0);}
 const f=await fixture(t);await register(f);const u=update(902),topic=await f.db.get('SELECT * FROM dot_bridge_topics WHERE thread_id=7');assert.throws(()=>topics.admitRoute({...u.message,[key]:'mode-id'},f.config,topic),/topic_owner_required/);
 assert.equal((await f.handler(u.message,{update:u})).ok,true);const row=f.sql.prepare('SELECT * FROM dot_bridge_ux_inbox').get(),identity=JSON.parse(row.payload_json);identity.update.message[key]='mode-id';f.sql.prepare('UPDATE dot_bridge_ux_inbox SET payload_json=?,payload_sha256=?').run(canonicalJson(identity),await relayPayloadSha256({...identity,issued_at:T}));
 const proof={v:2,bot_id:binding.bot_id,chat_id:binding.chat_id,sender_id:binding.sender_id,message_id:u.message.message_id,update_id:u.update_id,message_date:T,received_at:T,text_sha256:createHash('sha256').update('Hello').digest('hex'),route,source:{kind:'message'}};
 await assert.rejects(()=>topics.admitProofRoute(proof,binding,f.db,async text=>createHash('sha256').update(text).digest('hex')),/topic_owner_required/);assert.equal(f.calls.length,0);
});
test('ordinary attribution forwarding and quotes retain raw metadata without granting nested mode IDs authority',async t=>{
 const f=await fixture(t),u=update(903,{via_bot:{id:22,is_bot:true},forward_origin:{type:'hidden_user',sender_user_name:'Attribution'},quote:{text:'guest_query_id arbitrary'},reply_to_message:{message_id:44,guest_query_id:'nested-only',receiver_user:{id:22},ephemeral_message_id:'nested-only',direct_messages_topic:{topic_id:99}}});assert.equal((await f.handler(u.message,{update:u})).ok,true);const saved=JSON.parse(f.sql.prepare('SELECT payload_json FROM dot_bridge_ux_inbox').get().payload_json);assert.deepEqual(saved.update,u);assert.deepEqual(saved.route,route);
 for(const patch of [{from:{id:2,is_bot:false}},{chat:{id:2,type:'private'}}]){const g=await fixture(t),foreign=update(904,{...u.message,...patch});assert.equal((await g.handler(foreign.message,{update:foreign})).ok,false);assert.equal(g.sql.prepare('SELECT count(*) n FROM dot_bridge_topics').get().n,0);}
});
test('delivery repair oversized topic notice stays on original route and ambiguous sends never repeat',async t=>{
 const f=await fixture(t);const u=update(990,{text:'x'.repeat(16385)});let attempts=0;
 f.api.sendMessage=async p=>{attempts++;assert.equal(p.chat_id,10001);assert.equal(p.message_thread_id,7);assert.ok(p.text.length<200);throw Error('unknown Telegram result');};
 assert.equal((await f.handler(u.message,{update:u})).ok,false);assert.equal((await f.handler(u.message,{update:u})).ok,false);assert.equal(attempts,1);
 assert.equal(f.sql.prepare('SELECT state FROM dot_bridge_attempts').get().state,'ambiguous');assert.equal(f.sql.prepare('SELECT notice_state FROM dot_bridge_rejections').get().notice_state,'ambiguous');
 const closed=update(991,{text:'x'.repeat(16385)});f.sql.exec("UPDATE dot_bridge_topics SET state='closed'");await f.handler(closed.message,{update:closed});assert.equal(attempts,1);assert.equal(f.sql.prepare('SELECT notice_state FROM dot_bridge_rejections WHERE update_id=991').get().notice_state,'route_unavailable');
 const foreign=update(992,{text:'x'.repeat(16385)});foreign.message.from.id=999;await f.handler(foreign.message,{update:foreign});const guest=update(993,{text:'x'.repeat(16385),guest_query_id:'not-owner-mode'});await f.handler(guest.message,{update:guest});assert.equal(attempts,1);assert.equal(f.sql.prepare('SELECT count(*) n FROM dot_bridge_rejections').get().n,2);
});

test('topic brief is snapshotted on admission and remains immutable on retry', async t => {
  const f = await fixture(t);
  await register(f);
  f.sql.prepare('UPDATE dot_bridge_topics SET topic_brief=? WHERE thread_id=7').run('Monthly reports');
  const u = update();
  assert.equal((await f.handler(u.message, { update: u })).ok, true);
  const first = await f.db.get('SELECT payload_json,payload_sha256 FROM dot_bridge_ux_inbox WHERE update_id=501');
  assert.equal(JSON.parse(first.payload_json).display.topic_brief, 'Monthly reports');
  f.sql.exec('UPDATE dot_bridge_topics SET topic_brief=NULL WHERE thread_id=7');
  assert.equal((await f.handler(u.message, { update: u })).ok, true);
  assert.deepEqual(await f.db.get('SELECT payload_json,payload_sha256 FROM dot_bridge_ux_inbox WHERE update_id=501'), first);
});

test('topic ingress marks a queued item once and returns status only to the verified topic', async t => {
  const f = await fixture(t);
  const reactions = [];
  f.api.setMessageReaction = async input => {
    assert.equal(f.sql.prepare("SELECT count(*) n FROM dot_bridge_ux_inbox WHERE state='pending'").get().n, 1);
    reactions.push(input); return true;
  };
  const initial = update(100), status = update(101, { text: '/status' });
  const deliveries = await Promise.all([f.handler(initial.message, { update: initial }), f.handler(initial.message, { update: initial })]);
  assert.equal(deliveries.filter(value => value.replayed).length, 1);
  assert.equal(reactions.length, 1);
  assert.equal(reactions[0].reaction[0].emoji, '⚡');
  assert.equal((await f.handler(status.message, { update: status })).handled, true);
  assert.deepEqual(f.calls, [{ text: 'В очереди: 1. Заблокировано: 0.\n/drain запускает передачу только новых сообщений.', chat_id: binding.chat_id, message_thread_id: 7 }]);
  assert.equal(f.sql.prepare('SELECT count(*) n FROM dot_bridge_ux_inbox').get().n, 1);
});

test('only a direct owner /brief updates or clears the current open topic', async t => {
  const f = await fixture(t);
  const command = async (id, seconds, text, patch = {}) => {
    const incoming = update(id, { date: T + seconds, text, ...patch });
    return f.handler(incoming.message, { update: incoming });
  };
  const brief = () => f.sql.prepare('SELECT topic_brief FROM dot_bridge_topics WHERE thread_id=7').get()?.topic_brief;
  assert.equal((await command(100, 0, '/brief Monthly reports')).ok, true);
  assert.equal(brief(), 'Monthly reports');
  assert.deepEqual(f.calls, [{ text: 'Описание темы сохранено.', chat_id: binding.chat_id, message_thread_id: 7 }]);
  f.tick(10000);
  assert.equal((await command(101, 10, '/brief -', { forward_origin: {} })).ignored, true);
  assert.equal((await command(102, 10, '/brief next\nline')).code, 'invalid_topic_brief');
  assert.match(f.calls.at(-1).text, /не сохранено/);
  f.tick(10000);
  assert.equal((await command(103, 20, '/brief ' + 'x'.repeat(321))).code, 'invalid_topic_brief');
  assert.equal(brief(), 'Monthly reports');
  f.tick(10000);
  assert.equal((await command(104, 30, '/brief -')).ok, true);
  assert.equal(brief(), null);
  f.tick(10000);
  f.sql.exec("UPDATE dot_bridge_topics SET state='closed' WHERE thread_id=7");
  assert.equal((await command(105, 40, '/brief stale')).ok, false);
  assert.equal(brief(), null);
  assert.equal(f.calls.length, 4);
  assert.equal(f.sql.prepare('SELECT count(*) n FROM dot_bridge_ux_inbox').get().n, 0);
});

function ownerCommand(f, id, text, patch = {}) {
  const incoming = update(id, { date: T + (id - 100) * 10, text, ...patch });
  return f.handler(incoming.message, { update: incoming });
}

test('help and start stay in the verified topic, share the replay fence and never reach dot', async t => {
  const f = await fixture(t);
  for (const patch of [{ forward_origin: {} }, { quote: {} }, { reply_to_message: {} }, { via_bot: {} }])
    assert.equal((await ownerCommand(f, 100, '/help', patch)).ignored, true);
  assert.equal((await ownerCommand(f, 100, '/start', { from: { id: 1, is_bot: false } })).ok, false);
  assert.equal((await ownerCommand(f, 100, '/start')).handled, true);
  assert.equal((await ownerCommand(f, 100, '/start')).ignored, true);
  assert.equal((await ownerCommand(f, 101, '/drain')).ignored, true);
  f.tick(20000);
  assert.equal((await ownerCommand(f, 102, '/help')).ok, true);
  assert.equal(f.calls.length, 2);
  for (const call of f.calls) {
    assert.equal(call.message_thread_id, 7);
    for (const word of ['/status', '/drain', '/brief', '10', '⚡', '👀']) assert.ok(call.text.includes(word));
  }
  assert.equal(f.sql.prepare('SELECT count(*) n FROM dot_bridge_ux_inbox').get().n, 0);
  f.sql.exec("UPDATE dot_bridge_topics SET state='closed'");
  f.tick(10000);
  assert.equal((await ownerCommand(f, 103, '/help')).ok, false);
  assert.equal(f.calls.length, 2);
});

test('brief readback is local, plain text without previews and isolated by topic', async t => {
  const f = await fixture(t);
  const brief = 'План *А* https://example.invalid';
  assert.equal((await ownerCommand(f, 100, '/brief ' + brief)).ok, true);
  f.tick(10000);
  assert.equal((await ownerCommand(f, 101, '/brief')).ok, true);
  assert.ok(f.calls[1].text.includes(brief));
  assert.equal(f.calls[1].parse_mode, undefined);
  assert.equal(f.calls[1].link_preview_options.is_disabled, true);
  f.tick(10000);
  assert.equal((await ownerCommand(f, 102, '/brief', { message_thread_id: 8 })).ok, true);
  assert.equal(f.calls[2].message_thread_id, 8);
  assert.ok(!f.calls[2].text.includes(brief));
  assert.match(f.calls[2].text, /\/brief /);
  assert.equal(f.sql.prepare('SELECT topic_brief FROM dot_bridge_topics WHERE thread_id=7').get().topic_brief, brief);
});

test('status counts only pending identities and exposes no payload, topic or reason', async t => {
  const f = await fixture(t);
  for (const id of [1, 2, 3, 4, 5]) {
    const item = update(id, { text: 'private-content', message_thread_id: id });
    assert.equal((await f.handler(item.message, { update: item })).queued, true);
  }
  f.sql.exec(`INSERT INTO dot_bridge_delivery(relay_version,update_id,payload_sha256,scope,phase,attempts,reason)
    SELECT 2,update_id,payload_sha256,'private-scope',
      CASE update_id WHEN 1 THEN 'reconcile' WHEN 2 THEN 'sending' ELSE 'blocked' END,1,'private-reason'
      FROM dot_bridge_ux_inbox;
    UPDATE dot_bridge_ux_inbox SET state='accepted',accepted_at=1 WHERE update_id=4;
    UPDATE dot_bridge_delivery SET payload_sha256='different' WHERE update_id=5`);
  const snapshot = () => f.sql.prepare('SELECT * FROM dot_bridge_delivery').all();
  const before = snapshot();
  assert.equal((await ownerCommand(f, 100, '/status')).ok, true);
  const { text } = f.calls[0];
  assert.match(text, /В очереди: 4/);
  assert.match(text, /Заблокировано: 1/);
  assert.match(text, /Сверка: 1/);
  assert.match(text, /Передача: 1/);
  assert.doesNotMatch(text, /private/);
  assert.deepEqual(snapshot(), before);
});

test('help does not reissue an uncertain reply or reroute to General', async t => {
  const f = await fixture(t);
  f.api.sendMessage = async input => { f.calls.push(input); throw Error('lost ACK'); };
  assert.equal((await ownerCommand(f, 100, '/help')).code, 'command_outcome_uncertain');
  f.tick(20000);
  assert.equal((await ownerCommand(f, 100, '/help')).ignored, true);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].message_thread_id, 7);
});

test('unsupported visual media receive one actionable notice, never a callback or General fallback', async t => {
  const f = await fixture(t);
  const media = (id, kind, patch = {}) => {
    const item = update(id, { [kind]: { file_id: 'private_id' }, caption: 'private caption', ...patch });
    delete item.message.text;
    return f.handler(item.message, { update: item });
  };
  for (const [i, kind] of ['video', 'video_note', 'sticker', 'animation'].entries()) {
    const results = await Promise.all([media(i + 1, kind), media(i + 1, kind)]);
    assert.ok(results.every(r => r.code === 'unsupported_owner_update'));
    assert.equal(f.calls.length, i + 1);
    assert.equal(f.calls[i].message_thread_id, 7);
    assert.match(f.calls[i].text, /фото/);
    assert.doesNotMatch(f.calls[i].text, /private/);
  }
  await media(10, 'video', { from: { id: 2, is_bot: false } });
  await media(11, 'video', { guest_query_id: 'guest' });
  await media(12, 'video', { video: {} });
  await media(14, 'sticker', { video: { file_id: 'other' } });
  await media(15, 'video', { voice: { file_id: 'other' } });
  await media(16, 'animation', { document: { file_id: 'same_animation' } });
  assert.equal(f.calls.length, 5);
  f.sql.exec("UPDATE dot_bridge_topics SET state='closed'");
  await media(13, 'video');
  assert.equal(f.calls.length, 5);
  assert.equal(f.sql.prepare('SELECT count(*) n FROM dot_bridge_ux_inbox').get().n, 0);
  assert.equal(f.sql.prepare("SELECT count(*) n FROM dot_bridge_rejections WHERE notice_state='sent'").get().n, 5);
});

test('drain shows partial acceptance and failure without repeating the command', async t => {
  const f = await fixture(t);
  let drains = 0;
  f.handler = createIngressHandler({ db: f.db, api: f.api, now: () => T * 1000, crypto: webcrypto,
    drainPending: async () => {
      drains++;
      return { ok: false, accepted_count: 1, rejected_count: 1, failed_count: 1 };
    } });
  assert.equal((await ownerCommand(f, 100, '/drain')).ok, true);
  assert.equal((await ownerCommand(f, 100, '/drain')).ignored, true);
  assert.equal(drains, 1);
  assert.match(f.calls[0].text, /Передано из очереди: 1/);
  assert.match(f.calls[0].text, /Отклонено: 1/);
  assert.match(f.calls[0].text, /не подтверждена/);
});

test('status includes both inbox versions without counting unrelated delivery rows', async t => {
  const f = await fixture(t);
  const incoming = update(1);
  assert.equal((await f.handler(incoming.message, { update: incoming })).queued, true);
  const raw = JSON.stringify(update(2));
  f.sql.prepare(`INSERT INTO dot_bridge_inbox
    (update_id,message_id,message_date,payload_json,payload_sha256,state,created_at)
    VALUES(2,202,?,?,?,'pending',?)`).run(T, raw, createHash('sha256').update(raw).digest('hex'), T * 1000);
  f.sql.exec(`INSERT INTO dot_bridge_delivery(relay_version, update_id, payload_sha256, scope, phase)
    SELECT 1, update_id, payload_sha256, 'old', 'blocked' FROM dot_bridge_inbox;
    INSERT INTO dot_bridge_delivery(relay_version, update_id, payload_sha256, scope, phase)
    SELECT 1, update_id, payload_sha256, 'stale', 'blocked' FROM dot_bridge_ux_inbox`);
  assert.equal((await ownerCommand(f, 100, '/status')).ok, true);
  assert.match(f.calls[0].text, /В очереди: 2. Заблокировано: 1/);
  assert.doesNotMatch(f.calls[0].text, /\/drain/);
});

test('brief accepts 320 UTF-16 units and keeps the last valid value on malformed input', async t => {
  const f = await fixture(t);
  const saved = '🌱'.repeat(160);
  assert.equal((await ownerCommand(f, 100, '/brief ' + saved)).ok, true);
  for (const [i, text] of [saved + 'x', '\ud800', '\udfff', 'a\u202eb', 'a\tb'].entries()) {
    f.tick(10000);
    assert.equal((await ownerCommand(f, 101 + i, '/brief ' + text)).code, 'invalid_topic_brief');
    assert.match(f.calls.at(-1).text, /не сохранено/);
  }
  assert.equal(f.sql.prepare('SELECT topic_brief FROM dot_bridge_topics').get().topic_brief, saved);
});

test('a command prefix in ordinary text, a bot link payload or a caption remains content', async t => {
  const f = await fixture(t);
  for (const [i, text] of ['/help me', '/start project', '/briefly', '/status@another_bot', 'Покажи /help'].entries()) {
    assert.equal((await ownerCommand(f, 100 + i, text)).queued, true);
  }
  const item = update(110, { document: { file_id: 'fixture' }, caption: '/help' });
  delete item.message.text;
  assert.equal((await f.handler(item.message, { update: item })).queued, true);
  assert.deepEqual(f.calls, []);
  assert.equal(f.sql.prepare('SELECT count(*) n FROM dot_bridge_ux_inbox').get().n, 6);
});
