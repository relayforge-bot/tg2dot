import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { Miniflare, Response } from 'miniflare';

export const origin = 'https://bridge.example.org';
export const token = '123:' + 'x'.repeat(32);
export const secret = value => createHmac('sha256', value).update('tg2dot-webhook-v1').digest('base64url');
export const modern = '2026-07-28';
export const delivery = {
  name: 'telegram.message',
  delivery: { url: 'https://hooks.example.org/event', mode: 'webhook', secret: 'whsec_' + Buffer.alloc(32, 1).toString('base64') },
};
const contents = readFileSync(new URL('../dist/server/index.js', import.meta.url), 'utf8');
const migrations = ['0000_init.sql','0001_group_modes.sql','0002_group_image_claim.sql','0003_group_context.sql','0004_group_intent.sql','0005_group_onboarding.sql','0006_group_history_images.sql','0007_group_bot_history.sql','0008_group_bot_budget.sql'].map(name => readFileSync(new URL('../dist/.openai/drizzle/'+name, import.meta.url), 'utf8'));
export const ok = result => Response.json({ ok: true, result });
export const fail = (status, description) => Response.json({ ok: false, error_code: status, description }, { status });
export const sent = (overrides = {}) => ({ chat: { id: 42 }, message_id: 400, date: 1030, ...overrides });
export const message = (update_id, extra = {}) => ({
  update_id, message: { message_id: update_id, date: Math.floor(Date.now() / 1000), chat: { type: 'private', id: 42 },
    from: { id: 42, is_bot: false }, text: 'hello', ...extra },
});
export const callback = (data, extra = {}) => ({
  update_id: 999, callback_query: { id: 'q', from: { id: 42 }, data, message: sent({
    date: Math.floor(Date.now() / 1000), from: { id: 123, is_bot: true },
  }), ...extra },
});

export async function bridge(t, { active = true, migrate = true, initialToken = token, nimKey = 'test-nim-key', typesafeKey = 'test-typesafe-key' } = {}) {
  const calls = [], handlers = {}, threads = new Map();
  const state = { bot: 123, webhook: '' };
  const by = method => calls.filter(c => c.method === method);
  async function handler(req) {
    const url = new URL(req.url);
    const hook = req.url === delivery.delivery.url;
    if((url.hostname==='integrate.api.nvidia.com' && ['/v1/systemone','/v1/decisions'].includes(url.pathname)) || url.hostname==='api.typesafe.ai') {
      const call={method:'decision',body:await req.json(),headers:req.headers,url:req.url};calls.push(call);
      return handlers.decision?handlers.decision(call):Response.json({answers:{reply:{type:'noul',noul:.5}}});
    }
    if(url.hostname==='integrate.api.nvidia.com') {
      const call={method:'nim',body:await req.json(),headers:req.headers};calls.push(call);
      return handlers.nim?handlers.nim(call):Response.json({choices:[{message:{content:'摘要：活动在周日下午两点举行。'}}]});
    }
    if (!hook && url.hostname !== 'api.telegram.org') return fail(500);
    const file = url.pathname.startsWith('/file/');
    const form = req.headers.get('content-type')?.startsWith('multipart/');
    const body = file ? {} : form ? Object.fromEntries(await req.formData()) : await req.json();
    const method = file ? 'download' : hook ? body.type === 'verification' ? 'verify' : 'event' : url.pathname.split('/').at(-1);
    const call = { method, body, headers: req.headers };
    calls.push(call);
    if (handlers[method]) return handlers[method](call);
    switch (method) {
      case 'verify': return Response.json({ challenge: body.challenge });
      case 'event': return new Response(null, { status: 204 });
      case 'getMe': return ok({ id: state.bot, username: 'bridge_bot', is_bot: true });
      case 'getWebhookInfo': return ok({ url: state.webhook, pending_update_count: 0 });
      case 'setWebhook': state.webhook = body.url; return ok(true);
      case 'sendMediaGroup': return ok(JSON.parse(body.media).map((_, i) =>
        sent({ message_id: 400 + i, message_thread_id: Number(body.message_thread_id) || undefined })));
      case 'sendMessage': case 'sendRichMessage': {
        const result = sent({ message_thread_id: body.message_thread_id });
        threads.set(result.message_id, result.message_thread_id);
        return ok(result);
      }
      case 'editMessageText': return ok(sent({ message_id: body.message_id, message_thread_id: threads.get(body.message_id) }));
      default: return ok(sent({ message_thread_id: Number(body.message_thread_id) || undefined }));
    }
  }
  const config = value => ({
    workers: [{ config: {
      name: 'bridge', compatibilityDate: '2026-09-01', compatibilityFlags: ['global_fetch_strictly_public'],
      manifest: { mainModule: 'index.js', modules: { 'index.js': { type: 'esm', contents } } },
      env: { DB: { type: 'd1', id: 'DB' }, ...(value && { TELEGRAM_BOT_TOKEN: { type: 'text', value } }), ...(nimKey && { NVIDIA_NIM_API_KEY:{type:'text',value:nimKey} }), ...(typesafeKey && { TYPESAFE_API_KEY:{type:'text',value:typesafeKey} }) },
    }, dev: { outboundService: { type: 'fetcher', handler } } }],
  });
  const mf = new Miniflare(config(initialToken));
  const dispose = () => mf.dispose();
  let db;
  try {
    db = await mf.getD1Database('DB');
    if (migrate) for (const sql of migrations) await db.batch(sql.split('--> statement-breakpoint').map(s => db.prepare(s.trim())));
  } catch (error) {
    await dispose();
    throw error;
  }
  t?.after(dispose);
  const fetch = (path, init) => mf.dispatchFetch(origin + path, { redirect: 'manual', ...init });
  const rpc = (method, params = {}, user = 'owner', headers = {}) => fetch('/mcp', {
    method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    headers: { 'content-type': 'application/json', ...(user && { 'oai-authenticated-user-id': user }), 'mcp-protocol-version': modern, ...headers },
  });
  async function tool(name, args = {}) {
    const res = await rpc('tools/call', { name, arguments: args });
    assert.equal(res.status, 200);
    const { result } = await res.json();
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    assert.equal(!!result.isError, result.structuredContent.ok === false);
    return result.structuredContent;
  }
  const webhook = (body, key = secret(token)) => fetch('/webhook', {
    method: 'POST', headers: { 'x-telegram-bot-api-secret-token': key }, body: JSON.stringify(body),
  });
  async function subscribe() {
    const res = await rpc('events/subscribe', delivery);
    const json = await res.json();
    assert.equal(res.status, 200, json.error?.message);
    return json.result;
  }
  const run = (query, ...args) => db.prepare(query).bind(...args).run();
  const first = (query, ...args) => db.prepare(query).bind(...args).first();
  async function seed(id = 'e', thread = null, fields = {}) {
    await run(`INSERT INTO messages (event_id,update_id,message_id,topic_key,thread_id,message_type,
      message_date,received_at,delivery_state,attachments_json) VALUES(?,?,?,?,?,'text',1000,?,?,?)`,
      id, fields.id ?? 10, fields.id ?? 10, thread ? 'thread:' + thread : 'general', thread, fields.time ?? Date.now(),
      fields.state ?? 'delivered', fields.attachments ? JSON.stringify(fields.attachments) : null);
  }
  if (active) {
    await run(`INSERT INTO installation (id,owner_user_id,bot_id,owner_chat_id,pairing_update_id,state,updated_at)
      VALUES(1,'owner',123,42,1,'active',?)`, Date.now());
  }
  return { dispose, fetch, rpc, tool, by, calls, handlers, state, get db() { return db; }, run, first, seed, webhook, subscribe,
    async rotate(value) {
      await mf.setOptions(config(value));
      db = await mf.getD1Database('DB');
    } };
}
