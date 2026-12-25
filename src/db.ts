export interface Env {
  DB: D1Database;
  TELEGRAM_BOT_TOKEN: string;
  NVIDIA_NIM_API_KEY?: string;
  TYPESAFE_API_KEY?: string;
  NVIDIA_NIM_PRODUCTION_API_KEY?: string;
  DECISION_PRIMARY_PROVIDER?: string;
  DECISION_FALLBACK_PROVIDER?: string;
}

export type InstallationState = 'unbound' | 'bound_private' | 'activating' | 'awaiting_start' | 'active';
export type DeliveryState = 'pending' | 'delivering' | 'delivered' | 'failed';
export type OutboxStatus = 'sending' | 'sent' | 'rejected' | 'ambiguous';
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'consumed' | 'expired';

export interface AttachmentMeta {
  type: 'photo' | 'document' | 'voice' | 'audio' | 'video' | 'video_note';
  file_id: string;
  file_unique_id?: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
  width?: number;
  height?: number;
  duration?: number;
}

export interface ReplyLatencyStats {
  confirmed: number;
  samples: number;
  last_s: number | null;
  p50_s: number | null;
  p95_s: number | null;
  max_s: number | null;
}

export interface InstallationRow {
  id: 1;
  owner_user_id: string | null;
  owner_bound_at: number | null;
  bot_id: number | null;
  bot_username: string | null;
  owner_chat_id: number | null;
  paired_at: number | null;
  pairing_update_id: number | null;
  pairing_token_hash: string | null;
  pairing_expires_at: number | null;
  site_origin: string | null;
  webhook_active: 0 | 1;
  state: InstallationState;
  last_command_at: number | null;
  last_command_update_id: number | null;
  updated_at: number;
}

export interface SubscriptionRow {
  id: 1;
  sub_id: string;
  user_id: string;
  url: string;
  secret: string;
  previous_secret: string | null;
  previous_until: number | null;
  state: 'active' | 'closed';
  expires_at: number;
  generation: number;
  updated_at: number;
}

export interface TopicRow {
  topic_key: string;
  thread_id: number | null;
  name: string | null;
  brief: string | null;
  is_closed: 0 | 1;
  lifecycle_message_id: number;
  display_message_id: number;
  updated_at: number;
}

export interface MessageRow {
  event_id: string;
  update_id: number;
  message_id: number;
  topic_key: string;
  thread_id: number | null;
  media_group_id: string | null;
  message_type: string;
  message_date: number;
  received_at: number;
  text: string | null;
  caption: string | null;
  reply_to_json: string | null;
  attachments_json: string | null;
  topic_name_snapshot: string | null;
  topic_brief_snapshot: string | null;
  delivery_state: DeliveryState;
  delivery_attempts: number;
  delivery_claim_holder: string | null;
  delivery_claim_until: number | null;
  next_attempt_at: number | null;
  last_error: string | null;
  read_at: number | null;
  progress_json: string | null;
}

export interface OutboxRow {
  op_key: string;
  event_id: string | null;
  kind: string;
  payload_hash: string;
  status: OutboxStatus;
  telegram_message_id: number | null;
  reply_elapsed_s: number | null;
  error_code: string | null;
  created_at: number;
  updated_at: number;
}

export interface ApprovalRow {
  approval_id: string;
  event_id: string;
  nonce: string;
  action_hash: string;
  description: string;
  topic_key: string;
  thread_id: number | null;
  prompt_message_id: number | null;
  status: ApprovalStatus;
  expires_at: number;
  decided_at: number | null;
  consumed_at: number | null;
  created_at: number;
}

const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');

export async function sha256Hex(input: string | Uint8Array) {
  const data = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input);
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', data)));
}

export const randomHex = (bytes: number) => hex(crypto.getRandomValues(new Uint8Array(bytes)));

export function bytesToBase64(bytes: Uint8Array) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

export const bytesToBase64Url = (bytes: Uint8Array) =>
  bytesToBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

export const base64ToBytes = (b64: string) => Uint8Array.from(atob(b64), ch => ch.charCodeAt(0));

export function constantTimeEqual(a: string, b: string) {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export const topicKeyFor = (threadId?: number | null) => threadId == null ? 'general' : `thread:${threadId}`;

async function changed(statement: D1PreparedStatement) {
  return (await statement.run()).meta.changes === 1;
}

export const getInstallation = (db: D1Database) =>
  db.prepare('SELECT * FROM installation WHERE id=1').first<InstallationRow>();

export async function bindOwner(db: D1Database, userId: string, nowMs: number) {
  if (!userId) return false;
  await db.prepare(`INSERT INTO installation (id, owner_user_id, owner_bound_at, state, updated_at)
    SELECT 1, ?, ?, 'bound_private', ? WHERE NOT EXISTS (SELECT 1 FROM installation)`)
    .bind(userId, nowMs, nowMs).run();
  return (await getInstallation(db))?.owner_user_id === userId;
}

export function savePairingToken(db: D1Database, origin: string, activatedAt: number,
  tokenHash: string, expiresAt: number, nowMs: number) {
  return changed(db.prepare(`UPDATE installation SET state='awaiting_start', webhook_active=1,
    pairing_token_hash=?, pairing_expires_at=?, updated_at=?
    WHERE id=1 AND state='activating' AND updated_at=? AND site_origin=? AND owner_chat_id IS NULL`)
    .bind(tokenHash, expiresAt, nowMs, activatedAt, origin));
}

export function consumePairingToken(db: D1Database, tokenHash: string, chatId: number, botId: number,
  updateId: number, nowMs: number) {
  return changed(db.prepare(`UPDATE installation SET owner_chat_id=?, bot_id=?, pairing_update_id=?, paired_at=?,
    last_command_at=NULL, last_command_update_id=NULL,
    pairing_token_hash=NULL, pairing_expires_at=NULL, state='active', updated_at=?
    WHERE id=1 AND owner_chat_id IS NULL AND pairing_token_hash=? AND pairing_expires_at>?
    AND (bot_id IS NULL OR bot_id=?)`).bind(chatId, botId, updateId, nowMs, nowMs, tokenHash, nowMs, botId));
}

export async function recordCommandAttempt(db: D1Database, updateId: number, nowMs: number, cooldownMs = 10_000,
  pairingBot?: number) {
  // Fence both writes against concurrent pairing. Pairing clears this pre-owner cooldown.
  const scope = pairingBot == null ? '' :
    " AND state='awaiting_start' AND owner_chat_id IS NULL AND owner_user_id IS NOT NULL AND webhook_active=1 AND bot_id=?";
  // Advance the watermark even on a throttle, without extending the cooldown.
  const fresh = `id=1${scope} AND (last_command_update_id IS NULL OR last_command_update_id < ?
    OR (last_command_update_id > ? AND COALESCE(last_command_at,0) <= ?))`;
  const watermark = [...(pairingBot == null ? [] : [pairingBot]), updateId, updateId, nowMs - 600_000];
  const [allowed] = await db.batch([
    db.prepare(`UPDATE installation SET last_command_at=?, last_command_update_id=?, updated_at=?
      WHERE ${fresh} AND (last_command_at IS NULL OR last_command_at<=?)`)
      .bind(nowMs, updateId, nowMs, ...watermark, nowMs - cooldownMs),
    db.prepare(`UPDATE installation SET last_command_update_id=?, updated_at=? WHERE ${fresh}`)
      .bind(updateId, nowMs, ...watermark),
  ]);
  return allowed?.meta.changes === 1;
}

export const getSubscription = (db: D1Database) =>
  db.prepare('SELECT * FROM subscription WHERE id=1').first<SubscriptionRow>();

// A slow verification must not overwrite a concurrent close or rotation.
export function upsertSubscription(db: D1Database, row: SubscriptionRow, prior: SubscriptionRow | null) {
  return changed(db.prepare(`INSERT INTO subscription (id, sub_id, user_id, url, secret, previous_secret,
    previous_until, state, expires_at, generation, updated_at)
    SELECT 1, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?
    WHERE EXISTS (SELECT 1 FROM installation WHERE owner_user_id=?)
    ON CONFLICT(id) DO UPDATE SET sub_id=excluded.sub_id, url=excluded.url, secret=excluded.secret,
      previous_secret=excluded.previous_secret, previous_until=excluded.previous_until, state='active',
      expires_at=excluded.expires_at, generation=excluded.generation, updated_at=excluded.updated_at
    WHERE user_id=excluded.user_id AND generation=? AND state=? AND updated_at=?`)
    .bind(row.sub_id, row.user_id, row.url, row.secret, row.previous_secret, row.previous_until,
      row.expires_at, row.generation, row.updated_at, row.user_id, prior?.generation ?? null,
      prior?.state ?? null, prior?.updated_at ?? null));
}

export function closeSubscription(db: D1Database, userId: string, subId: string, nowMs: number) {
  return changed(db.prepare(`UPDATE subscription SET state='closed', updated_at=?,
    previous_secret=NULL, previous_until=NULL WHERE user_id=? AND sub_id=? AND state='active'`)
    .bind(nowMs, userId, subId));
}

export function upsertTopicLifecycle(db: D1Database, threadId: number | null, closed: boolean,
  messageId: number, nowMs: number) {
  return changed(db.prepare(`INSERT INTO topics (topic_key, thread_id, is_closed, lifecycle_message_id, updated_at)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(topic_key) DO UPDATE SET is_closed=excluded.is_closed,
    lifecycle_message_id=excluded.lifecycle_message_id, updated_at=excluded.updated_at
    WHERE lifecycle_message_id < excluded.lifecycle_message_id`)
    .bind(topicKeyFor(threadId), threadId, Number(closed), messageId, nowMs));
}

export function upsertTopicDisplay(db: D1Database, threadId: number | null, name: string | null,
  messageId: number, nowMs: number) {
  return changed(db.prepare(`INSERT INTO topics (topic_key, thread_id, name, display_message_id, updated_at)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(topic_key) DO UPDATE SET name=excluded.name,
    display_message_id=excluded.display_message_id, updated_at=excluded.updated_at
    WHERE display_message_id < excluded.display_message_id`)
    .bind(topicKeyFor(threadId), threadId, name, messageId, nowMs));
}

export function setTopicBrief(db: D1Database, topicKey: string, brief: string | null, nowMs: number) {
  return changed(db.prepare('UPDATE topics SET brief=?, updated_at=? WHERE topic_key=?').bind(brief, nowMs, topicKey));
}

export const getTopic = (db: D1Database, topicKey: string) =>
  db.prepare('SELECT * FROM topics WHERE topic_key=?').bind(topicKey).first<TopicRow>();

export async function listTopics(db: D1Database) {
  return (await db.prepare('SELECT * FROM topics ORDER BY updated_at DESC, topic_key').all<TopicRow>()).results;
}

type NewMessage = Pick<MessageRow, 'event_id' | 'update_id' | 'message_id' | 'topic_key' |
  'message_type' | 'message_date' | 'received_at'> & Partial<Pick<MessageRow, 'thread_id' |
  'media_group_id' | 'text' | 'caption' | 'reply_to_json' | 'attachments_json' |
  'topic_name_snapshot' | 'topic_brief_snapshot'>>;

export function insertMessage(db: D1Database, msg: NewMessage) {
  return changed(db.prepare(`INSERT INTO messages (event_id, update_id, message_id, topic_key, thread_id,
    media_group_id, message_type, message_date, received_at, text, caption, reply_to_json, attachments_json,
    topic_name_snapshot, topic_brief_snapshot) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(update_id) DO NOTHING`)
    .bind(msg.event_id, msg.update_id, msg.message_id, msg.topic_key, msg.thread_id ?? null,
      msg.media_group_id ?? null, msg.message_type, msg.message_date, msg.received_at, msg.text ?? null,
      msg.caption ?? null, msg.reply_to_json ?? null, msg.attachments_json ?? null,
      msg.topic_name_snapshot ?? null, msg.topic_brief_snapshot ?? null));
}

export const getMessageByEventId = (db: D1Database, eventId: string) =>
  db.prepare('SELECT * FROM messages WHERE event_id=?').bind(eventId).first<MessageRow>();

export async function getAlbumMessages(db: D1Database, topicKey: string, mediaGroupId: string, limit = 10) {
  return (await db.prepare(`SELECT * FROM messages WHERE topic_key=? AND media_group_id=?
    ORDER BY message_id LIMIT ?`).bind(topicKey, mediaGroupId, Math.max(0, limit)).all<MessageRow>()).results;
}

export function markMessageRead(db: D1Database, eventId: string, nowMs: number) {
  return changed(db.prepare(`UPDATE messages SET read_at=?, delivery_state='delivered',
    delivery_claim_holder=NULL, delivery_claim_until=NULL, next_attempt_at=NULL, last_error=NULL
    WHERE event_id=? AND read_at IS NULL`).bind(nowMs, eventId));
}

// Select the head before filtering by lease, failure or backoff. Otherwise a
// sleeping head could let a younger update overtake it.
async function claimHeads(db: D1Database, topic: string | null, maxItems: number, holder: string,
  nowMs: number, leaseMs: number, allowFailed: boolean) {
  const filter = topic === null ? '' : 'AND topic_key=?';
  const result = await db.prepare(`UPDATE messages SET delivery_state='delivering',
    delivery_claim_holder=?, delivery_claim_until=?, delivery_attempts=delivery_attempts+1,
    next_attempt_at=NULL WHERE update_id IN (
      SELECT update_id FROM messages WHERE update_id IN (
        SELECT MIN(update_id) FROM messages WHERE delivery_state!='delivered'
        ${filter} GROUP BY topic_key
      ) AND (next_attempt_at IS NULL OR next_attempt_at<=?)
        AND (delivery_state='pending' OR (delivery_state='failed' AND ?=1)
          OR (delivery_state='delivering' AND delivery_claim_until<=?))
      ORDER BY update_id LIMIT ?
    ) RETURNING *`).bind(holder, nowMs + leaseMs, ...(topic === null ? [] : [topic]), nowMs, Number(allowFailed),
      nowMs, Math.max(0, maxItems)).all<MessageRow>();
  return result.results.sort((a, b) => a.update_id - b.update_id);
}

export async function claimNextForTopic(db: D1Database, topicKey: string, holder: string,
  nowMs: number, leaseMs: number, allowFailed = false) {
  return (await claimHeads(db, topicKey, 1, holder, nowMs, leaseMs, allowFailed))[0] ?? null;
}

export function claimPendingTopics(db: D1Database, maxItems: number, holder: string,
  nowMs: number, leaseMs: number, allowFailed = false) {
  return claimHeads(db, null, maxItems, holder, nowMs, leaseMs, allowFailed);
}

export function settleDelivery(db: D1Database, eventId: string, holder: string,
  state: Exclude<DeliveryState, 'delivering'>, fields: Partial<Pick<MessageRow, 'next_attempt_at' | 'last_error'>> = {}) {
  return changed(db.prepare(`UPDATE messages SET delivery_state=?, delivery_claim_holder=NULL,
    delivery_claim_until=NULL, next_attempt_at=?, last_error=?
    WHERE event_id=? AND delivery_state='delivering' AND delivery_claim_holder=? AND read_at IS NULL`)
    .bind(state, fields.next_attempt_at ?? null, fields.last_error ?? null, eventId, holder));
}

export function getQueueSummary(db: D1Database, nowMs: number) {
  return db.prepare(`SELECT COUNT(*) FILTER (WHERE delivery_state='pending') AS pending,
    COUNT(*) FILTER (WHERE delivery_state='delivering') AS delivering,
    COUNT(*) FILTER (WHERE delivery_state='failed') AS failed,
    COUNT(*) FILTER (WHERE delivery_claim_until<=?) AS expired_leases,
    MIN(received_at) AS oldest_received_at FROM messages WHERE delivery_state!='delivered'`)
    .bind(nowMs).first<{ pending: number; delivering: number; failed: number;
      expired_leases: number; oldest_received_at: number | null }>();
}

export function updateMessageProgress(db: D1Database, eventId: string, progressJson: string | null) {
  return changed(db.prepare('UPDATE messages SET progress_json=? WHERE event_id=?').bind(progressJson, eventId));
}

export const getOutbox = (db: D1Database, opKey: string) =>
  db.prepare('SELECT * FROM outbox WHERE op_key=?').bind(opKey).first<OutboxRow>();

type Reservation = { reserved: true; row: OutboxRow } | { reserved: false; row: OutboxRow };
type NewOperation = Pick<OutboxRow, 'op_key' | 'kind' | 'payload_hash' | 'created_at'> & { event_id?: string | null };

export async function reserveOutbox(db: D1Database, entry: NewOperation): Promise<Reservation> {
  const reserved = await changed(db.prepare(`INSERT OR IGNORE INTO outbox
    (op_key, event_id, kind, payload_hash, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'sending', ?, ?)`)
    .bind(entry.op_key, entry.event_id ?? null, entry.kind, entry.payload_hash, entry.created_at, entry.created_at));
  const row = await getOutbox(db, entry.op_key);
  if (!row) throw new Error('outbox_reservation_missing');
  return { reserved, row };
}

type Settlement = Pick<OutboxRow, 'updated_at'> &
  Partial<Pick<OutboxRow, 'telegram_message_id' | 'reply_elapsed_s' | 'error_code'>>;

export function settleOutbox(db: D1Database, opKey: string, status: Exclude<OutboxStatus, 'sending'>, fields: Settlement) {
  return changed(db.prepare(`UPDATE outbox SET status=?, telegram_message_id=?, reply_elapsed_s=?,
    error_code=?, updated_at=? WHERE op_key=? AND status='sending'`)
    .bind(status, fields.telegram_message_id ?? null, fields.reply_elapsed_s ?? null,
      fields.error_code ?? null, fields.updated_at, opKey));
}

export async function getReplyLatencyStats(db: D1Database, limit = 50): Promise<ReplyLatencyStats> {
  const { results } = await db.prepare(`SELECT reply_elapsed_s
    FROM outbox WHERE status='sent' AND reply_elapsed_s IS NOT NULL
    ORDER BY updated_at DESC, rowid DESC LIMIT ?`).bind(Math.max(0, limit))
    .all<{ reply_elapsed_s: number }>();
  const sorted = results.map(row => row.reply_elapsed_s)
    .filter(seconds => Number.isSafeInteger(seconds) && seconds >= 0).sort((a, b) => a - b);
  const percentile = (p: number) => sorted[Math.ceil(p * sorted.length) - 1] ?? null;
  return {
    confirmed: results.length,
    samples: sorted.length,
    last_s: results[0]?.reply_elapsed_s ?? null,
    p50_s: percentile(0.5),
    p95_s: percentile(0.95),
    max_s: sorted.at(-1) ?? null,
  };
}

type NewApproval = Omit<ApprovalRow, 'status' | 'decided_at' | 'consumed_at' | 'prompt_message_id'>;

export function createApproval(db: D1Database, row: NewApproval) {
  return changed(db.prepare(`INSERT INTO approvals (approval_id, event_id, nonce, action_hash, description,
    topic_key, thread_id, status, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
    ON CONFLICT DO NOTHING`).bind(row.approval_id, row.event_id, row.nonce, row.action_hash,
      row.description, row.topic_key, row.thread_id, row.expires_at, row.created_at));
}

export function setApprovalPromptMessageId(db: D1Database, approvalId: string, messageId: number) {
  return changed(db.prepare(`UPDATE approvals SET prompt_message_id=? WHERE approval_id=?
    AND status='pending' AND prompt_message_id IS NULL`).bind(messageId, approvalId));
}

export function decideApproval(db: D1Database, nonce: string, ownerDecision: 'approved' | 'rejected', nowMs: number) {
  return changed(db.prepare(`UPDATE approvals SET status=?, decided_at=?
    WHERE nonce=? AND status='pending' AND expires_at>?`).bind(ownerDecision, nowMs, nonce, nowMs));
}

export function consumeApproval(db: D1Database, approvalId: string, eventId: string, nowMs: number) {
  return changed(db.prepare(`UPDATE approvals SET status='consumed', consumed_at=?
    WHERE approval_id=? AND event_id=? AND status='approved' AND expires_at>?`)
    .bind(nowMs, approvalId, eventId, nowMs));
}

export const getApproval = (db: D1Database, approvalId: string) =>
  db.prepare('SELECT * FROM approvals WHERE approval_id=?').bind(approvalId).first<ApprovalRow>();
