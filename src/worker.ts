import { getInstallation, type Env } from './db.ts';
import { authenticatedUser, bridgeStatus, handleMcp } from './mcp.ts';
import { BodyTooLarge, boundedJson, handleTelegramWebhook } from './webhook.ts';

const normalLimit = 64 * 1024;
const artifactLimit = 1_520_435;

function empty(status: number, headers?: HeadersInit) {
  return new Response(null, { status, headers });
}

async function mcp(request: Request, env: Env, ctx: ExecutionContext) {
  const origin = request.headers.get('Origin');
  if (origin !== null && origin !== new URL(request.url).origin) return empty(403);
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')) return empty(415);
  const user = authenticatedUser(request);
  let parsed;
  try {
    parsed = await boundedJson(request, normalLimit, user ? {
      limit: artifactLimit, authorize: async () => (await getInstallation(env.DB))?.owner_user_id === user,
    } : undefined);
  } catch (err) {
    if (err instanceof BodyTooLarge) return empty(413);
    return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, { status: 400 });
  }
  const { value, size } = parsed;
  if (size > normalLimit && !(value?.method === 'tools/call' && ['telegram_send_artifact','telegram_send_group_image'].includes(value.params?.name))) {
    return empty(413);
  }
  return handleMcp(request, env, ctx, value);
}

const escapeHtml = (value: unknown) => String(value ?? '—').replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');

async function status(request: Request, env: Env, html: boolean) {
  const user = authenticatedUser(request);
  if (!user) return html ? empty(302, { Location: '/signin-with-chatgpt?return_to=%2F' }) : empty(401);
  const inst = await getInstallation(env.DB);
  if (inst?.owner_user_id !== user) return empty(403);
  const snapshot = await bridgeStatus(env, inst);
  if (!html) return Response.json(snapshot);
  const { installation, queue, subscription, reply_latency } = snapshot;
  const metrics = [
    ['Bot', installation.bot_username], ['State', installation.state],
    ['Subscription', subscription?.active ? 'active' : 'inactive'],
    ['Pending', queue.pending], ['Delivering', queue.delivering], ['Failed', queue.failed],
    ['Median reply time (s)', reply_latency.p50_s],
  ];
  const rows = metrics.map(([label, value]) =>
    '<dt>' + escapeHtml(label) + '</dt><dd>' + escapeHtml(value) + '</dd>').join('');
  const style = `body{font:1rem/1.5 system-ui;margin:8vh auto;padding:0 1rem;max-width:34rem;color-scheme:light dark}
    dl{display:grid;grid-template-columns:auto 1fr;gap:.8rem}dd{text-align:right;font-weight:600;overflow-wrap:anywhere}`;
  const nonce = crypto.randomUUID();
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <title>tg2dot</title><style nonce="` + nonce + `">` + style + `</style>
    <main><h1>tg2dot</h1><dl>` + rows + `</dl></main></html>`, { headers: {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; style-src 'nonce-" + nonce + "'",
    'Referrer-Policy': 'no-referrer',
  } });
}

async function route(request: Request, env: Env, ctx: ExecutionContext) {
  const path = new URL(request.url).pathname;
  switch (request.method + ' ' + path) {
    case 'POST /webhook': return handleTelegramWebhook(request, env, ctx);
    case 'HEAD /webhook': return empty(405, { Allow: 'POST', 'x-tg2dot-webhook': '1' });
    case 'POST /mcp': return mcp(request, env, ctx);
    case 'GET /api/status': return status(request, env, false);
    case 'GET /': return status(request, env, true);
    default:
      if (path === '/mcp') return empty(405, { Allow: 'POST' });
      if (path === '/api/status' || path === '/') return empty(405, { Allow: 'GET' });
      return empty(404);
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // Never serialize exceptions — transport and storage errors can contain credentials.
    const response = await route(request, env, ctx).catch(() => empty(500));
    response.headers.set('Cache-Control', 'no-store');
    response.headers.set('X-Content-Type-Options', 'nosniff');
    return response;
  },
};
