import { authorizedGroupRoute, isGroupMessage } from './group-policy.ts';
import {
  base64ToBytes, bytesToBase64, claimPendingTopics, closeSubscription, constantTimeEqual,
  getInstallation, getMessageByEventId, getSubscription, randomHex, settleDelivery,
  sha256Hex, upsertSubscription, type MessageRow, type SubscriptionRow,
} from './db.ts';

export const TELEGRAM_MESSAGE_EVENT = {
  name: 'telegram.message',
  description: 'A new message from the owner in the verified private Telegram chat.',
  delivery: ['webhook'],
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  payloadSchema: {
    type: 'object',
    properties: {
      event_id: { type: 'string' }, update_id: { type: 'integer' },
      message_id: { type: 'integer' }, type: { type: 'string' },
    },
    required: ['event_id', 'update_id', 'message_id', 'type'],
    additionalProperties: false,
  },
} as const;

export function isPublicFetchStrictlyEnabled() {
  const runtime = globalThis as { Cloudflare?: { compatibilityFlags?: { global_fetch_strictly_public?: boolean } } };
  return runtime.Cloudflare?.compatibilityFlags?.global_fetch_strictly_public === true;
}

export function validateCallbackUrl(raw: unknown): string {
  const error = new Error('invalid_callback_url');
  if (typeof raw !== 'string' || raw.length > 2048 || /[\s\p{Cc}\\#]/u.test(raw) ||
    !/^https:\/\/[^/?@#]+(?:[/?]|$)/i.test(raw)) throw error;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw error;
  }
  const host = url.hostname;
  if (url.href.length > 2048 || url.port || url.username || url.password || !host.includes('.') || host.length > 253 ||
    host.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
    /(?:^|\.)(?:\d+|localhost|local|internal|invalid|test)$/.test(host)) throw error;
  return url.href;
}

export function decodeWhsecSecret(secret: unknown) {
  const error = new Error('invalid_signing_secret');
  if (typeof secret !== 'string' || !/^whsec_[A-Za-z0-9+/]{32,88}={0,2}$/.test(secret)) throw error;
  let bytes;
  try {
    bytes = base64ToBytes(secret.slice(6));
  } catch {
    throw error;
  }
  if (bytes.length < 24 || bytes.length > 64 || bytesToBase64(bytes) !== secret.slice(6)) throw error;
  return bytes;
}

export async function signWebhookPayload(webhookId: string, timestampS: number, body: string, secrets: string[]) {
  const payload = new TextEncoder().encode(`${webhookId}.${timestampS}.${body}`);
  const signatures = await Promise.all(secrets.map(async secret => {
    const key = await crypto.subtle.importKey('raw', decodeWhsecSecret(secret),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const signature = await crypto.subtle.sign('HMAC', key, payload);
    return 'v1,' + bytesToBase64(new Uint8Array(signature));
  }));
  return signatures.join(' ');
}

interface TransportOptions {
  fetcher?: typeof fetch;
  requirePublicFetch?: boolean;
  now?: () => number;
}

function checkTransport(opts: TransportOptions) {
  if (opts.requirePublicFetch !== false && !isPublicFetchStrictlyEnabled()) {
    throw new Error('callback_transport_unverified');
  }
}

async function post(sub: SubscriptionRow, id: string, body: string, nowMs: number, opts: TransportOptions) {
  checkTransport(opts);
  const url = validateCallbackUrl(sub.url);
  const timestamp = Math.floor(nowMs / 1000);
  const secrets = [sub.secret];
  if (sub.previous_secret && (sub.previous_until ?? 0) > nowMs) secrets.push(sub.previous_secret);
  const signature = await signWebhookPayload(id, timestamp, body, secrets);
  const init: RequestInit = {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8000), body,
    headers: {
      'content-type': 'application/json', 'webhook-id': id, 'webhook-timestamp': String(timestamp),
      'webhook-signature': signature, 'X-MCP-Subscription-Id': sub.sub_id,
    },
  };
  try {
    return await (opts.fetcher ?? fetch).call(globalThis, url, init);
  } catch {
    // A transport exception may contain the callback URL.
    return null;
  }
}

async function verifyChallenge(sub: SubscriptionRow, nowMs: number, opts: TransportOptions) {
  const challenge = randomHex(32);
  const body = JSON.stringify({ type: 'verification', challenge });
  const response = await post(sub, 'verify_' + crypto.randomUUID(), body, nowMs, opts);
  if (!response?.ok || !response.body) {
    await response?.body?.cancel();
    return false;
  }
  const reader = response.body.getReader();
  const bytes = new Uint8Array(4096);
  let size = 0;
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    if (size + chunk.value.length > bytes.length) {
      await reader.cancel();
      return false;
    }
    bytes.set(chunk.value, size);
    size += chunk.value.length;
  }
  const echoed = JSON.parse(new TextDecoder().decode(bytes.subarray(0, size)))?.challenge;
  return typeof echoed === 'string' && constantTimeEqual(challenge, echoed);
}

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

async function requireOwner(db: D1Database, userId: string) {
  if (!userId || (await getInstallation(db))?.owner_user_id !== userId) throw new Error('owner_required');
}

async function identity(userId: string, params: unknown) {
  if (!object(params) || params.name !== TELEGRAM_MESSAGE_EVENT.name || params.cursor != null ||
    Object.keys(params).some(k => !['name', 'arguments', 'cursor', 'ttlMs', 'delivery', '_meta'].includes(k)) ||
    (params.arguments != null && (!object(params.arguments) || Object.keys(params.arguments).length)) ||
    !object(params.delivery) || params.delivery.mode !== 'webhook' ||
    Object.keys(params.delivery).some(k => !['mode', 'url', 'secret'].includes(k))) {
    throw new Error('invalid_event_params');
  }
  const url = validateCallbackUrl(params.delivery.url);
  const id = 'sub_' + await sha256Hex(JSON.stringify([userId, url, params.name, {}]));
  return { id, url, secret: params.delivery.secret, ttl: params.ttlMs ?? 86_400_000 };
}

export async function subscribeEvent(db: D1Database, userId: string, params: unknown, nowMs: number,
  transport: TransportOptions | typeof fetch = {}) {
  await requireOwner(db, userId);
  const opts = typeof transport === 'function' ? { fetcher: transport } : transport;
  const { id, url, secret, ttl } = await identity(userId, params);
  if (typeof ttl !== 'number' || !Number.isSafeInteger(ttl) || ttl < 1) throw new Error('invalid_lifetime');
  if (typeof secret !== 'string') throw new Error('invalid_signing_secret');
  decodeWhsecSecret(secret);
  checkTransport(opts);

  const prior = await getSubscription(db);
  const expires = nowMs + Math.min(ttl, 604_800_000);
  const row: SubscriptionRow = {
    id: 1, user_id: userId, sub_id: id, url, secret, state: 'active', expires_at: expires,
    generation: (prior?.generation ?? 0) + 1, updated_at: nowMs, previous_secret: null, previous_until: null,
  };
  // Prove possession of the new secret before touching the live subscription.
  if (!await verifyChallenge(row, nowMs, opts).catch(() => false)) throw new Error('challenge_failed');
  if (prior?.sub_id === id) {
    const rotated = prior.secret !== secret;
    row.generation = prior.generation + Number(rotated);
    if (prior.state === 'active' && prior.expires_at > nowMs && (rotated || (prior.previous_until ?? 0) > nowMs)) {
      row.previous_secret = rotated ? prior.secret : prior.previous_secret;
      row.previous_until = rotated ? nowMs + 120_000 : prior.previous_until;
    }
  }
  if (!await upsertSubscription(db, row, prior)) throw new Error('subscription_changed');
  return { id, refreshBefore: new Date(expires).toISOString(), cursor: null, truncated: false };
}

export async function unsubscribeEvent(db: D1Database, userId: string, params: unknown, nowMs: number) {
  await requireOwner(db, userId);
  const id = object(params) && typeof params.id === 'string' ? params.id : (await identity(userId, params)).id;
  await closeSubscription(db, userId, id, nowMs);
  return {};
}

export function parseRetryAfterMs(headerValue: string | null, nowMs: number): number | null {
  const raw = headerValue?.trim();
  if (!raw) return null;
  const delay = /^\d+$/.test(raw) ? Number(raw) * 1000 :
    /^[A-Za-z]{3}, /.test(raw) ? Date.parse(raw) - nowMs : NaN;
  return Number.isNaN(delay) ? null : Math.min(86_400_000, Math.max(0, delay));
}

interface DeliveryOptions extends TransportOptions {
  allowInlineRetry?: boolean;
}

export interface DeliveryResult {
  outcome: 'delivered' | 'already_read' | 'transient_retry' | 'failed';
  shouldReturn503: boolean;
  retryAfterMs: number | null;
  errorCode: string | null;
}

function result(outcome: DeliveryResult['outcome'], errorCode: string | null = null,
  retryAfterMs: number | null = null, shouldReturn503 = false): DeliveryResult {
  return { outcome, errorCode, retryAfterMs, shouldReturn503 };
}

function envelope(msg: MessageRow) {
  return JSON.stringify({
    eventId: msg.event_id, name: TELEGRAM_MESSAGE_EVENT.name,
    timestamp: new Date(msg.message_date * 1000).toISOString(),
    data: { event_id: msg.event_id, update_id: msg.update_id, message_id: msg.message_id, type: msg.message_type },
    cursor: null,
  });
}

function active(sub: SubscriptionRow | null, nowMs: number): sub is SubscriptionRow {
  return sub?.state === 'active' && sub.expires_at > nowMs;
}

// A delivery owns a D1 lease. Retries reuse the same event ID and body, even
// if the first request reached dot and only its acknowledgement was lost.
export async function deliverMessageEvent(db: D1Database, msg: MessageRow, sub: SubscriptionRow,
  opts: DeliveryOptions = {}): Promise<DeliveryResult> {
  const now = opts.now ?? Date.now;
  const holder = msg.delivery_claim_holder;
  const body = envelope(msg);
  const read = async () => (await getMessageByEventId(db, msg.event_id))?.read_at != null;
  if (!holder) return await read() ? result('already_read') : result('failed', 'claim_required');

  async function finish(outcome: DeliveryResult) {
    const state = outcome.outcome === 'delivered' ? 'delivered' :
      outcome.outcome === 'transient_retry' ? 'pending' : 'failed';
    const settled = await settleDelivery(db, msg.event_id, holder!, state, {
      next_attempt_at: outcome.retryAfterMs == null ? null : now() + outcome.retryAfterMs,
      last_error: outcome.errorCode,
    });
    if (settled) return outcome;
    return await read() ? result('already_read') : result('failed', 'claim_lost');
  }

  for (let attempt = 0; ; attempt++) {
    const current = await getSubscription(db);
    const head = await getMessageByEventId(db, msg.event_id);
    if (head?.read_at != null) return result('already_read');
    if (!head || head.delivery_claim_holder !== holder || (head.delivery_claim_until ?? 0) <= now()) {
      return result('failed', 'claim_lost');
    }
    if (isGroupMessage(msg) && !await authorizedGroupRoute(db,msg)) return finish(result('delivered','group_revoked'));
    if (!active(current, now()) || current.sub_id !== sub.sub_id || current.generation !== sub.generation ||
      current.user_id !== sub.user_id) {
      return finish(result('transient_retry', 'subscription_changed', 1000));
    }
    if (opts.requirePublicFetch !== false && !isPublicFetchStrictlyEnabled()) {
      return finish(result('failed', 'callback_transport_unverified'));
    }

    let response: Response | null;
    try {
      response = await post(current, msg.event_id, body, now(), opts);
    } catch {
      return finish(result('failed', 'invalid_callback_configuration'));
    }
    await response?.body?.cancel().catch(() => {});
    if (response?.ok) return finish(result('delivered'));
    if (await read()) return result('already_read');
    const code = response ? `http_${response.status}` : 'network_uncertain';
    if (response && response.status !== 429 && response.status !== 408 && response.status < 500) {
      return finish(result('failed', code));
    }
    const retry = parseRetryAfterMs(response?.headers.get('retry-after') ?? null, now());
    if (opts.allowInlineRetry && attempt === 0 && (retry ?? 0) <= 1000) {
      await new Promise(resolve => setTimeout(resolve, Math.max(250, retry ?? 0)));
      continue;
    }
    const delay = Math.max(1000, retry ?? 1000 * 2 ** Math.min(6, head.delivery_attempts - 1));
    const retryViaTelegram = head.delivery_attempts >= 1 && head.delivery_attempts <= 6 && delay <= 60_000;
    return finish(result('transient_retry', code, delay, retryViaTelegram));
  }
}

interface DrainOptions extends DeliveryOptions {
  userId: string;
  maxItems?: number;
  leaseMs?: number;
  allowFailed?: boolean;
}

// Callers must supply the authenticated owner, never an ID from request arguments.
export async function drainPending(db: D1Database, opts: DrainOptions): Promise<DeliveryResult[]> {
  await requireOwner(db, opts?.userId);
  const sub = await getSubscription(db);
  const nowMs = (opts.now ?? Date.now)();
  if (!active(sub, nowMs) || sub.user_id !== opts.userId) return [];
  checkTransport(opts);
  const claims = await claimPendingTopics(db, opts.maxItems ?? 3, crypto.randomUUID(), nowMs,
    opts.leaseMs ?? 30_000, opts.allowFailed);
  return Promise.all(claims.map(msg => deliverMessageEvent(db, msg, sub, opts)));
}
