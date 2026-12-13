import {createHash} from 'node:crypto';

// A saved base webhook is an intermediate checkpoint. Losing the shared secret
// must never make an already paired installation look like a fresh bootstrap.
export function nativeWindow(phase, code) {
  if (['not_started','prepared','deployed'].includes(phase) && !code) return 'install';
  if (phase==='deploying' || (phase==='uncertain' &&
      /^native_(prepare|deploy|activation)_(pending|uncertain)$/.test(code))) return 'inspect';
  return 'closed';
}

export async function setupAccess(db, bound, userId, secret, receiverUrl) {
  if (!bound) return {bootstrap:true, native:'closed'};
  const row = await db.prepare(`SELECT b.bot_id, b.chat_id, b.sender_id,
      c.user_id AS bridge_owner, c.receiver_url, c.secret_hash,
      m.user_id AS native_owner, m.phase, m.result_code
    FROM probe_owner o
    LEFT JOIN telegram_binding b ON b.singleton=o.singleton AND b.user_id=o.user_id
    LEFT JOIN telegram_bridge_config c ON c.singleton=o.singleton
    LEFT JOIN telegram_serverless_native_migration m ON m.singleton=o.singleton
    WHERE o.singleton=1 AND o.user_id=?`).bind(bound.user_id).first();
  const closed = {bootstrap:false, native:'closed'};
  if (!row || row.native_owner && row.native_owner!==userId) return closed;
  const paired = Number.isSafeInteger(row.bot_id) && row.bot_id>0 &&
    Number.isSafeInteger(row.chat_id) && row.chat_id>0 && row.sender_id===row.chat_id;
  if (!row.bridge_owner) {
    if (row.native_owner) return closed;
    // Sites refreshes the plugin at publication. Include the final operation's
    // schema in the paired build before activation. Execution checks the bridge.
    return {bootstrap:true, native:paired?'install':'closed'};
  }
  if (!paired || row.bridge_owner!==userId || row.receiver_url!==receiverUrl ||
      typeof secret!=='string' || !secret.trim() ||
      row.secret_hash!==createHash('sha256').update(secret.trim()).digest('hex')) return closed;
  return {bootstrap:false,native:nativeWindow(row.phase ?? 'not_started',row.result_code)};
}

// Use the same operation allowlist for discovery and calls. Previously cached
// tools/list results confer no privileges when a checkpoint changes.
export function setupDescriptor(tool, access) {
  // The legacy fixed send remains a separate maintenance experiment.
  if (tool.name==='telegram_send_test_reply') return null;
  if (tool.name==='telegram_serverless_maintenance') return access.native==='closed'?null:tool;
  if (tool.name!=='telegram_serverless_native_migration') return access.bootstrap?tool:null;
  if (access.native==='closed') return null;
  const inspect = access.native==='inspect';
  const description = inspect
    ? 'Inspect a pending or uncertain installation. Read-only. Preserve the journal and never retry a mutation on an unknown outcome.'
    : 'Use this connected private Sender for initial Telegram Serverless setup. After binding, base activation and inspect_runtime, obtain platform confirmation for install. It prepares the tables, publishes only the reviewed code to the empty project at revision 1 and enables the webhook with bounded recovery tasks. Resumes verified checkpoints only. Status reads counters. No user code, tokens, messages or destinations.';
  return {...tool, description,
    inputSchema:{...tool.inputSchema,properties:{operation:{type:'string',enum:inspect?['status']:['install','status']}}}};
}
