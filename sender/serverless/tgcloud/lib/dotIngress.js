import { handleOwnerCommand, isOwnerCommand } from './owner-commands.js';
import {rejectionNotice} from './delivery-notice.js';
import {continueDelivery} from './delivery-continuation.js';
/**
 * Native owner-only Telegram intake. The inbox is authoritative; delivery follows
 * only after durable storage. There are no credentials, receipts, API replies,
 * caller-selected endpoints, arbitrary SQL, or background retries here.
 * Management ctx is an internal transport contract, not self-authentication.
 */
import { SCHEMA, INBOX_SCHEMA, INGRESS_CONTROL_SCHEMA } from './schema-init.js';
export { INBOX_SCHEMA, INGRESS_CONTROL_SCHEMA } from './schema-init.js';
import { readUxConfig, admitRoute, applyTopicService } from './ux-topics.js';
import { canonicalJson, relayIdentity, relayPayloadSha256, isPairingCommand } from './ux-contract.js';

// Reserve 256 bytes inside the Receiver 65,536-byte limit for its fixed relay envelope.


const CONFIG_SQL = 'SELECT * FROM dot_bridge_config WHERE singleton=1';
const CONTROL_SQL = 'SELECT * FROM dot_bridge_ingress_control WHERE singleton=1';
const REJECTION_REASONS = ['before_accept_after', 'future_message', 'unsupported_update', 'payload_too_large', 'payload_conflict'];
const ITEM_SQL = 'SELECT * FROM dot_bridge_inbox WHERE update_id=:id';
const BINDING_KEYS = ['owner_id', 'bot_id', 'chat_id', 'sender_id'];
const MEDIA = ['photo', 'document', 'voice', 'audio', 'video', 'video_note'];
const UNSUPPORTED = ['web_app_data', 'pinned_message', 'new_chat_members', 'left_chat_member', 'new_chat_title', 'new_chat_photo', 'delete_chat_photo', 'group_chat_created', 'supergroup_chat_created', 'channel_chat_created', 'message_auto_delete_timer_changed', 'migrate_to_chat_id', 'migrate_from_chat_id', 'proximity_alert_triggered', 'video_chat_scheduled', 'video_chat_started', 'video_chat_ended', 'video_chat_participants_invited', 'general_forum_topic_hidden', 'general_forum_topic_unhidden', 'write_access_allowed', 'users_shared', 'chat_shared', 'connected_website', 'animation', 'sticker', 'contact', 'location', 'venue', 'poll', 'dice', 'game', 'invoice', 'successful_payment', 'paid_media', 'live_photo'];
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const has = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const exact = (value, keys) => record(value) && Object.keys(value).length === keys.length && keys.every(key => has(value, key));
const positive = value => Number.isSafeInteger(value) && value > 0;
const updateId = value => Number.isSafeInteger(value) && value >= 0;
const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const fail = code => ({ ok: false, code, automatic_retry_allowed: false });
const normalizeSql = value => value.replace(/\bIF\s+NOT\s+EXISTS\s+/gi, '').replace(/\s+/g, ' ').trim().replace(/;$/, '').toLowerCase();
const validBinding = value => record(value) && typeof value.owner_id === 'string' && value.owner_id.length > 0 && positive(value.bot_id) && positive(value.chat_id) && value.sender_id === value.chat_id && [0, 1].includes(value.enabled);
const matchingControl = (control, config) => record(control) && positive(control.accept_after) && BINDING_KEYS.every(key => control[key] === config[key]);
const matchingBinding = (left, right) => validBinding(left) && BINDING_KEYS.every(key => left[key] === right[key]);
const managementContext = (ctx, config) => exact(ctx, ['contract', 'owner_id', 'bot_id']) && ctx.contract === 'dot-bridge-management-v1' && ctx.owner_id === config.owner_id && ctx.bot_id === config.bot_id;

async function matchingSchema(db, name, sql, required = true) {
  const table = await db.get('SELECT type,sql FROM sqlite_master WHERE name=:name', { ':name': name });
  if (!table) return !required;
  if (table.type !== 'table' || typeof table.sql !== 'string' || normalizeSql(table.sql) !== normalizeSql(sql)) return false;
  // A matching CREATE TABLE alone does not exclude write-side effects.
  const trigger = await db.get("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name=:name LIMIT 1", { ':name': name });
  return !trigger;
}
async function schemasMatch(db, requireIngress = true) {
  return await matchingSchema(db, SCHEMA[0].name, SCHEMA[0].sql)
    && await matchingSchema(db, 'dot_bridge_ingress_control', INGRESS_CONTROL_SCHEMA, requireIngress)
    && await matchingSchema(db, 'dot_bridge_inbox', INBOX_SCHEMA, requireIngress);
}
async function matchingBot(api, id) {
  const me = await api.getMe();
  return me?.is_bot === true && me.id === id && positive(me.id);
}

// Match Web UTF-8 encoding without depending on a native TextEncoder global.
function utf8(text) {
  const bytes = [];
  for (let i = 0; i < text.length; i++) {
    let point = text.charCodeAt(i);
    if (point >= 0xd800 && point <= 0xdbff) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) { point = 0x10000 + ((point - 0xd800) << 10) + low - 0xdc00; i++; }
      else point = 0xfffd;
    } else if (point >= 0xdc00 && point <= 0xdfff) point = 0xfffd;
    if (point <= 0x7f) bytes.push(point);
    else if (point <= 0x7ff) bytes.push(0xc0 | (point >> 6), 0x80 | (point & 0x3f));
    else if (point <= 0xffff) bytes.push(0xe0 | (point >> 12), 0x80 | ((point >> 6) & 0x3f), 0x80 | (point & 0x3f));
    else bytes.push(0xf0 | (point >> 18), 0x80 | ((point >> 12) & 0x3f), 0x80 | ((point >> 6) & 0x3f), 0x80 | (point & 0x3f));
    if (bytes.length > 65280) return null;
  }
  return new Uint8Array(bytes);
}
const file = value => record(value) && typeof value.file_id === 'string' && /^[A-Za-z0-9_-]{1,1024}$/.test(value.file_id);
// Unsupported user media can receive a hint. Keep service events and malformed
// mixtures silent. Telegram can include a document alongside an animation.
const VISUAL = ['sticker', 'animation'];
function unsupportedVisual(message) {
  const kinds = UNSUPPORTED.filter(kind => has(message, kind));
  if (kinds.length !== 1 || !VISUAL.includes(kinds[0]) || !file(message[kinds[0]])) return false;
  if (has(message, 'text') || (has(message, 'caption') &&
      (typeof message.caption !== 'string' || message.caption.length > 1024))) return false;
  return MEDIA.every(kind => !has(message, kind) ||
    (kind === 'document' && kinds[0] === 'animation' && file(message.document)));
}
function supportedMessage(message) {
  if (UNSUPPORTED.some(key => has(message, key))) return false;
  const media = MEDIA.filter(key => message[key] !== undefined);
  if (!media.length) return typeof message.text === 'string' && message.text.length > 0 && message.text.length <= 16384;
  if (media.length !== 1 || message.text !== undefined || (message.caption !== undefined && (typeof message.caption !== 'string' || message.caption.length > 1024))) return false;
  const kind = media[0], attachment = message[kind];
  return kind === 'photo' ? Array.isArray(attachment) && attachment.length > 0 && attachment.length <= 20 && attachment.some(file) : file(attachment);
}
function validateUpdate(message, ctx, config, service = false) {
  // A message handler must not accept Mini App input or mixed update kinds.
  if (!record(ctx) || has(ctx, 'initData') || !exact(ctx.update, ['update_id', 'message'])) return false;
  const value = ctx.update;
  if (!updateId(value.update_id) || !record(message) || !record(value.message) || JSON.stringify(message) !== JSON.stringify(value.message)) return false;
  if (!positive(message.message_id) || !positive(message.date) || message.chat?.type !== 'private' || message.chat.id !== config.chat_id || message.from?.id !== config.sender_id || message.from.is_bot !== false) return false;
  if (message.sender_chat || message.is_automatic_forward || ['business_connection_id', 'sender_business_bot', 'edit_date', 'guest_query_id', 'receiver_user', 'ephemeral_message_id', 'direct_messages_topic'].some(key => has(message, key))) return false;
  return service || supportedMessage(message);
}
function samePayload(row, value, payload, digest) {
  return row && row.update_id === value.update_id && row.message_id === value.message.message_id && row.message_date === value.message.date && row.payload_json === payload && row.payload_sha256 === digest && ['pending', 'accepted', 'rejected'].includes(row.state);
}

// Only the successful first writer marks admission. Replays and recovery never
// replace a later read indication. A failed emoji is cosmetic and non-retriable.
async function markQueued(api, config, message, row) {
  if (row.state !== 'pending' || row.relay_attempt_count !== 0) return;
  try {
    await api.setMessageReaction({ chat_id: config.chat_id, message_id: message.message_id,
      reaction: [{ type: 'emoji', emoji: '⚡' }], is_big: false });
  } catch { /* Queue delivery proceeds even when this chat disallows the reaction. */ }
}

/** The factory is safe to construct at module evaluation; crypto is read per call. */
export function createIngressHandler({ db, api, relay, drainPending, armRecovery, crypto: cryptoOverride, now = Date.now }) {
  return async function messageHandler(message, ctx) {
    let config, ux;
    try {
      config = await db.get(CONFIG_SQL, {});
      if (!validBinding(config)) return fail('owner_not_configured');
      if (config.enabled !== 1) return fail('bridge_not_active');
      const uxConfig = await readUxConfig(db, config, { includeDisabled: true });
      ux = uxConfig?.enabled === 1 ? uxConfig : null;
      if (!validateUpdate(message, ctx, config, true)) return fail('unsupported_owner_update');
      if (isPairingCommand(message.text)) return { ok: true, ignored: true, queued: false, automatic_retry_allowed: false };
      const payload = JSON.stringify(ctx.update);
      // First bound string storage, then independently enforce the UTF-8 limit.
      const bytes = payload.length<=65280 ? utf8(payload) : null;
      if (!await schemasMatch(db)) return fail('existing_schema_mismatch');
      const control = await db.get(CONTROL_SQL, {});
      if (!matchingControl(control, config)) return fail('ingress_control_unavailable');
      if (message.date < control.accept_after) return { ok: true, ignored: true, code: 'before_accept_after', queued: false, automatic_retry_allowed: false };
      if (message.date > Math.floor(now() / 1000) + 60) return fail('future_message');
      if (!await matchingBot(api, config.bot_id)) return fail('bot_identity_changed');
      const crypto = cryptoOverride ?? globalThis.crypto;
      const ordinary=typeof message.text==='string'&&!MEDIA.some(k=>has(message,k))&&!UNSUPPORTED.some(k=>has(message,k));
      const rejectSize=async()=>{if(ordinary)await rejectionNotice(ctx.update,'payload_too_large',{db,api,config,crypto,now});return fail('owner_update_too_large');};
      if(!bytes||ordinary&&message.text.length>16384)return rejectSize();
      const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), n => n.toString(16).padStart(2, '0')).join('');
      const current = await db.get(CONFIG_SQL, {});
      if (!matchingBinding(current, config) || current.enabled !== 1) return fail('management_binding_mismatch');
      const value = ctx.update;
      const legacyStored = await db.get(ITEM_SQL, { ':id': value.update_id });
      if (legacyStored && !samePayload(legacyStored, value, payload, digest)) return fail('inbox_payload_mismatch');
      if (!ux && !legacyStored) {
        // Disabling admission never converts a previously v2-owned update into
        // a new legacy queue entry, even before a topic cutoff was activated.
        const table = await db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='dot_bridge_ux_inbox'", {});
        if (table && await db.get('SELECT update_id FROM dot_bridge_ux_inbox WHERE update_id=:id', { ':id': value.update_id })) return fail('ux_not_active');
        if (uxConfig?.topic_activation_at) return fail('topic_route_required');
      }
      if (ux && !legacyStored) {
        if ((await applyTopicService(message, ux, db)).handled) return { ok: true, handled: true, queued: false, automatic_retry_allowed: false };
      }
      if (!supportedMessage(message)) {
        if (unsupportedVisual(message) && !legacyStored &&
            (!ux || !await db.get('SELECT update_id FROM dot_bridge_ux_inbox WHERE update_id=:id', { ':id': value.update_id }))) {
          await rejectionNotice(value, 'unsupported_update', { db, api, config, crypto, now });
        }
        return fail('unsupported_owner_update');
      }
      if (ux && !legacyStored) {
        let topic = await db.get('SELECT * FROM dot_bridge_topics WHERE thread_id=:id', { ':id': message.message_thread_id ?? 0 });
        // Only this fully authenticated Telegram ingress seam can discover an
        // existing private topic. Never derive IDs/names from text, replies or
        // caller-selected routes. Ordinary owner metadata proves this route.
        // INSERT-only plus authoritative reread cannot reopen a concurrent or
        // known closed/deleted/foreign topic. Names remain untrusted display.
        if (!topic && positive(message.message_thread_id)) {
          await db.run("INSERT OR IGNORE INTO dot_bridge_topics(thread_id,topic_key,owner_id,bot_id,chat_id,name,state,created_at,updated_at,lifecycle_message_id,name_updated_at,name_message_id) SELECT :id,:key,:owner,:bot,:chat,'Тема','open',:at,:at,:message,1,1 WHERE EXISTS (SELECT 1 FROM dot_bridge_config WHERE singleton=1 AND owner_id=:owner AND bot_id=:bot AND chat_id=:chat AND sender_id=:sender AND enabled=1) AND EXISTS (SELECT 1 FROM dot_bridge_ux_config WHERE singleton=1 AND owner_id=:owner AND bot_id=:bot AND chat_id=:chat AND sender_id=:sender AND enabled=1)", { ':id': message.message_thread_id, ':key': 'telegram_topic_' + message.message_thread_id, ':owner': config.owner_id, ':bot': config.bot_id, ':chat': config.chat_id, ':sender': config.sender_id, ':at': message.date * 1000, ':message': message.message_id });
          topic = await db.get('SELECT * FROM dot_bridge_topics WHERE thread_id=:id', { ':id': message.message_thread_id });
        }
        const route = admitRoute(message, ux, topic);
        const previous = await db.get('SELECT * FROM dot_bridge_ux_inbox WHERE update_id=:id', { ':id': value.update_id });
        if (isOwnerCommand(message) && !previous)
          return await handleOwnerCommand(message, route, { db, api, config, control, drainPending, now, crypto });
        // Only new ordinary admissions snapshot the registry name. Never mutate
        // the raw update or refresh/upgrade display on an existing identity.
        const stored = previous ? JSON.parse(previous.payload_json) : null;
        const display = previous ? (Object.prototype.hasOwnProperty.call(stored,'display') ? {display:stored.display} : {})
          : route.kind==='topic' ? {display:{topic_name:topic.name, ...(topic.topic_brief ? {topic_brief:topic.topic_brief} : {})}} : {};
        const envelope = { v: 2, update: value, issued_at: Math.floor(now()/1000), route, choice: null, ...display };
        const identity = canonicalJson(relayIdentity(envelope)), hash = await relayPayloadSha256(envelope);
        if (!utf8(identity)||!utf8(JSON.stringify(envelope))) return rejectSize();
        const inserted = await db.run("INSERT OR IGNORE INTO dot_bridge_ux_inbox(update_id,payload_json,payload_sha256,state,created_at) SELECT :id,:payload,:hash,'pending',:at WHERE EXISTS (SELECT 1 FROM dot_bridge_ux_config WHERE singleton=1 AND owner_id=:owner AND bot_id=:bot AND chat_id=:chat AND enabled=1)", { ':id': value.update_id, ':payload': identity, ':hash': hash, ':at': now(), ':owner': config.owner_id, ':bot': config.bot_id, ':chat': config.chat_id });
        let row = await db.get('SELECT * FROM dot_bridge_ux_inbox WHERE update_id=:id', { ':id': value.update_id });
        if (!row || row.payload_json !== identity || row.payload_sha256 !== hash) return fail('inbox_payload_mismatch');
        if (Number(inserted.rowsAffected) === 1) {
          if (row.state === 'pending') await armRecovery?.(config);
          await markQueued(api, config, message, row);
        }
        let delivery = null;
        if (row.state === 'pending' && typeof relay === 'function') { try { delivery = await continueDelivery(relay, {contract:'dot-bridge-management-v1',owner_id:config.owner_id,bot_id:config.bot_id},now); } catch { delivery=fail('relay_delivery_unconfirmed'); } }
        row = await db.get('SELECT * FROM dot_bridge_ux_inbox WHERE update_id=:id', { ':id': value.update_id });
        if (!row || row.payload_json !== identity || row.payload_sha256 !== hash) return fail('inbox_storage_uncertain');
        return {ok:true,queued:row.state==='pending',rejected:row.state==='rejected',replayed:Number(inserted.rowsAffected)!==1,delivery,automatic_retry_allowed:false};
      }
      let stored = await db.get(ITEM_SQL, { ':id': value.update_id });
      let replayed = !!stored;
      if (stored && !samePayload(stored, value, payload, digest)) return fail('inbox_payload_mismatch');
      if (!stored && isOwnerCommand(message)) {
        if (message.message_thread_id !== undefined || message.is_topic_message === true) return fail('topic_route_required');
        return await handleOwnerCommand(message, { kind: 'legacy_general' }, { db, api, config, control, drainPending, now, crypto });
      }
      if (!stored) {
        const result = await db.run("INSERT OR IGNORE INTO dot_bridge_inbox (update_id,message_id,message_date,payload_json,payload_sha256,state,created_at,accepted_at) SELECT :id,:message,:date,:payload,:hash,'pending',:created,NULL WHERE EXISTS (SELECT 1 FROM dot_bridge_config WHERE singleton=1 AND owner_id=:owner AND bot_id=:bot AND chat_id=:chat AND sender_id=:sender AND enabled=1) AND EXISTS (SELECT 1 FROM dot_bridge_ingress_control WHERE singleton=1 AND owner_id=:owner AND bot_id=:bot AND chat_id=:chat AND sender_id=:sender AND accept_after=:cutoff)", { ':id': value.update_id, ':message': message.message_id, ':date': message.date, ':payload': payload, ':hash': digest, ':created': now(), ':owner': config.owner_id, ':bot': config.bot_id, ':chat': config.chat_id, ':sender': config.sender_id, ':cutoff': control.accept_after });
        replayed = Number(result.rowsAffected) !== 1;
        stored = await db.get(ITEM_SQL, { ':id': value.update_id });
        if (!stored) return fail('inbox_storage_uncertain');
        if (!samePayload(stored, value, payload, digest)) return fail('inbox_payload_mismatch');
        if (!replayed) await markQueued(api, config, message, stored);
      }
      // The only sender is the fixed native relay. A missing or unconfirmed
      // delivery remains pending; the platform's handler retry is not assumed.
      let delivery = null;
      if (stored.state === 'pending') {
        delivery = fail('relay_delivery_unavailable');
        if (typeof relay === 'function') {
          try { delivery = await continueDelivery(relay, { contract: 'dot-bridge-management-v1', owner_id: config.owner_id, bot_id: config.bot_id },now); }
          catch { delivery = fail('relay_delivery_unconfirmed'); }
        }
        stored = await db.get(ITEM_SQL, { ':id': value.update_id });
        if (!samePayload(stored, value, payload, digest)) return fail('inbox_storage_uncertain');
      }
      return { ok: true, queued: stored.state === 'pending', rejected: stored.state === 'rejected', replayed, delivery, automatic_retry_allowed: false };
    } catch { return fail('inbox_storage_unavailable'); }
  };
}

function validManagementInput(input) {
  if (!exact(input, ['operation', 'args'])) return false;
  if (input.operation === 'initialize') return exact(input.args, ['accept_after']) && positive(input.args.accept_after);
  if (['peek', 'status'].includes(input.operation)) return exact(input.args, []);
  if (!['acknowledge', 'reject'].includes(input.operation) || !exact(input.args, ['items']) || !Array.isArray(input.args.items) || input.args.items.length < 1 || input.args.items.length > 10) return false;
  const rejectOperation = input.operation === 'reject', ids = new Set();
  return input.args.items.every(item => {
    if (!exact(item, rejectOperation ? ['update_id', 'payload_sha256', 'reason'] : ['update_id', 'payload_sha256']) || !updateId(item.update_id) || !validHash(item.payload_sha256) || ids.has(item.update_id) || (rejectOperation && !REJECTION_REASONS.includes(item.reason))) return false;
    ids.add(item.update_id); return true;
  });
}

/** Fixed bounded operations, callable only by the authenticated private adapter. */
export function createIngressManagement({ db, api, now = Date.now }) {
  return async function dotIngress(input, ctx) {
    if (!validManagementInput(input) || (input.operation === 'initialize' && input.args.accept_after > Math.floor(now() / 1000))) return fail('invalid_ingress_arguments');
    if (!exact(ctx, ['contract', 'owner_id', 'bot_id']) || ctx.contract !== 'dot-bridge-management-v1') return fail('management_contract_required');
    try {
      const config = await db.get(CONFIG_SQL, {});
      if (!validBinding(config)) return fail('owner_not_configured');
      if (!managementContext(ctx, config)) return fail('management_binding_mismatch');
      const initialize = input.operation === 'initialize';
      if (!await schemasMatch(db, !initialize)) return fail('existing_schema_mismatch');
      if (initialize) {
        const before = await db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='dot_bridge_ingress_control'", {});
        const previous = before ? await db.get(CONTROL_SQL, {}) : null;
        if (previous && (!matchingControl(previous, config) || previous.accept_after !== input.args.accept_after)) return fail('existing_ingress_control_mismatch');
        if (!await matchingBot(api, config.bot_id)) return fail('bot_identity_changed');
        const current = await db.get(CONFIG_SQL, {});
        if (!matchingBinding(current, config)) return fail('management_binding_mismatch');
        // These two fixed additive tables cannot initialize, rebind or enable
        // the existing four-table outbound runtime. The authenticated adapter
        // supplies the cutoff only from independently verified Receiver state.
        await db.run(INGRESS_CONTROL_SCHEMA, {});
        await db.run(INBOX_SCHEMA, {});
        await db.run('INSERT OR IGNORE INTO dot_bridge_ingress_control (singleton,owner_id,bot_id,chat_id,sender_id,accept_after) VALUES (1,:owner,:bot,:chat,:sender,:cutoff)', { ':owner': config.owner_id, ':bot': config.bot_id, ':chat': config.chat_id, ':sender': config.sender_id, ':cutoff': input.args.accept_after });
        const stored = await db.get(CONTROL_SQL, {});
        if (!matchingControl(stored, config) || stored.accept_after !== input.args.accept_after) return fail('existing_ingress_control_mismatch');
        if (!await schemasMatch(db)) return fail('existing_schema_mismatch');
        return { ok: true, initialized: true, already_initialized: !!previous, table_count: 2, automatic_retry_allowed: false };
      }
      if (!matchingControl(await db.get(CONTROL_SQL, {}), config)) return fail('ingress_control_unavailable');
      if (input.operation === 'peek') {
        const items = await db.all("SELECT update_id,message_id,message_date,payload_json,payload_sha256,created_at FROM dot_bridge_inbox WHERE state='pending' ORDER BY created_at ASC,update_id ASC LIMIT 10", {});
        return { ok: true, items, limit: 10, automatic_retry_allowed: false };
      }
      if (input.operation === 'status') {
        const counts = await db.get("SELECT count(*) AS total_count,coalesce(sum(CASE WHEN state='pending' THEN 1 ELSE 0 END),0) AS pending_count,coalesce(sum(CASE WHEN state='accepted' THEN 1 ELSE 0 END),0) AS accepted_count,coalesce(sum(CASE WHEN state='rejected' THEN 1 ELSE 0 END),0) AS rejected_count FROM dot_bridge_inbox", {});
        return { ok: true, total_count: Number(counts.total_count), pending_count: Number(counts.pending_count), accepted_count: Number(counts.accepted_count), rejected_count: Number(counts.rejected_count), automatic_retry_allowed: false };
      }
      // Terminal transitions are hash-bound and idempotent. A full precheck
      // prevents a known-invalid batch from partially mutating good records.
      const rejecting = input.operation === 'reject';
      for (const item of input.args.items) {
        const stored = await db.get(ITEM_SQL, { ':id': item.update_id });
        const allowed = rejecting ? ['pending', 'rejected'] : ['pending', 'accepted'];
        if (!stored || stored.payload_sha256 !== item.payload_sha256 || !allowed.includes(stored.state) || (stored.state === 'rejected' && stored.rejection_reason !== item.reason)) return fail(rejecting ? 'inbox_rejection_mismatch' : 'inbox_acknowledgment_mismatch');
      }
      for (const item of input.args.items) {
        const params = { ':at': now(), ':id': item.update_id, ':hash': item.payload_sha256, ':owner': config.owner_id, ':bot': config.bot_id, ':chat': config.chat_id, ':sender': config.sender_id };
        if (rejecting) {
          await db.run("UPDATE dot_bridge_inbox SET state='rejected',rejected_at=:at,rejection_reason=:reason WHERE update_id=:id AND payload_sha256=:hash AND state='pending' AND EXISTS (SELECT 1 FROM dot_bridge_config WHERE singleton=1 AND owner_id=:owner AND bot_id=:bot AND chat_id=:chat AND sender_id=:sender)", { ...params, ':reason': item.reason });
        } else {
          await db.run("UPDATE dot_bridge_inbox SET state='accepted',accepted_at=:at WHERE update_id=:id AND payload_sha256=:hash AND state='pending' AND EXISTS (SELECT 1 FROM dot_bridge_config WHERE singleton=1 AND owner_id=:owner AND bot_id=:bot AND chat_id=:chat AND sender_id=:sender)", params);
        }
        const stored = await db.get(ITEM_SQL, { ':id': item.update_id });
        if (!stored || stored.payload_sha256 !== item.payload_sha256 || stored.state !== (rejecting ? 'rejected' : 'accepted') || (rejecting && stored.rejection_reason !== item.reason)) return fail(rejecting ? 'inbox_rejection_uncertain' : 'inbox_acknowledgment_uncertain');
      }
      return { ok: true, ...(rejecting ? { rejected_count: input.args.items.length } : { accepted_count: input.args.items.length }), automatic_retry_allowed: false };
    } catch { return fail('inbox_storage_unavailable'); }
  };
}
