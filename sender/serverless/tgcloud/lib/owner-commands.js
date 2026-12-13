// Called only after native owner, bot, chat, message freshness and route admission.
import { canonicalJson } from './ux-contract.js';
import { admitRoute, readUxConfig } from './ux-topics.js';

export const isOwnerCommand = message => message.text === '/help' || message.text === '/start' ||
  message.text === '/status' || message.text === '/drain' ||
  typeof message.text === 'string' && /^\/brief(?:\s|$)/u.test(message.text);

const directCommand = message => !Object.keys(message).some(key =>
  key.startsWith('forward_') || ['is_automatic_forward', 'via_bot', 'quote', 'reply_to_message',
    'external_reply', 'reply_to_story', 'reply_to_checklist_task_id', 'reply_to_poll_option_id'].includes(key));

function helpText(topic) {
  return [
    'Отправьте своему dot текст, фото, видео, альбом, документ или голосовое. Для голосовых нужно локальное распознавание.',
    '⚡ Сообщение в очереди. 👀 dot начал работу.',
    '/status — очередь по всем темам',
    '/drain — передать до трёх новых сообщений из очереди',
    ...(topic ? ['/brief — показать описание темы', '/brief текст — сохранить описание', '/brief - — удалить описание'] : []),
    '/help — показать эту справку',
    'Отправляйте команды отдельными сообщениями с интервалом от 10 секунд.',
  ].join('\n');
}

// Only surface a future check bound to the current active relay. A pending
// row is never evidence that a callback, a reply or even this task completed.
async function nextCheck(db, config, now) {
  try {
    const wake = await db.get(`SELECT w.due_at FROM dot_bridge_recovery_wake w
      JOIN dot_bridge_relay_config r ON w.singleton=r.singleton AND w.owner_id=r.owner_id
        AND w.bot_id=r.bot_id AND w.chat_id=r.chat_id AND w.sender_id=r.sender_id
      WHERE w.singleton=1 AND r.enabled=1 AND w.owner_id=:owner AND w.bot_id=:bot
        AND w.chat_id=:chat AND w.sender_id=:sender AND w.remaining>0`, {
      ':owner': config.owner_id, ':bot': config.bot_id, ':chat': config.chat_id, ':sender': config.sender_id,
    });
    const due = wake?.due_at;
    if (Number.isSafeInteger(due) && due > now && due - now <= 86400000) {
      const iso = new Date(due).toISOString();
      return iso.slice(8,10) + '.' + iso.slice(5,7) + ' в ' + iso.slice(11,19) + ' UTC';
    }
  } catch { /* Queue counts are still useful in an older installation. */ }
  return null;
}

async function queueStatus(db, ux, config, now) {
  const delivery = await db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='dot_bridge_delivery'", {});
  // The inbox is authoritative. A stale sidecar for a settled row or another
  // payload must not inflate the counts. Use a single snapshot across versions.
  const queues = ["SELECT 1 AS v, update_id, payload_sha256 FROM dot_bridge_inbox WHERE state='pending'"];
  if (ux) queues.push("SELECT 2 AS v, update_id, payload_sha256 FROM dot_bridge_ux_inbox WHERE state='pending'");
  const phases = delivery ? `SELECT d.phase FROM pending p LEFT JOIN dot_bridge_delivery d
    ON d.relay_version=p.v AND d.update_id=p.update_id AND d.payload_sha256=p.payload_sha256`
    : 'SELECT NULL AS phase FROM pending';
  const counts = await db.get(`WITH pending AS (${queues.join(' UNION ALL ')}), items AS (${phases})
    SELECT count(*) AS total, count(CASE WHEN phase='blocked' THEN 1 END) AS blocked,
      count(CASE WHEN phase='sending' THEN 1 END) AS sending,
      count(CASE WHEN phase='reconcile' THEN 1 END) AS checking FROM items`, {});
  const lines = ['В очереди: ' + counts.total + '. Заблокировано: ' + counts.blocked + '.'];
  if (counts.sending || counts.checking)
    lines.push('Передача: ' + counts.sending + '. Сверка: ' + counts.checking + '.');
  const check = ux && counts.total > counts.blocked ? await nextCheck(db, config, now()) : null;
  if (check) lines.push('Следующая проверка — ' + check + '.');
  if (counts.blocked || (counts.checking && !check))
    lines.push('Попросите dot проверить доставку. Не отправляйте копию.');
  else if (check) lines.push('Не отправляйте копию.');
  else if (counts.total > counts.sending)
    lines.push('/drain запускает передачу только новых сообщений.');
  return lines.join('\n');
}

function drainReport(result) {
  if (!Number.isInteger(result?.accepted_count) || result.accepted_count < 0 || result.accepted_count > 3)
    return 'Передачу очереди подтвердить не удалось. Проверьте /status через 10 секунд.';
  const lines = ['Передано из очереди: ' + result.accepted_count + '.'];
  if (result.rejected_count) lines.push('Отклонено: ' + result.rejected_count + '.');
  if (!result.ok || result.failed_count) lines.push('Доставка части сообщений не подтверждена. Не отправляйте копии.');
  else if (result.bootstrap_pending) lines.push('Очередь ещё не готова к передаче.');
  else if (!result.accepted_count && !result.rejected_count) lines.push('Нет новых сообщений, готовых к передаче.');
  lines.push('Проверьте /status через 10 секунд.');
  return lines.join('\n');
}

// A display-only menu. It cannot run /drain, mutate a brief or decide an
// approval. The signed source is the owner's command, not client-supplied text.
const menuKeys = ['owner_id', 'bot_id', 'chat_id', 'sender_id'];
const panels = { h: 'Справка', q: 'Очередь', t: 'Тема' };
const menuFailure = () => ({ ok: false, code: 'menu_unavailable', automatic_retry_allowed: false });
const menuHeading = 'tg2dot · ';
const briefText = topic => topic.topic_brief ? 'Описание темы\n' + topic.topic_brief :
  'Описания пока нет. Задайте его командой /brief текст.';

async function menuRelay(db, config) {
  const relay = await db.get('SELECT * FROM dot_bridge_relay_config WHERE singleton=1', {});
  return relay?.enabled === 1 && menuKeys.every(k => relay[k] === config[k]) &&
    /^[0-9a-f]{64}$/.test(relay.relay_key_hex) ? relay : null;
}

async function menuToken(relay, message, panel, crypto) {
  const bytes = Uint8Array.from(relay.relay_key_hex.match(/../g), pair => parseInt(pair, 16));
  const key = await crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const wire = JSON.stringify(['tg2dot-menu-v1', encodeURIComponent(relay.owner_id), relay.bot_id, relay.chat_id,
    message.message_thread_id ?? null, message.message_id, message.date, message.text, panel]);
  const signature = await crypto.subtle.sign('HMAC', key, Uint8Array.from(wire, ch => ch.charCodeAt(0)));
  return 'm1.' + panel + '.' + Array.from(new Uint8Array(signature, 0, 16), b => b.toString(16).padStart(2, '0')).join('');
}

async function menuView(relay, source, panel, body, crypto) {
  const heading = menuHeading + panels[panel];
  const keys = source.message_thread_id ? ['q','t','h'] : ['q','h'];
  const buttons = await Promise.all(keys.map(async key => ({
    text: (key === panel ? '• ' : '') + panels[key],
    ...(key === panel ? {style:'primary'} : {}),
    callback_data: await menuToken(relay, source, key, crypto),
  })));
  return { text: heading + '\n\n' + body + '\n\nКнопки доступны 15 минут. Обновить меню — /help.',
    entities: [{ type: 'bold', offset: 0, length: heading.length }],
    link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: [buttons] } };
}

export function createMenuHandler({ db, api, now = Date.now, crypto: supplied }) {
  return async (query, ctx) => {
    try {
      if (!ctx || ['contract','initData','init_data','receipt_proof'].some(k => Object.hasOwn(ctx, k)) ||
          !Number.isSafeInteger(ctx.update?.update_id) || ctx.update.update_id < 0 ||
          Object.keys(ctx.update).length !== 2 || canonicalJson(query) !== canonicalJson(ctx.update.callback_query) ||
          typeof query.id !== 'string' || !query.id.length || query.id.length > 256 ||
          query.inline_message_id || query.game_short_name) return menuFailure();
      const match = typeof query.data === 'string' && /^m1\.([qth])\.[0-9a-f]{32}$/.exec(query.data);
      if (!match) return menuFailure();
      const panel = match[1], msg = query.message, source = msg?.reply_to_message;
      const config = await db.get('SELECT * FROM dot_bridge_config WHERE singleton=1', {});
      const unsafe = item => Object.keys(item).some(k => k.startsWith('forward_') ||
        ['via_bot','sender_chat','is_automatic_forward','business_connection_id','sender_business_bot',
          'guest_query_id','receiver_user','ephemeral_message_id','direct_messages_topic'].includes(k));
      if (!source || config?.enabled !== 1 || config.chat_id !== config.sender_id ||
          query.from?.id !== config.sender_id || query.from.is_bot !== false || msg.from?.id !== config.bot_id ||
          msg.from.is_bot !== true || msg.chat?.id !== config.chat_id || msg.chat.type !== 'private' ||
          !Number.isSafeInteger(msg.message_id) || msg.message_id <= 0 || !msg.date ||
          typeof msg.text !== 'string' || !msg.text.startsWith(menuHeading) || unsafe(msg) ||
          msg.message_thread_id !== source.message_thread_id || unsafe(source) || !directCommand(source) ||
          source.edit_date !== undefined || !['/help','/start'].includes(source.text) ||
          !Number.isSafeInteger(source.date) || source.date > Math.floor(now() / 1000) + 60 ||
          !msg.reply_markup?.inline_keyboard?.[0]?.some(button => button.callback_data === query.data))
        return menuFailure();
      const relay = await menuRelay(db, config);
      const crypto = supplied ?? globalThis.crypto;
      if (!relay) return menuFailure();
      const expected = await menuToken(relay, source, panel, crypto);
      let diff = expected.length ^ query.data.length;
      for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ query.data.charCodeAt(i);
      if (diff) return menuFailure();
      const ux = await readUxConfig(db, config);
      const topic = source.message_thread_id ? await db.get('SELECT * FROM dot_bridge_topics WHERE thread_id=:id',
        { ':id': source.message_thread_id }) : null;
      if (!ux || (panel === 't' && !topic)) return menuFailure();
      admitRoute(source, ux, topic);
      const bot = await api.getMe();
      if (bot?.id !== config.bot_id || bot.is_bot !== true) return menuFailure();
      if (now() >= (source.date + 900) * 1000) {
        await api.answerCallbackQuery({ callback_query_id: query.id, text: 'Меню устарело. Отправьте /help.' });
        return menuFailure();
      }
      const body = panel === 'q' ? await queueStatus(db, true, config, now) : panel === 't' ? briefText(topic) : helpText(!!topic);
      const view = await menuView(relay, source, panel, body, crypto);
      const live = await db.get('SELECT * FROM dot_bridge_config WHERE singleton=1', {});
      if (live?.enabled !== 1 || !menuKeys.every(k => live[k] === config[k]) ||
          (await menuRelay(db, live))?.relay_key_hex !== relay.relay_key_hex) return menuFailure();
      const active = await readUxConfig(db, live);
      if (!active || now() >= (source.date + 900) * 1000) return menuFailure();
      admitRoute(source, active, topic ? await db.get('SELECT * FROM dot_bridge_topics WHERE thread_id=:id',
        { ':id': topic.thread_id }) : null);
      await api.answerCallbackQuery({ callback_query_id: query.id });
      if (msg.text !== view.text)
        await api.editMessageText({ chat_id: config.chat_id, message_id: msg.message_id, ...view });
      return { ok: true, handled: true };
    } catch { return menuFailure(); }
  };
}

export async function handleOwnerCommand(message, route, { db, api, config, control, drainPending, now, crypto }) {
  const result = { handled: true, queued: false, automatic_retry_allowed: false };
  if (!directCommand(message)) return { ...result, ok: true, ignored: true };
  const brief = message.text.startsWith('/brief') ? message.text.slice(6).trim() : null;
  const invalidBrief = brief !== null && (route.kind !== 'topic' || brief.length > 320 ||
      /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u.test(message.text) || /[\ud800-\udfff]/u.test(brief));
  // The Telegram timestamp rejects late replays, including a replay after a
  // future clock tick. The independent native clock bounds concurrent bursts.
  const withinBudget = 'last_command_at<=:at-10000 AND last_command_date<=:date-10';
  const claimed = await db.run(`UPDATE dot_bridge_ingress_control
    SET last_seen_command_date=:date,
        last_command_at=CASE WHEN ${withinBudget} THEN :at ELSE last_command_at END,
        last_command_date=CASE WHEN ${withinBudget} THEN :date ELSE last_command_date END
    WHERE singleton=1 AND owner_id=:owner AND bot_id=:bot AND chat_id=:chat AND sender_id=:sender
      AND accept_after=:cutoff AND last_seen_command_date<:date
      AND EXISTS (SELECT 1 FROM dot_bridge_config WHERE singleton=1 AND owner_id=:owner
        AND bot_id=:bot AND chat_id=:chat AND sender_id=:sender AND enabled=1)`,
    { ':owner': config.owner_id, ':bot': config.bot_id, ':chat': config.chat_id, ':sender': config.sender_id,
      ':cutoff': control.accept_after, ':at': now(), ':date': message.date });
  // A throttled command also advances the watermark: a replay can never turn
  // into an authorization just because a Telegram/API request was delayed.
  const admitted = Number(claimed.rowsAffected) === 1 &&
    await db.get('SELECT 1 AS admitted FROM dot_bridge_ingress_control WHERE singleton=1 AND last_command_date=:date', { ':date': message.date });
  if (!admitted) return { ...result, ok: true, ignored: true, code: 'duplicate_or_rate_limited' };

  const checkRoute = async () => {
    const live = await db.get('SELECT * FROM dot_bridge_config WHERE singleton=1', {});
    if (!live || live.enabled !== 1 || ['owner_id', 'bot_id', 'chat_id', 'sender_id'].some(key => live[key] !== config[key]))
      throw Error('command_binding_changed');
    const ux = await readUxConfig(db, config, { includeDisabled: true });
    if (ux?.enabled === 1) {
      const topic = message.message_thread_id ? await db.get('SELECT * FROM dot_bridge_topics WHERE thread_id=:id', { ':id': message.message_thread_id }) : null;
      const current = admitRoute(message, ux, topic);
      if (current.kind !== route.kind || current.thread_id !== route.thread_id) throw Error('command_route_changed');
      return { ux: true, topic };
    } else if (route.kind !== 'legacy_general' || message.message_thread_id !== undefined || ux?.topic_activation_at) {
      throw Error('command_route_changed');
    }
    return { ux: false, topic: null };
  };
  try {
    const { ux, topic } = await checkRoute();
    let text, menu;
    if (message.text === '/help' || message.text === '/start') {
      text = helpText(!!topic);
      // Older projects may lack a relay table. Keep plain help usable there.
      if (ux) {
        try {
          const relay = await menuRelay(db, config);
          if (relay) menu = await menuView(relay, message, 'h', text, crypto);
        } catch { /* no new send attempted */ }
      }
    } else if (message.text === '/drain') {
      const drained = await drainPending?.({ operation: 'drain', args: {} },
        { contract: 'dot-bridge-management-v1', owner_id: config.owner_id, bot_id: config.bot_id });
      text = drainReport(drained);
    } else if (invalidBrief) {
      text = !topic ? 'Откройте тему, чтобы задать её описание.'
        : 'Описание не сохранено. Используйте /brief текст в одну строку без управляющих символов. Лимит — 320 единиц UTF-16.';
    } else if (brief === '') {
      text = briefText(topic);
    } else if (brief !== null) {
      const updated = await db.run(`UPDATE dot_bridge_topics SET topic_brief=:brief
        WHERE thread_id=:thread AND owner_id=:owner AND bot_id=:bot AND chat_id=:chat AND state='open'
        AND EXISTS (SELECT 1 FROM dot_bridge_config WHERE singleton=1 AND owner_id=:owner AND bot_id=:bot
          AND chat_id=:chat AND sender_id=:sender AND enabled=1)
        AND EXISTS (SELECT 1 FROM dot_bridge_ux_config WHERE singleton=1 AND owner_id=:owner AND bot_id=:bot
          AND chat_id=:chat AND sender_id=:sender AND enabled=1)
        AND EXISTS (SELECT 1 FROM dot_bridge_ingress_control WHERE singleton=1 AND last_command_date=:date)`,
        { ':brief': brief === '-' ? null : brief, ':thread': route.thread_id, ':owner': config.owner_id, ':bot': config.bot_id,
          ':chat': config.chat_id, ':sender': config.sender_id, ':date': message.date });
      if (Number(updated.rowsAffected) !== 1) throw Error('command_route_changed');
      text = brief === '-' ? 'Описание темы удалено.' : 'Описание темы сохранено.';
    } else text = await queueStatus(db, ux, config, now);
    await checkRoute();
    const sent = await api.sendMessage({ chat_id: config.chat_id, ...(route.kind === 'topic' ? { message_thread_id: route.thread_id } : {}),
      ...(brief === '' ? { link_preview_options: { is_disabled: true } } : {}), text,
      ...(menu ? { ...menu, reply_parameters: { message_id: message.message_id, allow_sending_without_reply: false } } : {}) });
    if (sent?.chat?.id !== config.chat_id || !Number.isSafeInteger(sent.message_id) || sent.message_id <= 0 ||
        (sent.message_thread_id ?? null) !== (route.thread_id ?? null)) throw Error('command_reply_unconfirmed');
    return invalidBrief ? { ...result, ok: false, code: 'invalid_topic_brief' } : { ...result, ok: true };
  } catch {
    // Once reserved, an uncertain reply or drain is never replayed for this command.
    return { ...result, ok: false, code: 'command_outcome_uncertain' };
  }
}
