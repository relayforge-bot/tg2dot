// Both dates are integer seconds from the Telegram Bot API. No local clock
// subtraction, client read receipt, or assumption about the dot's start time.
const positive = value => Number.isSafeInteger(value) && value > 0;
const validDuration = value => Number.isSafeInteger(value) && value >= 0;
const scope = {scope:'telegram_message_dates',resolution_ms:1000,client_visibility_measured:false};

export function exchangeTiming(result, questionDate, nowMs) {
  const sent = result.telegram_sent_at_s;
  if (result.ok !== true || result.status !== 'sent' || result.replayed ||
      !positive(questionDate) || !positive(sent) || sent < questionDate ||
      !Number.isFinite(nowMs) || sent > Math.floor(nowMs/1000)+60) return null;
  return {...scope,elapsed_s:sent-questionDate};
}

// A bounded owner-only read of the existing transport journal. No new write
// path, database schema, content, raw timestamps or exported message IDs.
export async function replySummary(db, userId) {
  const {results} = await db.prepare(`SELECT substr(t.result_json,1,2048) AS outcome
    FROM telegram_serverless_transport t
    JOIN telegram_binding b ON b.user_id=t.user_id AND b.singleton=1
    WHERE t.user_id=? AND t.kind='event' AND t.operation IN ('reply','artifact') AND t.state='sent'
      AND t.base_key GLOB ('event:' || b.bot_id || ':[0-9]*') AND t.key=t.base_key||'/'||t.operation
    ORDER BY t.updated_at DESC, t.rowid DESC LIMIT 50`).bind(userId).all();
  const confirmed = [];
  for (const {outcome} of results) {
    let entry;
    try { entry = JSON.parse(outcome); } catch { continue; }
    if (entry?.ok !== true || entry.status !== 'sent' || !positive(entry.telegram_message_id) || entry.replayed) continue;
    confirmed.push(validDuration(entry.reply_elapsed_s) ? entry.reply_elapsed_s : null);
  }
  const samples = confirmed.filter(validDuration).sort((a,b)=>a-b);
  const rank = p => samples[Math.ceil(samples.length*p)-1] ?? null;
  return {...scope,window:50,confirmed:confirmed.length,samples:samples.length,last_s:confirmed[0] ?? null,
    p50_s:rank(.5),p95_s:rank(.95),max_s:rank(1)};
}
