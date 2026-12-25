import {
  constantTimeEqual, consumeApproval, createApproval, getApproval, getInstallation, getMessageByEventId,
  getOutbox, getTopic, randomHex, reserveOutbox, setApprovalPromptMessageId, settleOutbox,
  sha256Hex, topicKeyFor, updateMessageProgress, type MessageRow,
} from './db.ts';
import { botIdFromToken, callTelegramApi, TelegramApiError } from './telegram.ts';
import { compilePlainFallback, compileRichMessage, validateRichContent } from './rich.ts';

export interface Options {
  fetcher?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
}

export class BridgeError extends Error {}
export function requireValid(condition: unknown, code: string): asserts condition {
  if (!condition) throw new BridgeError(code);
}

export const validText = (text: unknown, limit: number): text is string =>
  typeof text === 'string' && text.length <= limit && !!text.trim() && !/[\uD800-\uDFFF]/u.test(text);

export async function ownerChat(db: D1Database, token: string) {
  const installation = await getInstallation(db);
  requireValid(installation?.owner_chat_id && installation.bot_id, 'pairing_required');
  requireValid(installation.bot_id === botIdFromToken(token), 'bot_identity_changed');
  return installation.owner_chat_id;
}

export async function ownerMessage(db: D1Database, token: string, eventId: string) {
  const chat = await ownerChat(db, token);
  const msg = await getMessageByEventId(db, eventId);
  requireValid(msg && msg.topic_key === topicKeyFor(msg.thread_id), 'message_not_found');
  return { chat, msg };
}

export function destination(chat: number, thread: number | null) {
  return { chat_id: chat, message_thread_id: thread ?? undefined };
}

interface SentMessage {
  message_id: number;
  chat: { id: number };
  message_thread_id?: number;
  date: number;
}

function confirm(value: unknown, chat: number, thread: number | null, expectedId?: number) {
  const result = value as SentMessage;
  if (result?.chat?.id !== chat || (result.message_thread_id ?? null) !== thread ||
    !Number.isSafeInteger(result.message_id) || result.message_id <= 0 ||
    (expectedId !== undefined && result.message_id !== expectedId)) throw new TelegramApiError('invalid_response');
  return result;
}

export async function requireOpenTopic(db: D1Database, topicKey: string) {
  const topic = await getTopic(db, topicKey);
  requireValid(!topic?.is_closed, 'topic_closed');
}

interface Operation {
  kind: 'reply' | 'complete' | 'notify' | 'artifact';
  key: string;
  hash: string;
  chat: number;
  thread: number | null;
  topicKey: string;
  msg?: MessageRow;
  editId?: number;
  count?: number;
}

// Once reserved, even a crash between the network response and D1 settlement
// must leave a non-reclaimable operation. Never infer rejection from silence.
export async function sendOnce(db: D1Database, op: Operation, send: () => Promise<unknown>, opts: Options) {
  const now = opts.now ?? Date.now;
  const opKey = op.kind + ':' + op.key;
  const replay = (row: NonNullable<Awaited<ReturnType<typeof getOutbox>>>) => {
    requireValid(row.payload_hash === op.hash, op.kind + '_already_attempted_with_other_payload');
    return { ok: row.status === 'sent', status: row.status, replayed: true,
      telegram_message_id: row.telegram_message_id, error: row.error_code ?? undefined };
  };
  const existing = await getOutbox(db, opKey);
  if (existing) return replay(existing);
  await requireOpenTopic(db, op.topicKey);
  const { reserved, row } = await reserveOutbox(db, {
    op_key: opKey, kind: op.kind, event_id: op.msg?.event_id, payload_hash: op.hash, created_at: now(),
  });
  if (!reserved) return replay(row);
  const timed = op.kind === 'reply' || op.kind === 'artifact';
  if (op.msg && timed) {
    await updateMessageProgress(db, op.msg.event_id, JSON.stringify({ stopped: true, reason: op.kind + '_reserved' }));
  }
  let first: SentMessage;
  try {
    const result = await send();
    const items = (op.count ?? 1) > 1 ? result : [result];
    if (!Array.isArray(items) || items.length !== (op.count ?? 1)) throw new TelegramApiError('invalid_response');
    first = items.map(v => confirm(v, op.chat, op.thread, op.editId))[0]!;
  } catch (err) {
    const error = err instanceof TelegramApiError ? err.kind : 'network_uncertain';
    const status = ['rejected', 'auth', 'rate_limited', 'conflict'].includes(error) ? 'rejected' : 'ambiguous';
    await settleOutbox(db, opKey, status, { updated_at: now(), error_code: error });
    return { ok: false, status, error };
  }
  const start = op.msg?.message_date ?? 0;
  const elapsed = Number.isSafeInteger(start) && start > 0 && Number.isSafeInteger(first.date) && first.date >= start
    ? first.date - start : null;
  const fields = { telegram_message_id: first.message_id, ...(timed && { reply_elapsed_s: elapsed }) };
  requireValid(await settleOutbox(db, opKey, 'sent', { ...fields, updated_at: now() }), 'settlement_failed');
  return { ok: true, status: 'sent', ...fields };
}

type Payload = { text?: string; content?: unknown };

function formatRejected(err: unknown) {
  if (!(err instanceof TelegramApiError) || err.kind !== 'rejected') return false;
  return err.errorCode === 404 || (err.errorCode === 400 &&
    /rich|unsupported (?:format|method)|method (?:not found|unknown)|can't parse (?:entities|blocks)/i.test(err.message));
}

function prepareText(token: string, chat: number, thread: number | null, payload: Payload, opts: Options, editId?: number) {
  requireValid((payload.text === undefined) !== (payload.content === undefined), 'invalid_content');
  const content = payload.text === undefined ? payload.content : { kind: 'plain', text: payload.text };
  requireValid(validateRichContent(content), 'invalid_content');
  const route = destination(chat, thread);
  const text = content.kind === 'plain' ? content.text : compilePlainFallback(content.blocks);
  requireValid(!!text.trim(), 'invalid_content');
  if (editId) requireValid(validText(text, 4000), 'invalid_edit_text');
  const send = async () => {
    if (editId) return callTelegramApi(token, 'editMessageText', { chat_id: chat, message_id: editId, text }, opts);
    if (content.kind === 'rich') {
      try {
        return await callTelegramApi(token, 'sendRichMessage',
          { ...route, rich_message: compileRichMessage(content.blocks) }, opts);
      } catch (err) {
        if (!formatRejected(err) || !validText(text, 4000)) throw err;
      }
    }
    return callTelegramApi(token, 'sendMessage', { ...route, text }, opts);
  };
  return { content, send };
}

export async function sendOrCompleteReply(db: D1Database, token: string, eventId: string,
  action: 'send' | 'complete', payload: Payload, opts: Options = {}) {
  const { chat, msg } = await ownerMessage(db, token, eventId);
  let editId: number | undefined;
  if (action === 'complete') {
    const reply = await getOutbox(db, 'reply:' + eventId);
    requireValid(reply?.status === 'sent' && reply.telegram_message_id && reply.telegram_message_id > 0,
      'confirmed_reply_required');
    editId = reply.telegram_message_id;
  } else requireValid(action === 'send', 'invalid_action');
  const { content, send } = prepareText(token, chat, msg.thread_id, payload, opts, editId);
  const kind = editId ? 'complete' : 'reply';
  const hash = await sha256Hex(JSON.stringify({ kind, eventId, content }));
  return sendOnce(db, { kind, key: eventId, hash, chat, thread: msg.thread_id, topicKey: msg.topic_key, msg, editId }, send, opts);
}

export async function sendOwnerMessage(db: D1Database, token: string, notificationKey: string,
  topicKey: string, payload: Payload, opts: Options = {}) {
  requireValid(typeof notificationKey === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(notificationKey), 'invalid_notification_key');
  requireValid(/^(general|thread:[1-9]\d*)$/.test(topicKey), 'invalid_topic_key');
  const chat = await ownerChat(db, token);
  const topic = await getTopic(db, topicKey);
  const thread = topic?.thread_id ?? null;
  requireValid(topicKeyFor(thread) === topicKey, 'topic_not_found');
  const { content, send } = prepareText(token, chat, thread, payload, opts);
  const hash = await sha256Hex(JSON.stringify({ topicKey, content }));
  return sendOnce(db, { kind: 'notify', key: notificationKey, hash, chat, thread, topicKey }, send, opts);
}

interface ProgressOptions extends Options {
  kind?: 'typing' | 'draft';
  text?: string;
  reason?: 'finished' | 'waiting';
  background?: boolean;
}

export async function updateResponseStatus(db: D1Database, token: string, eventId: string,
  action: 'begin' | 'keep' | 'end', opts: ProgressOptions = {}) {
  const { chat, msg } = await ownerMessage(db, token, eventId);
  return updateResponseStatusForRoute(db, token, chat, msg, action, opts);
}

// Call only with a server-validated immutable routing record; never accept route IDs from the model.
export async function updateResponseStatusForRoute(db: D1Database, token: string, chat: number, msg: MessageRow,
  action: 'begin' | 'keep' | 'end', opts: ProgressOptions = {}) {
  const eventId = msg.event_id;
  if (action === 'end') {
    const reason = opts.reason ?? 'finished';
    requireValid(['finished', 'waiting'].includes(reason), 'invalid_reason');
    await updateMessageProgress(db, eventId, JSON.stringify({ stopped: true, reason }));
    return { ok: true, stopped: true, reason };
  }
  requireValid(action === 'begin' || action === 'keep', 'invalid_action');
  await requireOpenTopic(db, msg.topic_key);
  const now = (opts.now ?? Date.now)();
  const prior = JSON.parse(msg.progress_json ?? '{}');
  const keys = ['reply:' + eventId, 'artifact:' + eventId];
  requireValid(!prior.stopped && !await db.prepare('SELECT 1 FROM outbox WHERE op_key IN (?,?)')
    .bind(...keys).first(), 'progress_stopped');
  requireValid(now < msg.received_at + 1_800_000, 'progress_expired');
  requireValid(!opts.background || prior.kind !== 'draft', 'progress_draft_active');
  const kind = opts.kind ?? prior.kind ?? 'typing';
  requireValid(kind === 'typing' || kind === 'draft', 'invalid_kind');
  const draft = kind === 'draft';
  const text = opts.text ?? prior.text;
  const draft_id = prior.draft_id ?? msg.message_id;
  if (draft) requireValid(validText(text, 4000) && Number.isSafeInteger(draft_id) && draft_id > 0, 'invalid_draft');
  if (prior.kind === kind && now - prior.sent_at < (draft ? 15000 : 4000)) {
    return { ok: true, kind, throttled: true, expires_at: prior.expires_at };
  }
  const expires_at = now + (draft ? 30000 : 5000);
  const state = JSON.stringify({ kind, sent_at: now, expires_at, ...(draft && { draft_id, text }) });
  // Compare and swap so a concurrent keep cannot overwrite a terminal marker.
  const claim = await db.prepare(`UPDATE messages SET progress_json=? WHERE event_id=? AND progress_json IS ?
    AND NOT EXISTS (SELECT 1 FROM outbox WHERE op_key IN (?,?))`)
    .bind(state, eventId, msg.progress_json, ...keys).run();
  requireValid(claim.meta.changes === 1, 'progress_changed');
  try {
    await callTelegramApi(token, draft ? 'sendMessageDraft' : 'sendChatAction', {
      ...destination(chat, msg.thread_id), ...(draft ? { draft_id, text } : { action: 'typing' }),
    }, opts);
  } catch (err) {
    await db.prepare('UPDATE messages SET progress_json=? WHERE event_id=? AND progress_json=?')
      .bind(msg.progress_json, eventId, state).run();
    throw err;
  }
  return { ok: true, kind, expires_at };
}

// A Worker can keep background work alive briefly after its response, not forever.
// No model calls and no new messages: only temporary Telegram chat actions.
export async function pulseTyping(send: () => Promise<unknown>, delayFirst = false) {
  const deadline = Date.now() + 24000;
  if (delayFirst) await new Promise(resolve => setTimeout(resolve, 4000));
  while (Date.now() < deadline) {
    const started = Date.now();
    try {
      await send();
    } catch (err) {
      if (err instanceof BridgeError && err.message !== 'progress_changed') return;
      if (err instanceof TelegramApiError) {
        // Avoid logging URLs, credentials, chat IDs, or question content.
        console.warn('typing signal failed', err.kind, err.httpStatus ?? '');
        if (err.kind !== 'network_uncertain') return;
      } else if (!(err instanceof BridgeError)) {
        console.warn('typing signal failed', 'internal');
        return;
      }
    }
    const delay = Math.max(0, 4000 - (Date.now() - started));
    if (Date.now() + delay >= deadline) return;
    await new Promise(resolve => setTimeout(resolve, delay));
  }
}

interface ApprovalInput {
  description?: string;
  ttl_seconds?: number;
  action_hash?: string;
  approval_id?: string;
}

export async function requestOrConsumeApproval(db: D1Database, token: string, eventId: string,
  action: 'request' | 'consume', input: ApprovalInput, opts: Options = {}) {
  const { chat, msg } = await ownerMessage(db, token, eventId);
  const now = opts.now ?? Date.now;
  const verify = (hash: string) => requireValid(input.action_hash === undefined ||
    (typeof input.action_hash === 'string' && constantTimeEqual(hash, input.action_hash)), 'action_hash_mismatch');
  if (action === 'consume') {
    const id = input.approval_id;
    requireValid(id, 'approval_id_required');
    const approval = await getApproval(db, id);
    requireValid(approval?.event_id === eventId, 'approval_not_found');
    verify(approval.action_hash);
    if (await consumeApproval(db, id, eventId, now())) {
      return { ok: true, approval_id: id, action_hash: approval.action_hash, status: 'consumed' };
    }
    const current = await getApproval(db, id);
    const status = current && ['pending', 'approved'].includes(current.status) && current.expires_at <= now()
      ? 'expired' : current?.status ?? 'not_found';
    return { ok: false, status, error: 'approval_' + status };
  }
  requireValid(action === 'request', 'invalid_action');
  await requireOpenTopic(db, msg.topic_key);
  const { description, ttl_seconds = 300 } = input;
  requireValid(validText(description, 512), 'invalid_description');
  requireValid(Number.isInteger(ttl_seconds) && ttl_seconds >= 30 && ttl_seconds <= 900, 'invalid_ttl');
  const action_hash = await sha256Hex(description);
  verify(action_hash);
  const nonce = randomHex(16), approval_id = 'apr_' + randomHex(12);
  const created_at = now(), expires_at = created_at + ttl_seconds * 1000;
  requireValid(await createApproval(db, { approval_id, nonce, event_id: eventId, description, action_hash,
    topic_key: msg.topic_key, thread_id: msg.thread_id, created_at, expires_at }), 'approval_conflict');
  const prompt = await callTelegramApi(token, 'sendMessage', {
    ...destination(chat, msg.thread_id), text: description + '\n#' + action_hash.slice(0, 12),
    reply_markup: { inline_keyboard: [[
      { text: 'Approve', callback_data: 'ap:' + nonce + ':y' },
      { text: 'Decline', callback_data: 'ap:' + nonce + ':n' },
    ]] },
  }, opts);
  const { message_id } = confirm(prompt, chat, msg.thread_id);
  requireValid(await setApprovalPromptMessageId(db, approval_id, message_id), 'approval_prompt_changed');
  return { ok: true, approval_id, action_hash, expires_at, status: 'pending' };
}
