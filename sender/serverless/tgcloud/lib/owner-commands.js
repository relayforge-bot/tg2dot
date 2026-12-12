// Called only after native owner, bot, chat, message freshness and route admission.
import { admitRoute, readUxConfig } from './ux-topics.js';

export const isOwnerCommand = message => message.text === '/help' || message.text === '/start' ||
  message.text === '/status' || message.text === '/drain' ||
  typeof message.text === 'string' && /^\/brief(?:\s|$)/u.test(message.text);

const directCommand = message => !Object.keys(message).some(key =>
  key.startsWith('forward_') || ['is_automatic_forward', 'via_bot', 'quote', 'reply_to_message',
    'external_reply', 'reply_to_story', 'reply_to_checklist_task_id', 'reply_to_poll_option_id'].includes(key));

function helpText(topic) {
  return [
    'Напишите своему dot или пришлите фото, документ или голосовое. Для голосовых нужно локальное распознавание.',
    '⚡ Сообщение в очереди. 👀 dot начал работу.',
    '/status — очередь по всем темам',
    '/drain — передать до трёх новых сообщений из очереди',
    ...(topic ? ['/brief — показать описание темы', '/brief текст — сохранить описание', '/brief - — удалить описание'] : []),
    '/help — показать эту справку',
    'Отправляйте команды отдельными сообщениями с интервалом от 10 секунд.',
  ].join('\n');
}

async function queueStatus(db, ux) {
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
  if (counts.blocked || counts.checking)
    lines.push('Попросите dot проверить доставку. Не отправляйте копию.');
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

export async function handleOwnerCommand(message, route, { db, api, config, control, drainPending, now }) {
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
    let text;
    if (message.text === '/help' || message.text === '/start') {
      text = helpText(!!topic);
    } else if (message.text === '/drain') {
      const drained = await drainPending?.({ operation: 'drain', args: {} },
        { contract: 'dot-bridge-management-v1', owner_id: config.owner_id, bot_id: config.bot_id });
      text = drainReport(drained);
    } else if (invalidBrief) {
      text = !topic ? 'Откройте тему, чтобы задать её описание.'
        : 'Описание не сохранено. Используйте /brief текст в одну строку без управляющих символов. Лимит — 320 единиц UTF-16.';
    } else if (brief === '') {
      text = topic.topic_brief ? 'Описание темы\n' + topic.topic_brief : 'Описания пока нет. Задайте его командой /brief текст.';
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
    } else text = await queueStatus(db, ux);
    await checkRoute();
    const sent = await api.sendMessage({ chat_id: config.chat_id, ...(route.kind === 'topic' ? { message_thread_id: route.thread_id } : {}),
      ...(brief === '' ? { link_preview_options: { is_disabled: true } } : {}), text });
    if (sent?.chat?.id !== config.chat_id || !Number.isSafeInteger(sent.message_id) || sent.message_id <= 0 ||
        (sent.message_thread_id ?? null) !== (route.thread_id ?? null)) throw Error('command_reply_unconfirmed');
    return invalidBrief ? { ...result, ok: false, code: 'invalid_topic_brief' } : { ...result, ok: true };
  } catch {
    // Once reserved, an uncertain reply or drain is never replayed for this command.
    return { ...result, ok: false, code: 'command_outcome_uncertain' };
  }
}
