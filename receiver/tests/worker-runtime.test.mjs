import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash, createHmac } from 'node:crypto';
import { Miniflare } from 'miniflare';

test('actual Worker and D1 runtime verify, arm, accept, read and sign readiness with all outbound traffic intercepted', async () => {
  const shared = 'fixture_only_receiver_shared_secret_abcdefghijklmnopqrstuvwxyz';
  const signing = 'whsec_' + Buffer.alloc(32, 17).toString('base64');
  const messageId = 'sub_2b9ca2b4f277f39f993d90113c7be324e24c6b39970e8c815b24c02bcf8fc738';
  const bootstrapNonce = 'c3'.repeat(32);
  const pin = createHash('sha256').update(bootstrapNonce).digest('hex');
  const source = readFileSync(new URL('../worker/index.js', import.meta.url), 'utf8')
    .replace(/^const RECEIVER_BOOTSTRAP_SHA256 = '[a-f0-9]*';$/m, "const RECEIVER_BOOTSTRAP_SHA256 = '" + pin + "';");
  const entry = readFileSync(new URL('../worker/entry.js', import.meta.url), 'utf8');
  const callback = readFileSync(new URL('../worker/lib/callback.mjs', import.meta.url), 'utf8');
  const deliveries = [], callbacks = [];
  const mf = new Miniflare({ modulesRoot: '/', modules: [{ type: 'ESModule', path: '/receiver/worker/entry.js', contents: entry }, { type: 'ESModule', path: '/receiver/worker/index.js', contents: source }, {type:'ESModule',path:'/receiver/worker/lib/home.mjs',contents:readFileSync(new URL('../worker/lib/home.mjs',import.meta.url),'utf8')}, {type:'ESModule',path:'/receiver/worker/lib/delivery-status.mjs',contents:readFileSync(new URL('../worker/lib/delivery-status.mjs',import.meta.url),'utf8')}, {type:'ESModule',path:'/shared/ux-contract.mjs',contents:readFileSync(new URL('../../shared/ux-contract.mjs',import.meta.url),'utf8')}, { type: 'ESModule', path: '/receiver/worker/lib/callback.mjs', contents: callback }, { type: 'ESModule', path: '/receiver/worker/lib/serverless-relay.mjs', contents: readFileSync(new URL('../worker/lib/serverless-relay.mjs', import.meta.url), 'utf8') }, { type: 'ESModule', path: '/receiver/worker/lib/message-attachments.mjs', contents: readFileSync(new URL('../worker/lib/message-attachments.mjs', import.meta.url), 'utf8') }, { type: 'ESModule', path: '/receiver/worker/lib/message-context.mjs', contents: readFileSync(new URL('../worker/lib/message-context.mjs', import.meta.url), 'utf8') }], compatibilityDate: '2026-05-15', compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'], bindings: { TELEGRAM_WEBHOOK_SECRET: shared }, d1Databases: ['DB'], cf: false,
    outboundService: async request => { assert.equal(request.url, 'https://callback.example.com/receiver'); const raw=await request.text(),body=JSON.parse(raw),id=request.headers.get('X-MCP-Subscription-Id'); assert.equal(id,messageId); const key=Buffer.from(signing.slice(6),'base64'); assert.equal(request.headers.get('webhook-signature'),'v1,'+createHmac('sha256',key).update(request.headers.get('webhook-id')+'.'+request.headers.get('webhook-timestamp')+'.'+raw).digest('base64')); callbacks.push({id,body}); if (body.type === 'verification') return Response.json({ challenge: body.challenge }); deliveries.push(body); return new Response(null, { status: 204 }); } });
  const call = async (method, params) => (await mf.dispatchFetch('http://worker.test/mcp', { method: 'POST', headers: { 'content-type': 'application/json', 'oai-authenticated-user-id': 'owner-runtime' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json();
  try {
    const db = await mf.getD1Database('DB');
    for (const file of readdirSync(new URL('../drizzle/', import.meta.url)).filter(f => f.endsWith('.sql')).sort()) for (const query of readFileSync(new URL('../drizzle/' + file, import.meta.url), 'utf8').split('--> statement-breakpoint').filter(q => q.trim())) await db.prepare(query.trim()).run();
    const installNonce = 'bc'.repeat(32);
    const readInstallState = (secret = shared) => mf.dispatchFetch('http://worker.test/bridge/install-state', {
      method: 'POST', headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': secret },
      body: JSON.stringify({ nonce: installNonce }),
    });
    const expectState = async state => {
      const response = await readInstallState();
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { nonce: installNonce, state });
      assert.equal(response.headers.get('X-Dot-Install-State'), createHmac('sha256', shared)
        .update('dot-install-state-v1.' + installNonce + '.' + state).digest('hex'));
    };
    assert.equal((await readInstallState()).status, 503);
    assert.equal((await readInstallState('wrong')).status, 403);
    const claim = () => call('tools/call', { name: 'bootstrap_receiver_owner', arguments: { nonce: bootstrapNonce } });
    assert.equal((await claim()).result.structuredContent.bootstrap_sealed, true);
    assert.ok((await claim()).error);
    assert.ok(!(await call('tools/list', {})).result.tools.some(t => t.name === 'bootstrap_receiver_owner'));
    await expectState('subscription_missing');
    const subscription = await call('events/subscribe', { name: 'telegram.message', arguments: {}, delivery: { mode: 'webhook', url: 'https://callback.example.com/receiver', secret: signing } });
    assert.equal(subscription.result?.id,messageId,JSON.stringify(subscription));
    await expectState('not_armed');
    assert.equal((await call('tools/call', { name: 'arm_receiver', arguments: { activate_approved: true } })).result.structuredContent.armed, true);
    await expectState('ready');
    const update = { update_id: 1, message: { message_id: 2, date: Math.floor(Date.now() / 1000), from: { id: 100000001, is_bot: false }, chat: { id: 100000001, type: 'private' }, text: 'Runtime fixture text' } };
    const headers = { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': shared };
    const intake = await mf.dispatchFetch('http://worker.test/telegram/webhook', { method: 'POST', headers, body: JSON.stringify(update) }); assert.equal(intake.status, 200); assert.equal(deliveries.length, 1);
    const read = await call('tools/call', { name: 'read_bridge_message', arguments: { event_id: deliveries[0].eventId } }); assert.equal(read.result.structuredContent.text, update.message.text); assert.ok(read.result.structuredContent.receipt);
    const metric=read.result.structuredContent.mcp_timing;assert.equal(metric.scope,'receiver_mcp_invocation_v1');
    assert.deepEqual(Object.keys(metric).sort(),['scope','entry_at_ms','entry_to_read_start_ms','outer_owner_lookup_ms','read_handler_call_ms','entry_to_read_return_ms'].sort());
    assert.ok(Object.entries(metric).filter(([k])=>k!=='scope').every(([,v])=>Number.isSafeInteger(v)&&v>=0));
    const nonce = 'a'.repeat(32), ready = await (await mf.dispatchFetch('http://worker.test/bridge/ready', { method: 'POST', headers, body: JSON.stringify({ nonce }) })).json();
    assert.deepEqual(ready, { ready: true, nonce, signature: createHmac('sha256', shared).update('telegram-bridge-ready-v1.' + nonce).digest('base64url') });
    const relayReady = await mf.dispatchFetch('http://worker.test/bridge/serverless/ready', { method: 'POST', headers, body: JSON.stringify({ nonce }) });
    assert.equal(relayReady.status, 200);
    const relayReadyRaw = await relayReady.text();
    assert.equal(relayReady.headers.get('X-Dot-Serverless-Readiness'), createHmac('sha256', shared).update('dot-serverless-readiness-v1.' + relayReadyRaw).digest('hex'));
    assert.deepEqual(JSON.parse(relayReadyRaw), { v: 1, ready: true, bot_id: 100000002, chat_id: 100000001, sender_id: 100000001,
      accept_after: (await db.prepare('SELECT accept_after FROM receiver_control WHERE singleton=1').first()).accept_after, relay_enabled: true, subscription_active: true, nonce });
    const status = await call('tools/call', { name: 'receiver_status', arguments: {} }); assert.equal(status.result.structuredContent.public_fetch_confirmed, true);
    assert.equal(Object.hasOwn(status.result.structuredContent, 'choice_registration_active'), false);
    const original=await db.prepare('SELECT * FROM receiver_subscription').first();
    const choiceRegistration=await call('events/subscribe',{name:'telegram.choice',arguments:{},delivery:{mode:'webhook',url:'https://callback.example.com/receiver',secret:signing},ttlMs:60000});
    assert.equal(choiceRegistration.error.code,-32602);
    assert.equal(callbacks.filter(c=>c.body.type==='verification').length,1);
    const unsupported=await call('tools/call',{name:'read_bridge_choice',arguments:{event_id:'evt_tg_'+'a'.repeat(64)}});
    assert.equal(unsupported.error.code,-32602);
    assert.equal((await call('events/unsubscribe',{name:'telegram.choice',arguments:{},delivery:{mode:'webhook',url:'https://callback.example.com/receiver'}})).error.code,-32602);
    assert.deepEqual(await db.prepare('SELECT * FROM receiver_subscription').first(),original);
    // Unsupported choice calls must not disturb the working message subscription.
    const next={...update,update_id:2,message:{...update.message,message_id:3,text:'Second real Worker message'}};
    assert.equal((await mf.dispatchFetch('http://worker.test/telegram/webhook',{method:'POST',headers,body:JSON.stringify(next)})).status,200);
    assert.deepEqual(deliveries.map(e=>e.name),['telegram.message','telegram.message']);
    const nextRead=await call('tools/call',{name:'read_bridge_message',arguments:{event_id:deliveries[1].eventId}});
    assert.equal(nextRead.result.structuredContent.text,next.message.text);
    assert.ok(nextRead.result.structuredContent.receipt);
    assert.equal(await db.prepare("SELECT * FROM telegram_updates WHERE kind='choice'").first(),null);
  } finally { await mf.dispose(); }
});
