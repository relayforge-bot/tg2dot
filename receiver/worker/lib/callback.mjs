import { persistRelayProof } from './delivery-status.mjs';
import { ATTACHMENT_LIMIT_BYTES } from './message-attachments.mjs';
/** Owner-bound Telegram event delivery; adapted from the reviewed synthetic callback core. */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';
import {validateReceiptV2,validateRoute,canonicalJson} from '../../../shared/ux-contract.mjs';
export const MAX_ATTEMPTS = 24;
const DEFAULT_TTL = 86_400_000, MAX_TTL = 604_800_000;
export const BINDING = Object.freeze({ botId: 100000002, chatId: 100000001, senderId: 100000001 });
export const publicFetchConfirmed = () => globalThis.Cloudflare?.compatibilityFlags?.global_fetch_strictly_public === true;
export const normalizeWebhookSecret = value => typeof value === 'string' ? value.trim() : '';
export const validWebhookSecret = value => /^[A-Za-z0-9_-]{32,256}$/.test(normalizeWebhookSecret(value));
export const validEventId = value => typeof value === 'string' && /^evt_tg_[a-f0-9]{64}$/.test(value);
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const empty = value => object(value) && Object.keys(value).length === 0;
class EventError extends Error { constructor(reason, code = -32015) { super(reason); this.reason = reason; this.code = code; } }
const reject = (reason, code) => { throw new EventError(reason, code); };
const reason = error => error instanceof EventError ? error.reason : 'receiver_storage_unavailable';
const context = dependencies => ({ ...dependencies, webhookSecret: normalizeWebhookSecret(dependencies.webhookSecret), fetcher: dependencies.fetcher ?? fetch, now: dependencies.now ?? Date.now });
const ownerFor = db => db.prepare('SELECT user_id,bootstrap_sealed FROM receiver_owner WHERE singleton=1').first();
const subscriptionFor = ctx => ctx.db.prepare('SELECT * FROM receiver_subscription WHERE singleton=1 AND user_id=?').bind(ctx.userId).first();
const controlFor = ctx => ctx.db.prepare('SELECT * FROM receiver_control WHERE singleton=1 AND user_id=?').bind(ctx.userId).first();
async function checkOwner(ctx) { const owner = await ownerFor(ctx.db); if (!ctx.userId || owner?.user_id !== ctx.userId || owner.bootstrap_sealed !== 1) reject('receiver_owner_required', -32003); }
function callbackUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 2048) reject('invalid_callback_url', -32602);
  let url; try { url = new URL(raw); } catch { reject('invalid_callback_url', -32602); }
  const h = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || (url.port && url.port !== '443') || h.includes(':') || /^\d+(\.\d+)*$/.test(h) || !h.includes('.') || h.endsWith('.') || /(^|\.)(localhost|local|internal|invalid|test)$/.test(h)) reject('invalid_callback_url', -32602);
  return url.href;
}
function signingKey(secret) {
  if (typeof secret !== 'string' || !/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret)) reject('invalid_signing_secret', -32602);
  const key = Buffer.from(secret.slice(6), 'base64');
  if (key.length < 24 || key.length > 64 || key.toString('base64') !== secret.slice(6)) reject('invalid_signing_secret', -32602);
  return key;
}
function validate(params, subscribe) {
  if (!object(params) || params.name !== 'telegram.message') reject('invalid_event', -32602);
  if (!empty(params.arguments ?? {})) reject('invalid_arguments', -32602);
  if (!object(params.delivery) || params.delivery.mode !== 'webhook' || Object.keys(params.delivery).some(k => !['mode', 'url', 'secret'].includes(k))) reject('invalid_delivery', -32602);
  if (params.cursor !== undefined && params.cursor !== null) reject('replay_not_supported', -32602);
  const url = callbackUrl(params.delivery.url); if (subscribe) signingKey(params.delivery.secret);
  if (params.ttlMs !== undefined && params.ttlMs !== null && (!Number.isSafeInteger(params.ttlMs) || params.ttlMs < 1)) reject('invalid_lifetime', -32602);
  return { url, secret: subscribe ? params.delivery.secret : null, ttl: Math.min(params.ttlMs ?? DEFAULT_TTL, MAX_TTL) };
}
// Default preserves every existing telegram.message subscription ID byte.
const identity = (userId, url, name = 'telegram.message') => 'sub_' + createHash('sha256').update(JSON.stringify([userId, url, name, {}])).digest('hex');
const leaseCondition = 'EXISTS (SELECT 1 FROM receiver_lease WHERE singleton=1 AND holder=? AND expires_at>?)';
async function withLock(ctx, work) {
  const holder = crypto.randomUUID(), now = ctx.now();
  const lock = await ctx.db.prepare('INSERT INTO receiver_lease (singleton,holder,expires_at) VALUES (1,?,?) ON CONFLICT(singleton) DO UPDATE SET holder=excluded.holder,expires_at=excluded.expires_at WHERE receiver_lease.expires_at < ?').bind(holder, now + 60_000, now).run();
  if (Number(lock.meta?.changes) !== 1) reject('receiver_operation_in_progress');
  ctx.holder = holder;
  try { return await work(); } finally { await ctx.db.prepare('DELETE FROM receiver_lease WHERE singleton=1 AND holder=?').bind(holder).run(); }
}
async function checkLease(ctx) {
  const lease = await ctx.db.prepare('SELECT holder,expires_at FROM receiver_lease WHERE singleton=1').first();
  if (lease?.holder !== ctx.holder || lease.expires_at <= ctx.now()) reject('receiver_lease_lost');
}
async function fencedWrite(ctx, query, args, required = true) {
  await checkLease(ctx);
  const result = await ctx.db.prepare(query.replace('$FENCE', leaseCondition)).bind(...args, ctx.holder, ctx.now()).run();
  if (required && Number(result.meta?.changes) !== 1) reject('receiver_lease_lost');
  await checkLease(ctx); return result;
}
async function activeSubscription(ctx) {
  await checkOwner(ctx);
  const row = await subscriptionFor(ctx);
  if (!row || row.state !== 'active' || !row.secret || !row.url) reject('subscription_inactive');
  if (row.expires_at <= ctx.now()) reject('subscription_expired');
  if (!publicFetchConfirmed()) reject('callback_transport_unverified');
  return row;
}
async function discard(response) { try { await response.body?.cancel(); } catch { /* Preserve authoritative HTTP outcome. */ } }
async function signedPost(subscription, body, id, ctx, verification = false) {
  await checkOwner(ctx); await checkLease(ctx);
  const current = await subscriptionFor(ctx);
  if (current?.id !== subscription.id || current.state === 'closed' || (!verification && (current.state !== 'active' || current.expires_at <= ctx.now()))) reject('subscription_inactive');
  await checkLease(ctx);
  if (!publicFetchConfirmed()) reject('callback_transport_unverified');
  const url = callbackUrl(subscription.url), timestamp = String(Math.floor(ctx.now() / 1000)), signed = id + '.' + timestamp + '.' + body;
  const secrets = [subscription.secret]; if (subscription.previous_secret && subscription.previous_until > ctx.now()) secrets.push(subscription.previous_secret);
  const signature = secrets.map(secret => 'v1,' + createHmac('sha256', signingKey(secret)).update(signed).digest('base64')).join(' ');
  const { fetcher } = ctx; // Workers fetch must not be invoked as a context-object method.
  try {
    return await fetcher(url, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8000), headers: { 'content-type': 'application/json', 'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': signature, 'X-MCP-Subscription-Id': subscription.id }, body });
  } catch { reject('callback_network_uncertain'); }
}
async function limitedJson(response) {
  const reader = response.body?.getReader(), parts = []; let size = 0;
  if (reader) while (true) { const p = await reader.read(); if (p.done) break; size += p.value.byteLength; if (size > 4096) { await reader.cancel(); reject('challenge_failed'); } parts.push(p.value); }
  const data = new Uint8Array(size); let offset = 0; for (const p of parts) { data.set(p, offset); offset += p.length; }
  try { return JSON.parse(new TextDecoder().decode(data)); } catch { reject('challenge_failed'); }
}
async function verify(subscription, ctx) {
  const challenge = crypto.randomUUID() + crypto.randomUUID(), body = JSON.stringify({ type: 'verification', challenge });
  const response = await signedPost(subscription, body, 'verify_' + crypto.randomUUID(), ctx, true);
  if (!response.ok) { await discard(response); reject(response.status >= 500 ? 'http_5xx' : response.status >= 400 ? 'http_4xx' : 'challenge_failed'); }
  const echoed = (await limitedJson(response))?.challenge;
  const expected = Buffer.from(challenge), actual = typeof echoed === 'string' ? Buffer.from(echoed) : Buffer.alloc(0);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) reject('challenge_failed');
}
export async function eventLifecycle(method, params, dependencies) {
  const ctx = context(dependencies);
  try {
    await checkOwner(ctx);
    if (!['events/subscribe', 'events/unsubscribe'].includes(method)) reject('invalid_event_method', -32601);
    if (method === 'events/subscribe' && !publicFetchConfirmed()) reject('callback_transport_unverified');
    const input = validate(params, method === 'events/subscribe'), id = identity(ctx.userId, input.url, params.name);
    return { value: await withLock(ctx, async () => {
      await checkOwner(ctx); let row = await subscriptionFor(ctx);
      if (method === 'events/unsubscribe') {
        if (row?.id === id) await fencedWrite(ctx, "UPDATE receiver_subscription SET state='closed',secret=NULL,previous_secret=NULL,previous_until=NULL,url=NULL WHERE singleton=1 AND user_id=? AND $FENCE", [ctx.userId]);
        return {};
      }
      const now = ctx.now();
      if (row && row.state !== 'closed' && row.id !== id) reject('only_one_receiver_subscription', -32012);
      if (row?.state === 'closed') { await fencedWrite(ctx, 'DELETE FROM receiver_subscription WHERE singleton=1 AND user_id=? AND $FENCE', [ctx.userId]); row = null; }
      if (!row) {
        await fencedWrite(ctx, "INSERT INTO receiver_subscription (singleton,user_id,id,url,state,verification_window_started_at,expires_at,verification_attempts) SELECT 1,?,?,?,'pending',?,?,0 WHERE $FENCE", [ctx.userId, id, input.url, now, now + input.ttl]);
        row = await subscriptionFor(ctx);
      }
      const cached = row.state === 'active' && row.secret === input.secret && row.verified_at > now - 120_000;
      if (!cached) {
        const recent = row.verification_window_started_at > now - 120_000;
        if (recent && row.verification_attempts >= 3) reject('verification_attempt_limit');
        await fencedWrite(ctx, 'UPDATE receiver_subscription SET verification_attempts=?,verification_window_started_at=? WHERE singleton=1 AND user_id=? AND $FENCE', [recent ? row.verification_attempts + 1 : 1, recent ? row.verification_window_started_at : now, ctx.userId]);
        await verify({ id, url: input.url, secret: input.secret }, ctx);
      }
      const rotated = row.secret && row.secret !== input.secret;
      const previous = rotated ? row.secret : row.previous_until > now ? row.previous_secret : null;
      const until = rotated ? now + 120_000 : row.previous_until > now ? row.previous_until : null;
      await fencedWrite(ctx, "UPDATE receiver_subscription SET state='active',secret=?,previous_secret=?,previous_until=?,expires_at=?,verified_at=? WHERE singleton=1 AND user_id=? AND $FENCE", [input.secret, previous ?? null, until ?? null, now + input.ttl, cached ? row.verified_at : now, ctx.userId]);
      return { id, refreshBefore: new Date(now + input.ttl).toISOString(), cursor: null, truncated: false };
    }) };
  } catch (e) { return { error: { code: e instanceof EventError ? e.code : -32603, message: reason(e), data: { reason: reason(e) } } }; }
}
export async function armReceiver(args, dependencies) {
  const ctx = context(dependencies);
  try {
    if (!object(args) || args.activate_approved !== true || Object.keys(args).length !== 1) reject('activation_approval_required', -32602);
    await checkOwner(ctx); if (!validWebhookSecret(ctx.webhookSecret)) reject('webhook_secret_missing');
    return await withLock(ctx, async () => {
      await activeSubscription(ctx); const at = Math.floor(ctx.now() / 1000);
      await fencedWrite(ctx, 'INSERT OR IGNORE INTO receiver_control (singleton,user_id,accept_after,armed_at) SELECT 1,?,?,? WHERE $FENCE', [ctx.userId, at, at], false);
      const row = await controlFor(ctx); if (!row) reject('receiver_owner_required');
      return { ok: true, armed: true, accept_after: row.accept_after };
    });
  } catch (e) { return { ok: false, code: reason(e) }; }
}
function validItem(item) { return object(item) && Number.isSafeInteger(item.updateId) && item.updateId >= 0 && Number.isSafeInteger(item.messageId) && item.messageId > 0 && Number.isSafeInteger(item.messageDate) && item.messageDate > 0 && typeof item.text === 'string' && item.text.length <= ((item.kind??'text')==='text'?16384:1024) && (item.text.length > 0 || (Array.isArray(item.attachments) && item.attachments.length === 1)) && (item.kind === undefined || ['text','photo','document','voice','audio','video','video_note'].includes(item.kind)) && (item.attachments === undefined || (Array.isArray(item.attachments) && item.attachments.length <= 1 && JSON.stringify(item.attachments).length <= 2048)) && (item.context === undefined || (object(item.context) && JSON.stringify(item.context).length <= 16384)); }
const deliveryFor = (ctx, id) => ctx.db.prepare('SELECT * FROM telegram_updates WHERE update_id=? AND user_id=?').bind(id, ctx.userId).first();
const backoff = attempts => Math.min(300_000, 1000 * 2 ** Math.min(attempts - 1, 20));
function retryDelay(header, now) {
  if (!header) return 0;
  const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - now;
  // Never shorten a long refusal into an early retry.
  if (ms > 86_400_000) return null;
  return Number.isFinite(ms) ? Math.max(0, ms) : 300000;
}

/** Deliver one already-admitted durable event under its existing lease. */
async function deliverStoredEvent(row, subscription, ctx) {
  if (row.state === 'accepted') return { status: 200, event_id: row.event_id, duplicate: true };
  if (row.state === 'sending' || row.result_code === 'callback_network_uncertain') return {status:503,code:'delivery_outcome_uncertain'};
  if (row.state === 'failed') return { status: 503, code: row.result_code ?? 'delivery_failed' };
  if (row.attempts >= MAX_ATTEMPTS) {
    await fencedWrite(ctx, "UPDATE telegram_updates SET state='failed',result_code='delivery_outcome_uncertain' WHERE update_id=? AND user_id=? AND subscription_id=? AND $FENCE", [row.update_id, ctx.userId, subscription.id]);
    return { status: 503, code: 'delivery_outcome_uncertain' };
  }
  if (row.next_attempt_at && row.next_attempt_at > ctx.now()) return { status: 503, code: 'delivery_backoff', retry_after: Math.ceil((row.next_attempt_at - ctx.now()) / 1000) };
  const activeFence = "EXISTS (SELECT 1 FROM receiver_subscription WHERE singleton=1 AND id=? AND state='active' AND expires_at>?)";
  const activeArgs = [subscription.id,ctx.now()];
  await fencedWrite(ctx, "UPDATE telegram_updates SET state='sending',attempts=attempts+1 WHERE update_id=? AND user_id=? AND subscription_id=? AND attempts=? AND attempts<24 AND " + activeFence + " AND $FENCE", [row.update_id, ctx.userId, subscription.id, row.attempts, ...activeArgs]);
  // Attempt includes signedPost preflight checks; response time means HTTP headers
  // received, not platform dispatch or model reading. Persist in existing write.
  const callbackStarted = ctx.now(); let callbackResponse = null;
  let advisedDelay = 0, status = null, code = 'callback_network_uncertain', accepted = false, retry = true;
  try {
    const response = await signedPost(subscription, row.envelope, row.event_id, ctx, false); callbackResponse = ctx.now(); status = response.status; accepted = response.ok;
    retry = status === 429 || status >= 500;
    if (retry) advisedDelay = retryDelay(response.headers?.get('retry-after'), callbackResponse);
    code = accepted ? null : status >= 300 && status < 400 ? 'callback_redirect_refused' : 'callback_rejected';
    if (advisedDelay === null) { retry = false; code = 'retry_after_exceeded'; }
    await discard(response);
  } catch (e) { code = reason(e); retry = false; }
  const attempts = row.attempts + 1, state = accepted ? 'accepted' : retry && attempts < MAX_ATTEMPTS ? 'pending' : 'failed';
  const next = state === 'pending' ? ctx.now() + Math.max(backoff(attempts), advisedDelay) : null;
  if (retry && !accepted && attempts >= MAX_ATTEMPTS) code = 'delivery_attempt_limit';
  await fencedWrite(ctx, 'UPDATE telegram_updates SET state=?,result_code=?,http_status=?,next_attempt_at=?,callback_attempt_started_at_ms=?,callback_response_at_ms=?,first_callback_accepted_at_ms=COALESCE(first_callback_accepted_at_ms,?) WHERE update_id=? AND user_id=? AND subscription_id=? AND $FENCE', [state, code, status, next, callbackStarted, callbackResponse, accepted ? callbackResponse : null, row.update_id, ctx.userId, subscription.id]);
  const quickRetry = ctx.relayProof && ctx.pause && attempts === 1 && next && advisedDelay <= 1000;
  return { ...(quickRetry ? { retry_at: next } : {}), status: accepted ? 200 : 503, ...(accepted ? { event_id: row.event_id } : { code, ...(next ? { retry_after: Math.ceil((next - ctx.now()) / 1000) } : {}) }) };
}
export async function deliverTextUpdate(item, dependencies) {
  const ctx = context(dependencies);
  try {
    await checkOwner(ctx); if (!validWebhookSecret(ctx.webhookSecret)) reject('webhook_secret_missing');
    if (!validItem(item)) return { status: 400, code: 'invalid_update' };
    const deliver = async (second = false) => withLock(ctx, async () => {
      const subscription = await activeSubscription(ctx), control = await controlFor(ctx);
      const attachmentsJson = JSON.stringify(item.attachments ?? []), kind = item.kind ?? 'text';
      if (!control) reject('receiver_not_armed');
      let row = await deliveryFor(ctx, item.updateId);
      if (second && (!row || row.state !== 'accepted' && (row.attempts !== 1 || row.state !== 'pending'
          || row.result_code !== 'callback_rejected' || !(row.http_status === 429 || row.http_status >= 500))))
        return { status: 503, code: 'delivery_changed' };
      const storedContext = row ? JSON.parse(row.context_json) : null;
      // A projection change must not strand an already accepted ACK-loss retry.
      // Compare capture-1 rows against the frozen projector; do not relax equality
      // on signed raw hashes or upgrade provenance on historical/default rows.
      const comparisonContext = row && storedContext.capture_version !== 2 && item.legacyContext !== undefined ? item.legacyContext : item.context;
      const captureVersion = comparisonContext?.capture_version === 2 ? 2 : 1;
      const contextValue = { ...(comparisonContext ?? {}), capture_version: captureVersion };
      const contextJson = comparisonContext?.verified_ux ? canonicalJson(contextValue) : JSON.stringify(contextValue);
      if (row) {
        if(ctx.relayProof){
          const proof=await ctx.db.prepare('SELECT payload_sha256 FROM telegram_relay_provenance WHERE user_id=? AND relay_version=? AND update_id=? AND terminal_reason IS NULL').bind(ctx.userId,ctx.relayProof.relay_version,item.updateId).first();
          if (second && proof?.payload_sha256 !== ctx.relayProof.payload_sha256) return {status:503,code:'delivery_changed'};
          if(proof&&proof.payload_sha256!==ctx.relayProof.payload_sha256)return {status:409,code:'update_identity_conflict'};
        }
        // Migration fills legacy rows with '{}'. Their original text/event stays
        // immutable; newly available context must not strand a Telegram retry.
        // A raw retry cannot upgrade an old v1 record into v2 provenance.
        if (!!JSON.parse(row.context_json).verified_ux !== !!item.context?.verified_ux) return {status:409,code:'update_identity_conflict'};
        if (row.message_id !== item.messageId || row.message_date !== item.messageDate || row.text !== item.text || row.kind !== kind || row.attachments_json !== attachmentsJson || (row.context_json !== '{}' && row.context_json !== contextJson)) return { status: 409, code: 'update_identity_conflict' };
        if (row.subscription_id !== subscription.id) reject('subscription_identity_mismatch');
      } else {
        if (item.messageDate < control.accept_after || item.messageDate > Math.floor(ctx.now() / 1000) + 60) return { status: 200, ignored: true };
        const eventId = 'evt_tg_' + createHash('sha256').update(JSON.stringify([ctx.userId, BINDING.botId, item.updateId])).digest('hex');
        const envelope = JSON.stringify({ eventId, name: 'telegram.message', timestamp: new Date(item.messageDate * 1000).toISOString(), data: { event_id: eventId, update_id: item.updateId, message_id: item.messageId, type: kind }, cursor: null });
        if(ctx.relayProof)await persistRelayProof(ctx,fencedWrite,ctx.relayProof);
        await fencedWrite(ctx, "INSERT INTO telegram_updates (update_id,bot_id,chat_id,sender_id,message_id,message_date,received_at,kind,text,state,user_id,subscription_id,event_id,envelope,attempts,context_json,attachments_json) SELECT ?,?,?,?,?,?,?,?,?,'pending',?,?,?,?,0,?,? WHERE $FENCE", [item.updateId, BINDING.botId, BINDING.chatId, BINDING.senderId, item.messageId, item.messageDate, Math.floor(ctx.now() / 1000), kind, item.text, ctx.userId, subscription.id, eventId, envelope, contextJson, attachmentsJson]);
        row = await deliveryFor(ctx, item.updateId);
      }
      if(item.context?.verified_ux && !await ensureUxMetadata(ctx,row,item.context.verified_ux))return {status:409,code:'update_identity_conflict'};
      return deliverStoredEvent(row, subscription, ctx);
    });
    const first = await deliver();
    // Only a definitive transient HTTP outcome permits this single retry.
    // Wait outside the receiver lease. Re-read the same signed identity and
    // subscription under a fresh lease, including the persisted backoff.
    if (!first.retry_at || first.code !== 'callback_rejected') return first;
    const delay = first.retry_at - ctx.now();
    if (delay > 1000) return first;
    if (delay > 0) await ctx.pause(delay);
    if (ctx.now() < first.retry_at || ctx.now() > first.retry_at + 5000) return first;
    return await deliver(true);
  } catch (e) { return { status: 503, code: reason(e) }; }
}
function signedMessage(row, ctx) {
  if (row.bot_id !== BINDING.botId || row.chat_id !== BINDING.chatId || row.sender_id !== BINDING.senderId)
    reject('message_unavailable');
  if(row.kind==='choice')reject('message_unavailable');
  const storedContext=JSON.parse(row.context_json),ux=storedContext.verified_ux;
  if(ux && (Object.keys(ux).length!==5||typeof ux.payload_sha256!=='string'||!/^[a-f0-9]{64}$/.test(ux.payload_sha256)||ux.v!==2||!validateRoute(ux.route)||ux.source?.kind!=='message'||Object.keys(ux.source).length!==1||ux.choice!==null))reject('message_unavailable');
  const payload = { v: ux?2:1, bot_id: row.bot_id, chat_id: row.chat_id, sender_id: row.sender_id, message_id: row.message_id, update_id: row.update_id, message_date: row.message_date, received_at: row.received_at, text_sha256: createHash('sha256').update(row.text).digest('hex'), ...(ux?{route:ux.route,source:ux.source}:{}) };
  if(ux&&!validateReceiptV2(payload))reject('message_unavailable');
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const receipt = encoded + '.' + createHmac('sha256', ctx.webhookSecret).update('telegram-bridge-receipt-v'+payload.v+'.' + encoded).digest('base64url');
  const attachments = JSON.parse(row.attachments_json).map(attachment => {
    const proof = { v: 1, bot_id: row.bot_id, chat_id: row.chat_id, sender_id: row.sender_id, message_id: row.message_id, update_id: row.update_id, received_at: row.received_at, attachment };
    const encoded = Buffer.from(JSON.stringify(proof)).toString('base64url');
    const signed = encoded + '.' + createHmac('sha256', ctx.webhookSecret).update('telegram-attachment-receipt-v1.' + encoded).digest('base64url');
    const { file_id, file_unique_id, ...metadata } = attachment;
    return { ...metadata, attachment_receipt: signed, limit_bytes: ATTACHMENT_LIMIT_BYTES };
  });
  return { ok: true, event_id: row.event_id, type: row.kind, text: row.text, context: storedContext, ...(ux?{route:ux.route,source:ux.source,choice:ux.choice}:{}), attachments, receipt };
}

// Telegram supplies a group ID, never an authoritative final item count. Limit
// sibling work via the update_id primary key. The caller supplies no selector
// other than the anchor event. Only accepted siblings can enter this snapshot.
const albumKinds = ['photo', 'video', 'document', 'audio'];
function groupOf(message) {
  const id = message.context.media_group_id;
  return ['topic','legacy_general'].includes(message.route?.kind) && albumKinds.includes(message.type) &&
    typeof id === 'string' && id.length && !message.context.coverage?.truncated_paths?.includes('media_group_id') ? id : null;
}
async function albumFor(anchor, row, ctx, control) {
  const group = groupOf(anchor);
  if (!group) return null;
  const rows = (await ctx.db.prepare(`SELECT * FROM telegram_updates
    WHERE update_id BETWEEN ? AND ? AND update_id<>? AND user_id=? AND subscription_id=?
      AND bot_id=? AND chat_id=? AND sender_id=? AND message_date>=? AND state='accepted'
      AND kind IN ('photo','video','document','audio')
      AND json_extract(context_json,'$.media_group_id')=?
      AND json_extract(context_json,'$.verified_ux.route.kind')=?
      AND json_extract(context_json,'$.verified_ux.route.thread_id') IS ?
    ORDER BY update_id LIMIT 10`).bind(Math.max(0, row.update_id - 64), Math.min(Number.MAX_SAFE_INTEGER, row.update_id + 64),
      row.update_id, ctx.userId, row.subscription_id, row.bot_id, row.chat_id, row.sender_id, control.accept_after,
      group, anchor.route.kind, anchor.route.thread_id ?? null).all()).results;
  const entries = [{ row, message: anchor }];
  for (const other of rows) {
    if (!validEventId(other.event_id)) continue;
    const message = signedMessage(other, ctx);
    if (groupOf(message) === group && message.route.kind === anchor.route.kind && message.route.thread_id === anchor.route.thread_id)
      entries.push({ row: other, message });
    if (entries.length === 10) break;
  }
  entries.sort((a, b) => a.row.message_id - b.row.message_id || a.row.update_id - b.row.update_id);
  const items = entries.map(({message: { event_id, type, text, attachments, receipt }}) =>
    ({ event_id, type, text, attachments, receipt }));
  return { media_group_id: group, may_grow: true, items };
}

export async function readBridgeMessage(args, dependencies) {
  const ctx = context(dependencies), readStarted = ctx.now();
  try {
    await checkOwner(ctx); if (!object(args) || !validEventId(args.event_id) ||
        Object.keys(args).some(key => !['event_id', 'include_album'].includes(key)) ||
        (Object.hasOwn(args, 'include_album') && typeof args.include_album !== 'boolean')) reject('invalid_event_id', -32602);
    if (!validWebhookSecret(ctx.webhookSecret)) reject('webhook_secret_missing');
    const sub = await activeSubscription(ctx), control = await controlFor(ctx);
    const row = await ctx.db.prepare('SELECT * FROM telegram_updates WHERE event_id=? AND user_id=?').bind(args.event_id, ctx.userId).first();
    if (!row || !control || row.subscription_id !== sub.id || row.message_date < control.accept_after || !['pending', 'sending', 'accepted'].includes(row.state)) reject('message_unavailable');
    const message = signedMessage(row, ctx);
    if (args.include_album) message.album = await albumFor(message, row, ctx, control);
    return { ...message, timing: { scope: 'receiver_delivery_and_read_handler', ...deliveryTiming(row),
      read_started_at_ms: readStarted, read_finished_at_ms: ctx.now() } };
  } catch (e) { return { ok: false, code: reason(e) }; }
}
export async function bridgeInstallState(dependencies) {
  const ctx = context(dependencies);
  if (!publicFetchConfirmed()) return 'callback_transport_unavailable';
  try {
    await activeSubscription(ctx);
  } catch (error) {
    if (error instanceof EventError && ['subscription_expired', 'subscription_inactive'].includes(error.reason)) return 'subscription_missing';
    throw error;
  }
  return await controlFor(ctx) ? 'ready' : 'not_armed';
}

export async function bridgeReadiness(args, dependencies) {
  const ctx = context(dependencies);
  try {
    if (!ctx.publicMode) reject('receiver_not_public_ready');
    if (!object(args) || Object.keys(args).length !== 1 || typeof args.nonce !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(args.nonce)) return { status: 400, value: { ready: false } };
    if (!validWebhookSecret(ctx.webhookSecret)) reject('webhook_secret_missing');
    await activeSubscription(ctx); if (!await controlFor(ctx)) reject('receiver_not_armed');
    return { status: 200, value: { ready: true, nonce: args.nonce, signature: createHmac('sha256', ctx.webhookSecret).update('telegram-bridge-ready-v1.' + args.nonce).digest('base64url') } };
  } catch { return { status: 503, value: { ready: false } }; }
}
// Nullable for historical rows and responses not observed due to network failure.
const deliveryTiming = row => Object.fromEntries(['callback_attempt_started_at_ms', 'callback_response_at_ms', 'first_callback_accepted_at_ms'].map(key => [key, row[key] ?? null]));
// Keep the five diagnostic rows; publish only aggregates for the wider window.
// A successful HTTP round trip is not a measurement of the user's reply latency.
function callbackLatency(rows) {
  const values = rows.filter(row => row.state === 'accepted' &&
    Number.isSafeInteger(row.callback_attempt_started_at_ms) && row.callback_attempt_started_at_ms >= 0 &&
    Number.isSafeInteger(row.callback_response_at_ms) && row.callback_response_at_ms >= row.callback_attempt_started_at_ms &&
    row.callback_response_at_ms === row.first_callback_accepted_at_ms)
    .map(row => row.callback_response_at_ms - row.callback_attempt_started_at_ms).sort((a,b) => a-b);
  const rank = p => values[Math.ceil(values.length * p) - 1] ?? null;
  return {window:50, events:rows.length, samples:values.length, p50_ms:rank(.50), p95_ms:rank(.95), max_ms:rank(1)};
}
export async function bridgeStatus(dependencies) {
  const ctx = context(dependencies); await checkOwner(ctx);
  const sub = await subscriptionFor(ctx), control = await controlFor(ctx);
  const counts = (await ctx.db.prepare('SELECT state,COUNT(*) AS count FROM telegram_updates WHERE user_id=? GROUP BY state').bind(ctx.userId).all()).results;
  const queue = { pending: 0, sending: 0, accepted: 0, failed: 0 }; for (const row of counts) if (Object.hasOwn(queue, row.state)) queue[row.state] = row.count;
  const window = (await ctx.db.prepare('SELECT event_id,state,attempts,result_code,http_status,next_attempt_at,callback_attempt_started_at_ms,callback_response_at_ms,first_callback_accepted_at_ms FROM telegram_updates WHERE user_id=? ORDER BY received_at DESC,update_id DESC LIMIT 50').bind(ctx.userId).all()).results;
  return { armed: !!control, accept_after: control?.accept_after ?? null, subscription_state: sub ? sub.state === 'active' && sub.expires_at <= ctx.now() ? 'expired' : sub.state : 'none', subscription_expires_at: sub?.expires_at ?? null, signing_material_present: !!sub?.secret, public_fetch_confirmed: publicFetchConfirmed(), max_delivery_attempts: MAX_ATTEMPTS, max_retry_backoff_seconds: 300, max_retry_after_seconds: 86400, queue, recent: window.slice(0,5), callback_http: callbackLatency(window) };
}

async function ensureUxMetadata(ctx,row,ux) {
  const values=[canonicalJson(ux.route),canonicalJson(ux.source)];
  await fencedWrite(ctx,`INSERT OR IGNORE INTO telegram_ux_event_metadata(update_id,route_json,source_json) SELECT ?,?,? WHERE EXISTS (SELECT 1 FROM telegram_updates WHERE update_id=? AND user_id=? AND context_json=?) AND $FENCE`,[row.update_id,...values,row.update_id,ctx.userId,row.context_json],false);
  return uxMetadataMatches(ctx,row,ux);
}
async function uxMetadataMatches(ctx,row,ux) {
  const values=[canonicalJson(ux.route),canonicalJson(ux.source)];
  const saved=await ctx.db.prepare('SELECT * FROM telegram_ux_event_metadata WHERE update_id=?').bind(row.update_id).first();
  return saved?.route_json===values[0] && saved.source_json===values[1];
}
export const eventDelivery=Object.freeze({context,checkOwner,activeSubscription,controlFor,withLock,fencedWrite,deliveryFor,signedPost,discard,reason,reject,backoff,ensureUxMetadata,uxMetadataMatches,deliveryTiming,deliverStoredEvent});
