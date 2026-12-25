import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { bridge, message, token, secret, modern, origin, ok, delivery } from './bridge.mjs';

const userHeader = { 'oai-authenticated-user-id': 'owner' };
const setup = (action, fields) => ({ name: 'bridge_setup', arguments: { action, ...fields } });
const guide = { uri: 'tg2dot://guide' };

test('anonymous discovery and HEAD work without schema; secret and CSRF guards precede D1', async t => {
  const b = await bridge(t, { active: false, migrate: false });
  for (const method of ['server/discover', 'tools/list', 'resources/list', 'events/list']) {
    const res = await b.rpc(method, {}, null);
    const { result } = await res.json();
    assert.equal(result.resultType, 'complete');
    assert.equal(result.ttlMs, 0);
    assert.equal(result.cacheScope, 'private');
  }
  for (const version of [modern, '2025-03-26']) {
    const init = await (await b.rpc('initialize', { protocolVersion: version }, null)).json();
    assert.equal(init.result.protocolVersion, version);
    assert.equal(init.result.resultType, undefined);
    assert.deepEqual(init.result.capabilities, { tools: {}, events: {}, resources: {} });
  }
  const legacy = { 'mcp-protocol-version': '2025-03-26' };
  const catalog = await (await b.rpc('tools/list', {}, null, legacy)).json();
  assert.equal(catalog.result.resultType, undefined);
  assert.equal(catalog.result.tools.length, 17);
  const meta = { _meta: { 'io.modelcontextprotocol/protocolVersion': modern } };
  assert.equal((await (await b.rpc('ping', meta, null, legacy)).json()).result.resultType, 'complete');
  const notification = await b.fetch('/mcp', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
  assert.equal(notification.status, 202);
  assert.equal(await notification.text(), '');
  const probe = await b.fetch('/webhook', { method: 'HEAD' });
  assert.equal(probe.status, 405);
  assert.equal(probe.headers.get('allow'), 'POST');
  assert.equal(probe.headers.get('x-tg2dot-webhook'), '1');
  assert.equal((await b.webhook(message(2), 'wrong')).status, 403);
  assert.equal((await b.fetch('/webhook', { method: 'POST' })).status, 403);
  assert.equal((await b.webhook({ text: 'a'.repeat(262144) })).status, 413);
  assert.equal((await b.rpc('ping', {}, null, { origin: 'https://other.example.org' })).status, 403);
  assert.equal((await b.rpc('ping', {}, null, { origin })).status, 200);
  assert.equal((await b.rpc('tools/call', setup('bind_owner'), null)).status, 401);
  assert.equal(b.calls.length, 0);
});

test('compiled worker binds, verifies subscription, pins bot, pairs once and rotates only the same bot', async t => {
  const b = await bridge(t, { active: false });
  const catalog = async () => (await (await b.rpc('tools/list', {}, null)).json()).result.tools;
  const before = await catalog();
  const configure = (action, args = {}) => b.tool('bridge_setup', { action, ...args });
  assert.equal((await b.rpc('tools/call', { name: 'bridge_status' })).status, 403);
  assert.equal((await configure('bind_owner')).state, 'bound_private');
  assert.equal((await configure('bind_owner')).ok, true);
  assert.equal((await b.rpc('tools/call', setup('bind_owner'), 'other')).status, 403);
  assert.equal((await configure('activate')).error, 'active_subscription_required');
  assert.equal(b.calls.length, 0);
  assert.equal((await b.rpc('events/subscribe', delivery, 'other')).status, 403);
  const sub = await b.subscribe();
  assert.match(sub.id, /^sub_/);
  assert.equal(b.by('verify').length, 1);
  assert.match(b.by('verify')[0].headers.get('webhook-signature'), /^v1,/);
  assert.ok(!('site_origin' in before.find(tool => tool.name === 'bridge_setup').inputSchema.properties));
  for (const site_origin of ['https://other.example.org', 'https://localhost', 'https://127.1', 'http://bridge.org', 'https://a@b.org',
    'https://b.org:443', 'https://example.org/path', 'https://b.org?x']) {
    assert.equal((await configure('activate', { site_origin })).error, 'invalid_tool_arguments');
  }
  b.state.webhook = 'https://foreign.example.org/webhook';
  assert.equal((await configure('activate')).error, 'foreign_webhook');
  assert.equal(b.by('setWebhook').length, 0);
  let pinned;
  b.handlers.setWebhook = async ({ body }) => {
    pinned = await b.first('SELECT bot_id FROM installation');
    b.state.webhook = body.url;
    return ok(true);
  };
  const activate = await configure('activate', { force_replace_webhook: true });
  assert.equal(pinned.bot_id, 123);
  assert.equal(activate.state, 'awaiting_start');
  assert.deepEqual(b.by('setWebhook')[0].body, { url: origin + '/webhook', secret_token: secret(token),
    allowed_updates: ['message', 'callback_query'], max_connections: 4, drop_pending_updates: false });
  assert.equal((await configure('reinstall_webhook')).error, 'activate_and_pair_first');
  const start = new URL(activate.pairing_url).searchParams.get('start');
  assert.match(start, /^[a-f0-9]{64}$/);
  const row = () => b.first('SELECT * FROM installation');
  assert.equal((await row()).pairing_token_hash, createHash('sha256').update(start).digest('hex'));
  const text = '/start ' + start;
  for (const patch of [{ forward_date: 1 }, { forward_origin: {} }, { quote: {} }, { reply_to_message: {} },
    { external_reply: {} }, { business_connection_id: 'b' }, { from: { id: 5, is_bot: false } },
    { from: { id: 42, is_bot: true } }]) {
    assert.equal((await b.webhook(message(4, { text, ...patch }))).status, 200);
    assert.equal((await row()).owner_chat_id, null);
  }
  assert.equal(b.by('sendMessage').length, 0);
  await b.webhook(message(4, { text: '/start ' + 'x'.repeat(40) }));
  const hint = { chat_id: 42, text: 'Откройте свежую ссылку подключения из Dot' };
  assert.deepEqual(b.by('sendMessage').map(c => c.body), [hint]);
  await b.run('UPDATE installation SET pairing_expires_at=1, last_command_at=0');
  await b.webhook(message(5, { text }));
  assert.equal((await row()).owner_chat_id, null);
  assert.deepEqual(b.by('sendMessage').map(c => c.body), [hint, hint]);
  await b.run('UPDATE installation SET pairing_expires_at=?', activate.expires_at);
  for (const id of [6, 6, 7]) assert.equal((await b.webhook(message(id, { text }))).status, 200);
  assert.equal((await row()).owner_chat_id, 42);
  assert.equal((await row()).pairing_token_hash, null);
  assert.equal((await row()).pairing_update_id, 6);
  assert.equal(b.by('sendMessage').length, 3);
  assert.match(b.by('sendMessage')[2].body.text, /^Connected!/);
  assert.equal(b.by('event').length, 0);
  assert.equal((await configure('activate')).error, 'already_paired');
  assert.equal((await b.rpc('tools/call', setup('bind_owner'), 'other')).status, 403);
  assert.deepEqual(await catalog(), before);
  delete b.handlers.setWebhook;
  const rotated = '123:' + 'y'.repeat(32);
  await b.rotate(rotated);
  await b.run("UPDATE installation SET webhook_active=0, bot_username='old', updated_at=1");
  assert.equal((await configure('reinstall_webhook', { site_origin: 'https://other.example.org' })).error, 'invalid_tool_arguments');
  assert.equal((await configure('reinstall_webhook')).ok, true);
  assert.equal(b.by('setWebhook').at(-1).body.secret_token, secret(rotated));
  assert.equal((await row()).webhook_active, 1);
  assert.equal((await row()).bot_username, 'bridge_bot');
  assert.ok((await row()).updated_at > 1);
  assert.equal((await b.webhook(message(8))).status, 403);
  assert.equal((await b.webhook(message(8), secret(rotated))).status, 200);
  assert.equal(b.by('event').length, 1);
  b.state.bot = 456;
  await b.rotate('456:' + 'y'.repeat(32));
  assert.equal((await configure('reinstall_webhook')).error, 'bot_identity_changed');
  assert.equal(b.by('setWebhook').length, 2);
});

test('status, guide, readback and owner-only operations redact secrets and escape HTML', async t => {
  const b = await bridge(t);
  for (const [user, expected] of [[null, 401], ['other', 403], ['owner', 200]]) {
    const response = await b.rpc('resources/read', guide, user);
    assert.equal(response.status, expected);
    if (expected === 200) assert.match((await response.json()).result.contents[0].text, /ambiguous/);
    const headers = user ? { 'oai-authenticated-user-id': user } : {};
    assert.equal((await b.fetch('/api/status', { headers })).status, expected);
  }
  assert.equal((await b.fetch('/')).headers.get('location'), '/signin-with-chatgpt?return_to=%2F');
  assert.equal((await b.fetch('/', { headers: { 'oai-authenticated-user-id': 'other' } })).status, 403);
  await b.run('UPDATE installation SET bot_username=?', '<i>evil</i>');
  const page = await b.fetch('/', { headers: userHeader });
  assert.match(page.headers.get('content-security-policy'), /default-src 'none'/);
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  assert.match(await page.text(), /&lt;i&gt;evil/);
  const missing = await b.fetch('/unknown');
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('cache-control'), 'no-store');
  assert.equal(missing.headers.get('x-content-type-options'), 'nosniff');
  b.handlers.getWebhookInfo = () => ok({ url: origin + '/' + token, last_error_message: encodeURIComponent(token) });
  const status = await b.tool('bridge_status', { check_telegram: true });
  assert.equal(status.telegram.last_error_message, '[redacted]');
  assert.ok(!JSON.stringify(status).includes(token));
  for (const key of ['chat_id', 'thread_id', 'url', 'file_id']) {
    assert.equal((await b.tool('bridge_status', { [key]: 'x' })).error, 'invalid_tool_arguments');
  }
});

test('large requests admitted only for authenticated artifact calls', async t => {
  const b = await bridge(t);
  await b.seed();
  const args = { event_id: 'e', files: [{ filename: 'a.pdf', mime_type: 'application/pdf',
    data_base64: Buffer.from('%PDF-' + 'x'.repeat(65536)).toString('base64') }] };
  const params = { name: 'telegram_send_artifact', arguments: args };
  assert.equal((await b.rpc('tools/call', params, null)).status, 413);
  assert.equal((await b.rpc('tools/call', params, 'other')).status, 413);
  assert.equal((await b.rpc('tools/call', { ...params, name: 'telegram_reply' })).status, 413);
  assert.equal((await b.rpc('ping', params)).status, 413);
  assert.equal((await b.rpc('tools/call', { ...params, large: 'x'.repeat(1520435) })).status, 413);
  assert.equal((await b.tool(params.name, args)).status, 'sent');
  assert.equal(b.by('sendDocument').length, 1);
});

test('activation refresh invalidates stale links before the network call and requires webhook readback', async t => {
  const b = await bridge(t, { active: false });
  await b.tool('bridge_setup', { action: 'bind_owner' });
  await b.subscribe();
  const activate = () => b.tool('bridge_setup', { action: 'activate' });
  const first = await activate();
  const old = new URL(first.pairing_url).searchParams.get('start');
  let during;
  b.handlers.setWebhook = async () => {
    during = await b.first('SELECT state, pairing_token_hash FROM installation');
    b.state.webhook = '';
    return ok(true);
  };
  assert.equal((await activate()).error, 'webhook_not_confirmed');
  assert.deepEqual(during, { state: 'activating', pairing_token_hash: null });
  assert.equal((await b.tool('bridge_setup', { action: 'reinstall_webhook' })).error, 'activate_and_pair_first');
  assert.equal(b.by('setWebhook').length, 2);
  await b.webhook(message(20, { text: '/start ' + old }));
  assert.equal((await b.first('SELECT owner_chat_id FROM installation')).owner_chat_id, null);
  delete b.handlers.setWebhook;
  assert.equal((await activate()).state, 'awaiting_start');
});

test('local bot identity gates read and send without getMe or Telegram traffic', async t => {
  const b = await bridge(t);
  await b.seed();
  await b.run('UPDATE installation SET bot_id=999');
  for (const [name, args] of [
    ['telegram_read_message', {}], ['telegram_read_attachment', {}], ['telegram_reply', { action: 'send', text: 'no' }],
    ['telegram_response_status', { action: 'begin' }], ['telegram_request_approval', { action: 'request', description: 'test' }],
  ]) assert.equal((await b.tool(name, { event_id: 'e', ...args })).error, 'bot_identity_changed');
  assert.equal((await b.first('SELECT read_at FROM messages')).read_at, null);
  assert.equal(b.calls.length, 0);
});

test('HTTP methods, JSON type, deep input and invalid RPC ids are guarded before D1', async t => {
  const b = await bridge(t, { active: false, migrate: false });
  for (const [path, method, allow] of [['/mcp', 'GET', 'POST'], ['/', 'POST', 'GET'], ['/api/status', 'HEAD', 'GET']]) {
    const res = await b.fetch(path, { method });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), allow);
  }
  const post = (body, type = 'application/json; charset=utf-8') =>
    b.fetch('/mcp', { method: 'POST', body, headers: { 'content-type': type } });
  assert.equal((await post('{}', 'text/plain')).status, 415);
  const deep = '['.repeat(30000) + ']'.repeat(30000);
  assert.equal((await post(deep)).status, 400);
  const bad = await post('{"jsonrpc":"2.0","method":"ping","id":' + deep + '}');
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).id, null);
});

test('reinstall persists confirmation only after readback and preserves a known bot username', async t => {
  const b = await bridge(t);
  await b.run("UPDATE installation SET site_origin=?,bot_username='known_bot',updated_at=1", origin);
  b.handlers.getMe = () => ok({ id: 123, is_bot: true });
  b.handlers.setWebhook = () => ok(true);
  const reinstall = () => b.tool('bridge_setup', { action: 'reinstall_webhook' });
  const snapshot = () => b.first('SELECT bot_username, webhook_active, updated_at FROM installation');
  assert.equal((await reinstall()).error, 'webhook_not_confirmed');
  assert.deepEqual(await snapshot(), { bot_username: 'known_bot', webhook_active: 0, updated_at: 1 });
  delete b.handlers.setWebhook;
  assert.equal((await reinstall()).ok, true);
  const row = await snapshot();
  assert.equal(row.bot_username, 'known_bot');
  assert.equal(row.webhook_active, 1);
  assert.ok(row.updated_at > 1);
});

test('private standalone /start hints only while awaiting pairing and never grants access', async t => {
  const b = await bridge(t, { active: false });
  await b.tool('bridge_setup', { action: 'bind_owner' });
  await b.subscribe();
  const start = (id, extra) => message(id, { text: '/start', ...extra });
  await b.webhook(start(1));
  const link = await b.tool('bridge_setup', { action: 'activate' });
  const text = '/start ' + new URL(link.pairing_url).searchParams.get('start');
  const stranger = { chat: { type: 'private', id: 73 }, from: { id: 73, is_bot: false } };
  assert.equal((await b.webhook(start(2), 'wrong')).status, 403);
  let id = 2;
  for (const patch of [{ forward_origin: {} }, { forward_date: 1 }, { forward_sender_name: 'hidden' }, { quote: {} }, { reply_to_message: {} },
    { entities: [{ type: 'blockquote', offset: 0, length: 6 }] }, { external_reply: {} }, { edit_date: 1 },
    { chat: { type: 'group', id: 42 } }, { from: stranger.from }, { from: { id: 42, is_bot: true } },
    { text: '/starter' }, { text: 'try /start' }, { text: '/help' }, { text: 'hello' }]) {
    await b.webhook(start(++id, patch));
  }
  assert.equal(b.by('sendMessage').length, 0);
  const plain = start(++id, { message_thread_id: 8 });
  assert.equal((await b.webhook(plain)).status, 200);
  const hint = 'Откройте свежую ссылку подключения из Dot';
  const replies = () => b.by('sendMessage').map(c => c.body);
  assert.deepEqual(replies(), [{ chat_id: 42, message_thread_id: 8, text: hint }]);
  await b.webhook(plain);
  await b.webhook(start(++id, stranger));
  assert.equal(replies().length, 1);
  await b.run('UPDATE installation SET last_command_at=0');
  await b.webhook(start(++id, { text: '/start bad' }));
  assert.deepEqual(replies()[1], { chat_id: 42, text: hint });
  assert.equal((await b.first('SELECT owner_chat_id FROM installation')).owner_chat_id, null);
  await b.webhook(start(++id, { text }));
  assert.match(replies()[2].text, /^Connected!/);
  await b.webhook(start(++id, stranger));
  await b.webhook(start(++id, { ...stranger, text }));
  await b.webhook(message(++id, stranger));
  assert.equal(replies().length, 3);
  assert.equal((await b.first('SELECT owner_chat_id FROM installation')).owner_chat_id, 42);
  assert.equal((await b.first('SELECT COUNT(*) AS n FROM messages')).n, 0);
  assert.equal(b.by('event').length, 0);
  await b.webhook(start(++id));
  assert.ok(replies()[3].reply_markup);
});
