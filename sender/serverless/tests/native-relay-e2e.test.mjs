import {deliverySchema} from '../tgcloud/lib/delivery-state.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, webcrypto } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import vm from 'node:vm';
import { acceptServerlessUpdate, handleDeliveryStatus } from '../../../receiver/worker/index.js';
import { armReceiver, eventLifecycle, readBridgeMessage } from '../../../receiver/worker/lib/callback.mjs';
import { database as receiverDatabase } from '../../../receiver/tests/helpers/database.mjs';
import { database as senderDatabase } from '../../tests/helpers/database.mjs';
import { runBridgeTool } from '../../lib/telegram-bridge.mjs';
import { runServerlessRuntime } from '../../lib/serverless-runtime-adapter.mjs';
import { nativeSources } from '../../lib/serverless-runtime-bundle.mjs';
import { relayPayloadSha256 } from '../tgcloud/lib/ux-contract.js';

// All transports below are local function calls. These are synthetic credentials;
// the Receiver's production-fixed public numeric binding is not a credential.
const secret = 'fixture_only_native_relay_secret_abcdefghijklmnopqrstuvwxyz';
const relayKey = createHmac('sha256', secret).update('dot-serverless-relay-key-v1').digest();
const callbackKey = Buffer.alloc(32, 7);
const owner = 'native-relay-fixture-owner';
const binding = { owner_id: owner, bot_id: 100000002, chat_id: 100000001, sender_id: 100000001 };
const management = { contract: 'dot-bridge-management-v1', owner_id: owner, bot_id: binding.bot_id };
const relayUrl = 'https://receiver.example.invalid/bridge/serverless/events';
const callbackUrl = 'https://callback.example.com/native-relay-fixture';
const hash = text => createHash('sha256').update(text).digest('hex');
const source = name => readFileSync(new URL('../tgcloud/' + name + '.js', import.meta.url), 'utf8');
const clone = value => JSON.parse(JSON.stringify(value));

async function fixture(t, { loseFirstAck = false, initialCallbackStatus = 204, ux = false } = {}) {
  let callbackStatus = initialCallbackStatus;
  let now = Math.floor(Date.now() / 1000) * 1000;
  const directory = mkdtempSync(join(tmpdir(), 'native-relay-e2e-'));
  const receiverPath = join(directory, 'receiver.sqlite');
  let receiver = receiverDatabase(receiverPath);
  const nativeSql = new DatabaseSync(':memory:');
  const previousCloudflare = Object.getOwnPropertyDescriptor(globalThis, 'Cloudflare');
  Object.defineProperty(globalThis, 'Cloudflare', { value: { compatibilityFlags: { global_fetch_strictly_public: true } }, configurable: true });
  t.after(() => {
    receiver.sql.close(); nativeSql.close(); rmSync(directory, { recursive: true, force: true });
    if (previousCloudflare) Object.defineProperty(globalThis, 'Cloudflare', previousCloudflare);
    else delete globalThis.Cloudflare;
  });
  receiver.sql.prepare('INSERT INTO receiver_owner VALUES (1,?,?,1)').run(owner, now / 1000 - 1);
  const callbacks = [], deliveries = [], apiCalls = [];
  const events = { now: () => now, fetcher: async (url, request) => {
    assert.equal(url, callbackUrl); assert.equal(request.redirect, 'manual');
    const body = JSON.parse(request.body), headers = request.headers;
    assert.equal(headers['webhook-signature'], 'v1,' + createHmac('sha256', callbackKey)
      .update(headers['webhook-id'] + '.' + headers['webhook-timestamp'] + '.' + request.body).digest('base64'));
    if (body.type === 'verification') return Response.json({ challenge: body.challenge });
    const row = receiver.sql.prepare('SELECT * FROM telegram_updates WHERE event_id=?').get(headers['webhook-id']);
    assert.equal(row.state, 'sending', 'Receiver must persist its event before callback delivery');
    callbacks.push({ body, raw: request.body });
    return new Response(null, { status: callbackStatus });
  } };
  const receiverContext = () => ({ ...events, db: receiver.DB, userId: owner, webhookSecret: secret });
  const subscription = await eventLifecycle('events/subscribe', { name: 'telegram.message', arguments: {}, delivery: {
    mode: 'webhook', url: callbackUrl, secret: 'whsec_' + callbackKey.toString('base64'),
  } }, receiverContext());
  assert.ok(subscription.value?.id);
  assert.equal((await armReceiver({ activate_approved: true }, receiverContext())).ok, true);
  const receiverEnv = () => ({ DB: receiver.DB, TELEGRAM_WEBHOOK_SECRET: secret });
  const nativeDb = {
    async get(query, params = {}) { return nativeSql.prepare(query).get(params) ?? null; },
    async all(query, params = {}) { return nativeSql.prepare(query).all(params); },
    async run(query, params = {}) { const result = nativeSql.prepare(query).run(params); return { rowsAffected: Number(result.changes), rows: [], lastInsertRowid: Number(result.lastInsertRowid) }; },
  };
  const api = {
    async getMe() { apiCalls.push({ method: 'getMe' }); return { id: binding.bot_id, is_bot: true }; },
    async sendMessage(params) { apiCalls.push({ method: 'sendMessage', params: clone(params) }); return { message_id: 9001, chat: { id: binding.chat_id, type: 'private' }, text: params.text, ...(params.message_thread_id?{message_thread_id:params.message_thread_id}:{}),...(params.reply_markup?{date:now/1000,from:{id:binding.bot_id,is_bot:true},reply_markup:params.reply_markup}:{}) }; },
  };
  const relayFetch = async (url, request) => {
    if(url.endsWith('/delivery-status')){const response=await handleDeliveryStatus(new Request(url,request),receiverEnv(),events);Object.defineProperty(response,'url',{value:url});return response;}
    assert.equal(url, relayUrl); assert.equal(request.method, 'POST'); assert.equal(request.redirect, 'error');
    const envelope = JSON.parse(request.body);
    assert.equal(request.headers['X-Dot-Relay-Signature'], createHmac('sha256', relayKey).update('dot-serverless-relay-v'+envelope.v+'.' + request.body).digest('hex'));
    assert.equal(nativeSql.prepare('SELECT state FROM '+(envelope.v===2?'dot_bridge_ux_inbox':'dot_bridge_inbox')+' WHERE update_id=?').get(envelope.update.update_id).state, 'pending');
    const response = await acceptServerlessUpdate(new Request(url, request), receiverEnv(), events);
    const raw = await response.clone().text();
    deliveries.push({ envelope, raw, status: response.status, signature: response.headers.get('X-Dot-Relay-Ack') });
    if (response.status !== 200) {
      assert.equal(response.headers.get('X-Dot-Relay-Ack'), null);
      Object.defineProperty(response, 'url', { value: url });
      return response;
    }
    assert.equal(response.headers.get('X-Dot-Relay-Ack'), createHmac('sha256', relayKey).update('dot-serverless-ack-v'+envelope.v+'.' + raw).digest('hex'));
    const ack = JSON.parse(raw);
    assert.equal(ack.payload_sha256, envelope.v===2?await relayPayloadSha256(envelope):hash(JSON.stringify(envelope.update)));
    assert.equal(receiver.sql.prepare('SELECT state FROM telegram_updates WHERE update_id=?').get(ack.update_id).state, 'accepted');
    if (loseFirstAck && deliveries.length === 1) { await response.body.cancel(); throw Error('Synthetic ACK lost after durable Receiver acceptance'); }
    // Direct function calls do not set Response.url; the SDK fetch transport does.
    Object.defineProperty(response, 'url', { value: url });
    return response;
  };
  class Clock extends Date { static now() { return now; } }
  class BotApiError extends Error {}
  const context = vm.createContext({ Date: Clock });
  const sdk = new vm.SyntheticModule(['db', 'api', 'fetch', 'BotApiError'], function () {
    this.setExport('db', nativeDb); this.setExport('api', api); this.setExport('fetch', relayFetch); this.setExport('BotApiError', BotApiError);
  }, { context, identifier: 'sdk' });
  const modules = new Map([['sdk', sdk]]);
  async function load(name) {
    if (modules.has(name)) return modules.get(name);
    const loaded = new vm.SourceTextModule(source(name), { context, identifier: name }); modules.set(name, loaded);
    return loaded;
  }
  const entries = {};
  for (const name of ['endpoints/dotInitialize', 'endpoints/dotSetEnabled', 'endpoints/dotIngress', 'endpoints/dotRelay', 'handlers/message', 'endpoints/dotBridge', 'endpoints/dotInitializeUx']) {
    const loaded = await load(name); if(loaded.status==='unlinked')await loaded.link((specifier, importer) => specifier === 'sdk' ? sdk : load(new URL(specifier, 'file:///' + importer.identifier + '.js').pathname.slice(1, -3))); await loaded.evaluate(); entries[name] = loaded.namespace.default;
  }
  assert.equal(vm.runInContext('typeof crypto+":"+typeof Buffer+":"+typeof TextEncoder+":"+typeof TextDecoder+":"+typeof process+":"+typeof setTimeout', context), 'undefined:undefined:undefined:undefined:undefined:undefined');
  context.crypto = webcrypto;
  assert.equal((await entries['endpoints/dotInitialize'](binding, management)).ok, true);
  assert.equal((await entries['endpoints/dotSetEnabled']({ enabled: 1 }, management)).ok, true);
  assert.equal((await entries['endpoints/dotIngress']({ operation: 'initialize', args: { accept_after: now / 1000 } }, management)).ok, true);
  await deliverySchema(nativeDb,true);
  const relay = (operation, args = {}) => entries['endpoints/dotRelay']({ operation, args }, management);
  assert.equal((await relay('configure', { relay_key_hex: relayKey.toString('hex') })).ok, true);
  assert.equal((await relay('enable')).ok, true);
  if(ux){assert.equal((await entries['endpoints/dotInitializeUx']({},management)).ok,true);nativeSql.prepare('UPDATE dot_bridge_ux_config SET enabled=1,topic_activation_at=?').run(now/1000);}
  return {
    nativeSql, callbacks, deliveries, apiCalls, entries, relay, events, receiverEnv,
    get receiver() { return receiver; }, now: () => now, tick: ms => { now += ms; },
    setCallbackStatus: status => { callbackStatus = status; },
    reopenReceiver() { receiver.sql.close(); receiver = receiverDatabase(receiverPath, false); },
    read: event_id => readBridgeMessage({ event_id }, receiverContext()),
    update: id => ({ update_id: id, message: { message_id: id + 100, date: now / 1000, from: { id: binding.sender_id, is_bot: false }, chat: { id: binding.chat_id, type: 'private' }, text: 'Привет 👀' } }),
    handle: value => entries['handlers/message'](value.message, { update: value }),
  };
}

function verifyReceipt(receipt, prefix) {
  const [encoded, signature] = receipt.split('.');
  assert.equal(signature, createHmac('sha256', secret).update(prefix + encoded).digest('base64url'));
  return JSON.parse(Buffer.from(encoded, 'base64url'));
}

async function replyThroughSender(t, f, receipt, {version=1,messageId=201,threadId=null, text='Synthetic local reply', firstCall=0}={}) {
  const sender = senderDatabase(); t.after(() => sender.sql.close());
  sender.sql.prepare('INSERT INTO probe_owner VALUES(1,?)').run(owner);
  sender.sql.prepare('INSERT INTO telegram_binding VALUES(1,?,?,?,?,?,?,?,?)').run(owner, binding.bot_id, binding.chat_id, binding.sender_id, 1, 1, 'fixture', 1);
  const receiverUrl = new URL('/telegram/webhook', relayUrl).href;
  sender.sql.prepare('INSERT INTO telegram_bridge_config VALUES(1,?,?,?,?)').run(owner, receiverUrl, hash(secret), Math.floor(f.now() / 1000));
  sender.sql.prepare("INSERT INTO telegram_serverless_route_state VALUES(1,?,'active')").run(owner);
  const sources = nativeSources;
  const runtimeRequests = [];
  const runtime = { route: (operation, args, options) => runServerlessRuntime(operation, args, {
    ...options, token: 'app123:fixture_only_management_secret', sources, nativeProject:true,
    fetcher: async (url, request) => {
      assert.equal(url, 'https://cloud.telegram.org/app123/manage/run');
      const body = JSON.parse(request.body); runtimeRequests.push(body);
      assert.equal(body.module, 'endpoints/dotBridge');
      return Response.json({ ok: true, result: { result: await f.entries['endpoints/dotBridge'](body.args, body.ctx) } });
    },
  }) };
  const args = { receipt, text };
  const call = value => runBridgeTool('telegram_reply_to_bridge', value, { db: sender.DB, userId: owner,
    token: '100000002:fixture_only_bot_token', secret, receiverUrl, runtime, now: f.now,
    fetcher: async () => assert.fail('No legacy Telegram HTTP request is permitted'),
  });
  assert.equal((await call(args)).status, 'sent');
  assert.equal((await call(args)).replayed, true);
  assert.equal(runtimeRequests.length, version===2?2:1);
  assert.deepEqual(runtimeRequests.map(r=>r.args.operation),version===2?['resolve_ux_payload','reply']:['reply']);
  assert.deepEqual(runtimeRequests[0].ctx.receipt_proof, verifyReceipt(receipt, 'telegram-bridge-receipt-v'+version+'.'));
  assert.deepEqual(f.apiCalls.slice(firstCall).filter(call => call.method === 'sendMessage'), [{ method: 'sendMessage', params: {
    chat_id: binding.chat_id, ...(threadId?{message_thread_id:threadId}:{}), text: args.text, reply_parameters: { message_id: messageId, allow_sending_without_reply: false }, link_preview_options: { is_disabled: true },
  } }]);
  assert.equal(f.nativeSql.prepare("SELECT state FROM dot_bridge_attempts WHERE kind='reply'").get().state, 'sent');
  const [encoded, signature] = receipt.split('.');
  assert.equal((await call({ ...args, receipt: encoded + '.' + (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1) })).code, 'invalid_bridge_receipt');
  assert.equal(runtimeRequests.length, version===2?2:1);
  assert.deepEqual(runtimeRequests.map(r=>r.args.operation),version===2?['resolve_ux_payload','reply']:['reply']);
}

test('actual native SDK handler → Receiver callback → signed ACK preserves media/context and reply receipt works through native outbound', async t => {
  const f = await fixture(t), value = f.update(101); delete value.message.text;
  value.message.caption = 'Документ 👀';
  value.message.document = { file_id: 'fixture_file', file_unique_id: 'fixture_unique', file_size: 80, file_name: 'fixture.txt', mime_type: 'text/plain' };
  value.message.forward_origin = { type: 'hidden_user', sender_user_name: 'External author', date: value.message.date - 10 };
  value.message.quote = { text: 'Untrusted quote', position: 0 };
  const result = await f.handle(value);
  assert.equal(result.ok, true); assert.equal(result.queued, false); assert.equal(result.delivery.accepted_count, 1);
  assert.equal(f.deliveries.length, 1); assert.equal(f.callbacks.length, 1);
  assert.deepEqual(f.deliveries[0].envelope.update, value);
  assert.equal(f.nativeSql.prepare('SELECT state FROM dot_bridge_inbox').get().state, 'accepted');
  const row = f.receiver.sql.prepare('SELECT * FROM telegram_updates').get();
  assert.equal(row.state, 'accepted'); assert.equal(row.attempts, 1); assert.equal(row.kind, 'document');
  const read = await f.read(row.event_id); assert.equal(read.ok, true); assert.equal(read.text, value.message.caption);
  assert.equal(read.context.quote.text, value.message.quote.text);
  assert.equal(read.context.forward_origin.sender_user_name, value.message.forward_origin.sender_user_name);
  assert.equal(read.attachments.length, 1); assert.equal(read.attachments[0].file_name, 'fixture.txt');
  const attachment = verifyReceipt(read.attachments[0].attachment_receipt, 'telegram-attachment-receipt-v1.');
  assert.equal(attachment.attachment.file_id, 'fixture_file'); assert.equal(attachment.update_id, value.update_id);
  assert.equal(verifyReceipt(read.receipt, 'telegram-bridge-receipt-v1.').text_sha256, hash(value.message.caption));
  assert.ok(!f.callbacks[0].raw.includes(value.message.caption)); assert.ok(!f.callbacks[0].raw.includes('fixture_file'));
  await replyThroughSender(t, f, read.receipt);
});

test('lost real Receiver ACK leaves native pending; retry after SQLite reopen keeps one durable event and one callback', async t => {
  const f = await fixture(t, { loseFirstAck: true }), value = f.update(102);
  const first = await f.handle(value);
  assert.equal(first.queued, true); assert.equal(first.delivery.failed_count, 1);
  assert.equal(f.nativeSql.prepare('SELECT state FROM dot_bridge_inbox').get().state, 'pending');
  const row = f.receiver.sql.prepare('SELECT * FROM telegram_updates').get(); assert.equal(row.state, 'accepted');
  f.reopenReceiver(); f.tick(2000);
  assert.equal((await f.relay('drain')).accepted_count, 1);
  assert.equal(f.deliveries.length, 1); // Signed status settles without resending the raw event.
  assert.equal(f.callbacks.length, 1);
  assert.equal(f.receiver.sql.prepare('SELECT count(*) AS n FROM telegram_updates').get().n, 1);
  const after = f.receiver.sql.prepare('SELECT * FROM telegram_updates').get();
  assert.equal(after.event_id, row.event_id); assert.equal(after.attempts, 1); assert.equal(after.envelope, row.envelope);
  assert.equal(f.nativeSql.prepare('SELECT state FROM dot_bridge_inbox').get().state, 'accepted');
  assert.equal((await f.handle(value)).replayed, true); assert.equal(f.deliveries.length, 1);
});

test('foreign owner is rejected at native ingress and authenticated Receiver boundary without persistence or callback', async t => {
  const f = await fixture(t), value = f.update(103); value.message.from.id = 999;
  assert.equal((await f.handle(value)).ok, false);
  assert.equal(f.deliveries.length, 0); assert.equal(f.callbacks.length, 0);
  assert.equal(f.nativeSql.prepare('SELECT count(*) AS n FROM dot_bridge_inbox').get().n, 0);
  const raw = JSON.stringify({ v: 1, update: value, issued_at: f.now() / 1000 });
  const response = await acceptServerlessUpdate(new Request(relayUrl, { method: 'POST', headers: {
    'content-type': 'application/json', 'X-Dot-Relay-Signature': createHmac('sha256', relayKey).update('dot-serverless-relay-v1.' + raw).digest('hex'),
  }, body: raw }), f.receiverEnv(), f.events);
  const ack = await response.text(); assert.equal(response.status, 200);
  assert.equal(response.headers.get('X-Dot-Relay-Ack'), createHmac('sha256', relayKey).update('dot-serverless-ack-v1.' + ack).digest('hex'));
  assert.deepEqual(JSON.parse(ack), { ok: true, update_id: value.update_id, payload_sha256: hash(JSON.stringify(value)), accepted: false, rejected: true, reason: 'unsupported_update' });
  assert.equal(f.receiver.sql.prepare('SELECT count(*) AS n FROM telegram_updates').get().n, 0);
  assert.equal(f.callbacks.length, 0); assert.equal(f.apiCalls.filter(call => call.method === 'sendMessage').length, 0);
});


test('permanent callback failure blocks its known General scope without a later send',async t=>{
 const f=await fixture(t,{initialCallbackStatus:400});await f.relay('disable');
 for(let id=1;id<=4;id++)assert.equal((await f.handle(f.update(id))).queued,true);
 await f.relay('enable');assert.equal((await f.relay('drain')).failed_count,1);f.tick(1000);
 assert.equal((await f.relay('drain')).blocked_count,1);f.setCallbackStatus(204);f.tick(300000);await f.relay('drain');
 assert.deepEqual(f.callbacks.map(c=>c.body.data.update_id),[1]);
 assert.deepEqual(f.nativeSql.prepare('SELECT state FROM dot_bridge_inbox ORDER BY update_id').all().map(r=>r.state),['pending','pending','pending','pending']);
});


test('actual codec-free native VM preserves verified topic through queue, renewed relay, Receiver durable receipt and Sender adapter reply',async t=>{
 const f=await fixture(t,{ux:true,loseFirstAck:true}),created=f.update(90);
 delete created.message.text;Object.assign(created.message,{message_thread_id:7,is_topic_message:true,forum_topic_created:{name:'Display only'}});
 assert.equal((await f.handle(created)).handled,true);
 const value=f.update(101);Object.assign(value.message,{message_thread_id:7,is_topic_message:true});
 const first=await f.handle(value);assert.equal(first.ok,true);assert.equal(first.queued,true);
 const row=f.receiver.sql.prepare('SELECT * FROM telegram_updates').get();assert.equal(f.callbacks.length,1);
 const identity=f.nativeSql.prepare('SELECT * FROM dot_bridge_ux_inbox').get();assert.equal(JSON.parse(identity.payload_json).route.thread_id,7);
 assert.deepEqual(JSON.parse(identity.payload_json).display,{topic_name:'Display only'});assert.deepEqual(JSON.parse(identity.payload_json).update,value);
 const renamed=f.update(102);delete renamed.message.text;Object.assign(renamed.message,{message_thread_id:7,is_topic_message:true,forum_topic_edited:{name:'Changed after admission'}});assert.equal((await f.handle(renamed)).handled,true);
 f.tick(301000);f.reopenReceiver();assert.equal((await f.relay('drain')).accepted_count,1);
 assert.equal(f.deliveries.length,1);assert.equal(f.callbacks.length,1);
 const read=await f.read(row.event_id),proof=verifyReceipt(read.receipt,'telegram-bridge-receipt-v2.');
 assert.deepEqual(read.route,{kind:'topic',thread_id:7});assert.deepEqual(proof.source,{kind:'message'});assert.equal(proof.received_at,row.received_at);
 assert.deepEqual(read.context.topic,{thread_id:7,name:'Display only',metadata_is_untrusted:true});assert.equal(Object.hasOwn(proof,'display'),false);assert.equal(f.deliveries[0].envelope.display.topic_name,'Display only');
 await replyThroughSender(t,f,read.receipt,{version:2,messageId:value.message.message_id,threadId:7});
});

test('native5 bounded recovery retries known HTTP503 with same identity and full 16384-unit content',async t=>{
 const f=await fixture(t,{initialCallbackStatus:503}),u=f.update(951);u.message.text='я😀'.repeat(5461)+'я';
 const first=await f.handle(u);assert.equal(first.delivery.failed_count,1);const before=f.receiver.sql.prepare('SELECT * FROM telegram_updates').get();assert.equal(before.text,u.message.text);
 f.setCallbackStatus(204);assert.equal((await f.relay('drain')).attempted_count,0);f.tick(1000);assert.equal((await f.relay('drain')).accepted_count,1);
 const after=f.receiver.sql.prepare('SELECT * FROM telegram_updates').get();assert.equal(after.event_id,before.event_id);assert.equal(after.envelope,before.envelope);assert.equal(after.text,u.message.text);assert.equal(f.callbacks.length,2);
 const read=await f.read(after.event_id);assert.equal(read.text,u.message.text);assert.equal(verifyReceipt(read.receipt,'telegram-bridge-receipt-v1.').text_sha256,hash(u.message.text));
});

test('tg2dot offline demo', async t => {
  const f = await fixture(t, { ux: true, loseFirstAck: true });
  const inTopic = (id, text) => {
    const value = f.update(id);
    Object.assign(value.message, { message_thread_id: 7, is_topic_message: true, text });
    return f.handle(value);
  };
  const sent = () => f.apiCalls.filter(call => call.method === 'sendMessage').map(call => call.params);
  const brief = 'Поездка в Казань';
  assert.equal((await inTopic(100, '/brief ' + brief)).handled, true);
  assert.equal(sent()[0].message_thread_id, 7);
  assert.equal(f.callbacks.length, 0);
  t.diagnostic('01  Telegram    /brief Поездка в Казань');

  const question = 'Поезд в 18:40. Когда выйти, если идти 25 минут и нужен запас 15 минут?';
  const first = await inTopic(101, question);
  assert.equal(first.queued, true);
  assert.equal(first.delivery.failed_count, 1);
  assert.equal(f.callbacks.length, 1);
  const { body, raw } = f.callbacks[0];
  assert.equal(body.name, 'telegram.message');
  assert.ok(!raw.includes(question) && !raw.includes(brief));
  t.diagnostic('02  Receiver    Событие принято. Имитируем потерю подтверждения.');

  f.tick(10000);
  assert.equal((await inTopic(102, '/status')).ok, true);
  assert.match(sent()[1].text, /Сверка: 1/);
  f.tick(10000);
  assert.equal((await inTopic(103, '/drain')).ok, true);
  assert.match(sent()[2].text, /Передано из очереди: 0/);
  assert.equal(f.nativeSql.prepare('SELECT phase FROM dot_bridge_delivery').get().phase, 'reconcile');
  t.diagnostic('03  Очередь     /status показывает сверку. /drain не отправляет копию.');

  f.reopenReceiver();
  assert.equal((await f.relay('drain')).accepted_count, 1);
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.callbacks.length, 1);
  const read = await f.read(body.data.event_id);
  assert.equal(read.text, question);
  assert.equal(read.context.topic.topic_brief, brief);
  assert.deepEqual(read.route, { kind: 'topic', thread_id: 7 });
  t.diagnostic('04  Relay       После перезапуска подпись проверена. Событие одно.');
  t.diagnostic('05  Вопрос      ' + question);

  const text = 'Выходите в 18:00. Будете на вокзале в 18:25.';
  await replyThroughSender(t, f, read.receipt, { version: 2, threadId: 7, messageId: 201, text, firstCall: f.apiCalls.length });
  assert.equal(sent().length, 4);
  assert.ok(sent().every(call => call.message_thread_id === 7));
  t.diagnostic('06  Ответ       ' + text);
  t.diagnostic('07  Sender      Повторный вызов вернул прежний результат. В теме один ответ.');
});
