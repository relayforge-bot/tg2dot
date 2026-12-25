import { handleGroupUpdate } from './groups.ts';
import {
  claimNextForTopic, consumePairingToken, decideApproval, getApproval, getInstallation, getQueueSummary,
  getSubscription, getTopic, insertMessage, listTopics, recordCommandAttempt, setTopicBrief, sha256Hex,
  topicKeyFor, upsertTopicDisplay, upsertTopicLifecycle, type ApprovalRow, type AttachmentMeta, type Env, type MessageRow,
} from './db.ts';
import { deliverMessageEvent, drainPending } from './events.ts';
import { destination, pulseTyping, updateResponseStatus, validText, type Options } from './outbound.ts';
import { botIdFromToken, callTelegramApi, verifyWebhookSecret } from './telegram.ts';

export class BodyTooLarge extends Error {}

export async function boundedJson(request: Request, limit: number, extension?: {
  limit: number; authorize: () => Promise<boolean>;
}) {
  const reader = request.body?.getReader();
  if (!reader) throw new SyntaxError();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '', size = 0, allowed = limit;
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    size += chunk.value.byteLength;
    if (size > allowed && extension && size <= extension.limit && await extension.authorize()) {
      allowed = extension.limit;
    }
    if (size > allowed) {
      void reader.cancel().catch(() => {});
      throw new BodyTooLarge();
    }
    text += decoder.decode(chunk.value, { stream: true });
  }
  try {
    return { value: JSON.parse(text + decoder.decode()), size };
  } catch (err) {
    // A malformed body cannot qualify for the larger artifact allowance.
    if (size > limit) throw new BodyTooLarge();
    throw err;
  }
}

type FileInfo = Omit<AttachmentMeta, 'type'> & { length?: number };
interface Message {
  message_id: number;
  date: number;
  chat: { id: number; type: string };
  from?: { id: number; is_bot: boolean };
  message_thread_id?: number;
  media_group_id?: string;
  text?: string;
  caption?: string;
  entities?: Entity[];
  caption_entities?: Entity[];
  reply_to_message?: Message;
  forum_topic_created?: { name: string };
  general_forum_topic_edited?: { name?: string };
  forum_topic_edited?: { name?: string };
  photo?: FileInfo[];
  document?: FileInfo;
  voice?: FileInfo;
  audio?: FileInfo;
  video?: FileInfo;
  video_note?: FileInfo;
}
type Entity = { type: string; offset: number; length: number };
interface Callback {
  id: string;
  from: { id: number };
  message?: Message;
  data?: string;
}
interface Update {
  update_id: number;
  message?: Message;
  callback_query?: Callback;
  edited_message?: Message;
}
interface Context extends Options {
  db: D1Database;
  token: string;
  owner: string;
  nowMs: number;
}

const ack = () => new Response(null, { status: 200 });
const original = (m: Message, allowReply = false) =>
  (allowReply || !('reply_to_message' in m)) && !['forward_origin', 'forward_date', 'forward_from', 'quote', 'external_reply',
    'business_connection_id', 'edit_date', 'sender_chat', 'via_bot'].some(key => key in m);

async function bestEffort(c: Options & { token: string }, method: string, args: Record<string, unknown>) {
  await callTelegramApi(c.token, method, args, c).catch(() => {});
}

export function react(ctx: ExecutionContext, token: string, chat: number, message: number, emoji: string, opts: Options = {}) {
  ctx.waitUntil(bestEffort({ ...opts, token }, 'setMessageReaction', {
    chat_id: chat, message_id: message, reaction: [{ type: 'emoji', emoji }],
  }));
}

async function topicService(c: Context, m: Message) {
  const thread = m.message_thread_id ?? null;
  if ('general_forum_topic_hidden' in m || 'general_forum_topic_unhidden' in m) {
    await upsertTopicLifecycle(c.db, null, 'general_forum_topic_hidden' in m, m.message_id, c.nowMs);
  } else if ('forum_topic_closed' in m || 'forum_topic_reopened' in m) {
    if (thread) await upsertTopicLifecycle(c.db, thread, 'forum_topic_closed' in m, m.message_id, c.nowMs);
  } else if (m.general_forum_topic_edited) {
    const { name } = m.general_forum_topic_edited;
    if (name !== undefined) await upsertTopicDisplay(c.db, null, name, m.message_id, c.nowMs);
  } else if (m.forum_topic_created || m.forum_topic_edited) {
    const name = m.forum_topic_created?.name ?? m.forum_topic_edited?.name;
    if (thread && name !== undefined) await upsertTopicDisplay(c.db, thread, name, m.message_id, c.nowMs);
  } else return false;
  return true;
}

export async function queueSummary(db: D1Database, now: number) {
  const summary = await getQueueSummary(db, now);
  const timing = await db.prepare(`SELECT MIN(received_at) AS oldest, MIN(next_attempt_at) AS next_attempt_at
    FROM messages WHERE delivery_state='pending'`).first<{oldest: number | null; next_attempt_at: number | null}>();
  const { results } = await db.prepare(`SELECT event_id FROM messages WHERE read_at IS NULL OR delivery_state='failed'
    ORDER BY (delivery_state = 'delivered'), update_id DESC LIMIT 10`).all<{ event_id: string }>();
  return { ...summary, oldest_pending_age_s: timing?.oldest == null ? null : Math.max(0, Math.floor((now - timing.oldest) / 1000)),
    next_attempt_at: timing?.next_attempt_at ?? null, event_ids: results.map(r => r.event_id) };
}

async function menu(c: Context, thread: number | null, page: string) {
  const buttons = [{ text: 'Queue', callback_data: 'm:q' }, { text: 'Help', callback_data: 'm:h' }];
  if (thread) buttons.push({ text: 'Topic', callback_data: 'm:t' });
  let text = 'Help\nSend a message here to forward it to dot.\n/status — queue status\n/brief — topic brief' +
    '\n/brief text — save, /brief - — clear\n/drain — retry delivery';
  if (page === 'm:q') {
    const q = await queueSummary(c.db, c.nowMs);
    const retry = q.next_attempt_at == null ? '—' : Math.max(0, Math.ceil((q.next_attempt_at - c.nowMs) / 1000)) + ' s';
    text = 'Queue\nPending ' + q.pending + ' · Delivering ' + q.delivering + ' · Failed ' + q.failed +
      '\nOldest waiting ' + (q.oldest_pending_age_s ?? 0) + ' s\nNext retry in ' + retry +
      '\nTopics ' + (await listTopics(c.db)).length;
  } else if (page === 'm:t') {
    const topic = await getTopic(c.db, topicKeyFor(thread));
    text = 'Topic ' + (topic?.name ?? topicKeyFor(thread)) + '\n' + (topic?.brief ?? 'No brief set');
  }
  return { text, reply_markup: { inline_keyboard: [buttons] } };
}

async function callback(c: Context, q: Callback, chat: number, bot: number) {
  const m = q.message;
  if (q.from?.id !== chat || !m || m.chat?.id !== chat || !m.message_id ||
    m.from?.id !== bot || !Number.isSafeInteger(m.date) || m.date <= 0) return;
  const target = { chat_id: chat, message_id: m.message_id };
  const match = /^ap:([a-f0-9]{32}):([yn])$/.exec(q.data ?? '');
  if (match) {
    const nonce = match[1]!;
    const row = await c.db.prepare('SELECT * FROM approvals WHERE nonce=?').bind(nonce).first<ApprovalRow>();
    if (!row || row.prompt_message_id !== m.message_id || row.thread_id !== (m.message_thread_id ?? null)) return;
    await decideApproval(c.db, nonce, match[2] === 'y' ? 'approved' : 'rejected', c.nowMs);
    const current = await getApproval(c.db, row.approval_id);
    const label = current?.status === 'rejected' ? 'Declined' :
      current?.status === 'approved' || current?.status === 'consumed' ? 'Approved' : 'Expired';
    await bestEffort(c, 'editMessageText', { ...target, text: label + '\n' + row.description,
      reply_markup: { inline_keyboard: [] } });
  } else {
    const age = c.nowMs - m.date * 1000;
    if (!q.data || !['m:h', 'm:q', 'm:t'].includes(q.data) ||
      !Number.isSafeInteger(age) || age < 0 || age > 900000) return;
    await bestEffort(c, 'editMessageText', { ...target, ...await menu(c, m.message_thread_id ?? null, q.data) });
  }
  await bestEffort(c, 'answerCallbackQuery', { callback_query_id: q.id });
}

async function ensureTopic(c: Context, thread: number | null) {
  const key = topicKeyFor(thread);
  await c.db.prepare('INSERT OR IGNORE INTO topics(topic_key,thread_id,updated_at) VALUES (?,?,?)')
    .bind(key, thread, c.nowMs).run();
  return getTopic(c.db, key);
}

async function command(c: Context, m: Message, id: number, name: string, argument: string) {
  if (!original(m, name === 'status') || !await recordCommandAttempt(c.db, id, c.nowMs, 10000)) return;
  const thread = m.message_thread_id ?? null;
  const route = destination(m.chat.id, thread);
  if (name === 'brief') {
    const topic = await ensureTopic(c, thread);
    let text = topic?.brief ?? 'No brief set';
    if (argument) {
      if (!validText(argument, 320)) text = 'Up to 320 characters allowed.';
      else {
        await setTopicBrief(c.db, topicKeyFor(thread), argument === '-' ? null : argument, c.nowMs);
        text = argument === '-' ? 'Brief cleared.' : 'Brief saved.';
      }
    }
    await bestEffort(c, 'sendMessage', { ...route, text });
  } else if (name === 'drain') {
    const results = await drainPending(c.db, { ...c, userId: c.owner, maxItems: 3, allowFailed: true }).catch(() => null);
    const sent = results?.filter(r => ['delivered', 'already_read'].includes(r.outcome)).length;
    const text = results ? 'Delivered ' + sent + ' of ' + results.length : 'Unable to retry delivery right now.';
    await bestEffort(c, 'sendMessage', { ...route, text });
  } else {
    await bestEffort(c, 'sendMessage', { ...route, ...await menu(c, thread, name === 'status' ? 'm:q' : 'm:h') });
  }
}

function attachment(m: Message): AttachmentMeta | undefined {
  for (const type of ['photo', 'document', 'voice', 'audio', 'video', 'video_note'] as const) {
    const file = type === 'photo' ? m.photo?.slice().sort((a, b) =>
      (b.width ?? 0) * (b.height ?? 0) - (a.width ?? 0) * (a.height ?? 0) ||
      (b.file_size ?? 0) - (a.file_size ?? 0))[0] : m[type];
    if (!file?.file_id) continue;
    const { file_id, file_name, mime_type, file_size, duration, width, height } = file;
    const side = type === 'video_note' ? file.length : undefined;
    return { type, file_id, file_name, mime_type, file_size, duration, width: side ?? width, height: side ?? height };
  }
}

function replyContext(reply?: Message) {
  if (!reply) return null;
  const snippet = (reply.text ?? reply.caption ?? '').slice(0, 512).replace(/[\uD800-\uDBFF]$/, '');
  const entities = (reply.entities ?? reply.caption_entities)?.filter(e =>
    e.offset >= 0 && e.length > 0 && e.offset + e.length <= snippet.length)
    .map(({ type, offset, length }) => ({ type, offset, length }));
  return JSON.stringify({ message_id: reply.message_id, from_is_bot: reply.from?.is_bot === true,
    [reply.text != null ? 'text' : 'caption']: snippet, entities });
}

function retry(delay: number | null) {
  const headers = new Headers();
  if (delay != null) headers.set('Retry-After', String(Math.max(1, Math.min(60, Math.ceil(delay / 1000)))));
  return new Response(null, { status: 503, headers });
}

async function blockedTopic(c: Context, ctx: ExecutionContext, topic: string, event: string) {
  const head = await c.db.prepare(`SELECT event_id, delivery_state, delivery_attempts, next_attempt_at
    FROM messages WHERE topic_key=? AND delivery_state!='delivered' ORDER BY update_id LIMIT 1`)
    .bind(topic).first<Pick<MessageRow, 'event_id' | 'delivery_state' | 'delivery_attempts' | 'next_attempt_at'>>();
  if (head?.delivery_state !== 'pending') return ack();
  const delay = (head.next_attempt_at ?? 0) - (c.now ?? Date.now)();
  if (delay <= 0) {
    // A concurrent delivery released the topic between our claim and read.
    ctx.waitUntil(drainPending(c.db, { ...c, userId: c.owner }).catch(() => {}));
  } else if (head.event_id === event && head.delivery_attempts >= 1 && head.delivery_attempts <= 6 && delay <= 60000) {
    // Keep the head's own retry alive without multiplying retries for younger updates.
    return retry(delay);
  }
  return ack();
}

async function admit(c: Context, ctx: ExecutionContext, m: Message, id: number, bot: number) {
  if ('sticker' in m || 'animation' in m) return ack();
  const file = attachment(m);
  if (!file && !m.text) return ack();
  const thread = m.message_thread_id ?? null;
  const topic = await ensureTopic(c, thread);
  const topic_key = topicKeyFor(thread);
  const event_id = 'evt_tg_' + await sha256Hex([bot, m.chat.id, id, m.message_id].join(':'));
  const fresh = await insertMessage(c.db, {
    event_id, update_id: id, message_id: m.message_id, thread_id: thread, topic_key,
    media_group_id: m.media_group_id, message_type: file?.type ?? 'text', message_date: m.date,
    received_at: c.nowMs, text: m.text, caption: m.caption, reply_to_json: replyContext(m.reply_to_message),
    attachments_json: file ? JSON.stringify([file]) : null,
    topic_name_snapshot: topic?.name, topic_brief_snapshot: topic?.brief,
  });
  if (fresh) react(ctx, c.token, m.chat.id, m.message_id, '⚡', c);
  const sub = await getSubscription(c.db);
  if (sub?.state !== 'active' || sub.expires_at <= c.nowMs || sub.user_id !== c.owner) return ack();
  if (fresh) ctx.waitUntil(pulseTyping(()=>updateResponseStatus(c.db,c.token,event_id,'keep',{...c,kind:'typing',background:true,timeoutMs:5000})));
  const now = c.now ?? Date.now;
  for (let i = 0; i < 4; i++) {
    const head = await claimNextForTopic(c.db, topic_key, crypto.randomUUID(), now(), 30000);
    if (!head) return i === 0 ? blockedTopic(c, ctx, topic_key, event_id) : ack();
    const result = await deliverMessageEvent(c.db, head, sub, { ...c, allowInlineRetry: true });
    if (result.shouldReturn503) return retry(result.retryAfterMs);
    if (result.outcome !== 'delivered' && result.outcome !== 'already_read') break;
  }
  return ack();
}

export async function handleTelegramWebhook(request: Request, env: Env, ctx: ExecutionContext, opts: Options = {}) {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token || !await verifyWebhookSecret(token, request.headers.get('x-telegram-bot-api-secret-token'))) {
    return new Response(null, { status: 403 });
  }
  let update: Update;
  try {
    update = (await boundedJson(request, 256 * 1024)).value;
  } catch (err) {
    return new Response(null, { status: err instanceof BodyTooLarge ? 413 : 400 });
  }
  if (!Number.isSafeInteger(update?.update_id) || update.update_id < 0 || update.edited_message) return ack();
  const { message: m, update_id: id } = update;
  const db = env.DB, bot = botIdFromToken(token), nowMs = (opts.now ?? Date.now)();
  if (m && ['group', 'supergroup'].includes(m.chat?.type)) return handleGroupUpdate(env, ctx, m, id, opts);
  if (m && ((m.text != null && typeof m.text !== 'string') || m.chat?.type !== 'private' ||
    !Number.isSafeInteger(m.chat.id) || m.chat.id <= 0 ||
    m.from?.id !== m.chat.id || m.from.is_bot !== false || !Number.isSafeInteger(m.message_id) || m.message_id <= 0 ||
    (m.message_thread_id != null && (!Number.isSafeInteger(m.message_thread_id) || m.message_thread_id <= 0)))) return ack();
  const cmd = m?.text?.match(/^\/(start|help|brief|status|drain)(?:\s+([\s\S]*))?$/);
  const start = cmd?.[1] === 'start';
  if (m && start) {
    if (!original(m) || 'forward_sender_name' in m || 'forward_from_chat' in m || 'is_automatic_forward' in m ||
      (m.entities != null && (!Array.isArray(m.entities) ||
      m.entities.some(e => e?.type === 'blockquote' || e?.type === 'expandable_blockquote')))) return ack();
    const payload = cmd[2];
    if (payload && /^[A-Za-z0-9_-]{32,128}$/.test(payload) &&
      await consumePairingToken(db, await sha256Hex(payload), m.chat.id, bot, id, nowMs)) {
      await bestEffort({ ...opts, token }, 'sendMessage', { ...destination(m.chat.id, m.message_thread_id ?? null),
        text: 'Connected! You can write here — messages will go straight to dot.' });
      return ack();
    }
  }
  const inst = await getInstallation(db);
  if (m && start && inst?.state === 'awaiting_start' && inst.owner_user_id && inst.bot_id === bot &&
    inst.owner_chat_id === null && inst.webhook_active && Number.isSafeInteger(m.date) && m.date > 0 &&
    m.date <= 8640000000000 && await recordCommandAttempt(db, id, nowMs, 10_000, bot)) {
    await bestEffort({ ...opts, token }, 'sendMessage', { ...destination(m.chat.id, m.message_thread_id ?? null),
      text: 'Откройте свежую ссылку подключения из Dot' });
    return ack();
  }
  if (!inst?.owner_user_id || !inst.owner_chat_id || inst.bot_id !== bot || id === inst.pairing_update_id) return ack();
  const c = { ...opts, db, token, nowMs, owner: inst.owner_user_id };
  if (m && (m.chat.id !== inst.owner_chat_id || !Number.isSafeInteger(m.date) || m.date <= 0 ||
    m.date > 8640000000000 || (inst.paired_at != null && m.date < Math.floor(inst.paired_at / 1000) - 60))) return ack();
  if (m && await topicService(c, m)) return ack();
  if (update.callback_query) {
    await callback(c, update.callback_query, inst.owner_chat_id, bot);
    return ack();
  }
  if (!m || 'edit_date' in m || 'business_connection_id' in m) return ack();
  if (cmd) {
    if (!cmd[2] || cmd[1] === 'brief') await command(c, m, id, cmd[1]!, cmd[2]?.trim() ?? '');
    return ack();
  }
  return admit(c, ctx, m, id, bot);
}
