import { statusStorageAvailable, readIndication, retainIndicationHistory, transitionIndication, indicationInterval, indicationLifetime, indicationBudget } from './ux-status.js';
import { validateReceiptV2, validateContent, validateRoute, canonicalJson, compilePayload, returnedReplyTargetMatches } from './ux-contract.js';
import { chooseWireContent, projectReturnedRich } from './ux-rich.js';
import { createUxStorage } from './ux-schema.js';
import { admitProofRoute, readUxConfig, readTopicActivationAt } from './ux-topics.js';
/**
 * Management-only, owner-pinned outbound Telegram runtime.
 * Ported from telegram-{bridge,progress,notifications}.mjs. No Node/runtime npm.
 * ctx is NOT an authentication token: only the private adapter's authenticated
 * management transport may construct it. Public Mini App calls are rejected.
 */
import {handleApproval, validApprovalRequest, validActionHash} from './approvals.js';
const RECEIPT_ACTIONS=['authorize_artifact','approval','consume_approval','approval_status'];
const OPERATIONS = new Set([...RECEIPT_ACTIONS, 'reply', 'complete', 'begin', 'keep', 'end', 'notify', 'status', 'resolve_ux_payload']);
const RECEIPT_OPERATIONS = new Set([...RECEIPT_ACTIONS, 'reply', 'complete', 'begin', 'keep', 'end']);
const PROOF_KEYS = ['v', 'bot_id', 'chat_id', 'sender_id', 'message_id', 'update_id', 'message_date', 'received_at', 'text_sha256'];
const positive = n => Number.isSafeInteger(n) && n > 0;
const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const only = (value, allowed) => record(value) && Object.keys(value).every(k => allowed.includes(k));
const has = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const validText = value => typeof value === 'string' && value.length <= 4000;
const fullText = value => validText(value) && value.trim().length > 0;
const validKey = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value);
const fail = code => ({ ok: false, code, automatic_retry_allowed: false });
const normalizeState = state => state === 'sending' ? 'ambiguous' : state;
const outcome = (row, replayed = true) => ({
  ok: row.state === 'sent', status: normalizeState(row.state),
  telegram_message_id: row.telegram_message_id ?? null, code: row.result_code ?? null,
  ...(!replayed && positive(row.telegram_sent_at_s) ? {telegram_sent_at_s:row.telegram_sent_at_s} : {}),
  telegram_http_status: row.telegram_http_status ?? null,
  rejection_reason: row.rejection_reason ?? null, replayed, automatic_retry_allowed: false,
});
const mismatch = kind => ({ reply: 'reply_already_attempted_with_other_text', complete: 'completion_already_attempted_with_other_text', notify: 'notification_key_content_mismatch' })[kind];
const safeReasons = new Map([
  ['bad request: message to be replied not found', 'reply_message_not_found'],
  ['bad request: replied message not found', 'reply_message_not_found'],
  ['bad request: chat not found', 'chat_not_found'],
  ['forbidden: bot was blocked by the user', 'bot_blocked'],
  ['forbidden: user is deactivated', 'user_deactivated'],
]);
class RuntimeError extends Error { constructor(code) { super(code); this.code = code; } }
const reject = code => { throw new RuntimeError(code); };

function validInput(input) {
  if (!only(input, ['operation', 'args']) || Object.keys(input).length !== 2 || !OPERATIONS.has(input.operation) || !record(input.args)) return false;
  const { operation, args } = input;
  if (operation==='approval') return validApprovalRequest(args);
  if (operation==='consume_approval'||operation==='approval_status') return only(args,['action_hash']) && validActionHash(args.action_hash);
  if (operation==='authorize_artifact') return only(args,['artifact_hash']) && validActionHash(args.artifact_hash);
  if (operation === 'resolve_ux_payload') return only(args,['operation','content','notification_key','topic_key']) && ['reply','complete','notify'].includes(args.operation) && validateContent(args.content) && (args.operation==='notify' ? validKey(args.notification_key) && (!has(args,'topic_key') || validKey(args.topic_key)) : !has(args,'notification_key') && !has(args,'topic_key'));
  if (['reply','complete','notify'].includes(operation) && only(args,['payload','payload_sha256']) && Object.keys(args).length===2) return record(args.payload) && typeof args.payload_sha256==='string' && /^[a-f0-9]{64}$/.test(args.payload_sha256);
  if (operation === 'status') return only(args, ['notification_key']) && (!has(args, 'notification_key') || validKey(args.notification_key));
  if (operation === 'notify') return only(args, ['notification_key', 'text']) && Object.keys(args).length === 2 && validKey(args.notification_key) && fullText(args.text);
  if (operation === 'end') return only(args,['reason']) && Object.keys(args).length===1 && ['finished','waiting'].includes(args.reason);
  if (operation === 'begin' || operation === 'keep') return only(args, ['text','kind']) && (!has(args,'kind') || ['draft','typing'].includes(args.kind)) && (!has(args, 'text') || validText(args.text)) && !(args.kind==='typing' && has(args,'text'));
  return only(args, ['text']) && Object.keys(args).length === 1 && fullText(args.text);
}
function verifyContext(ctx, config, operation, now) {
  // Management run accepts simulated ctx. These checks narrow the contract but
  // do not claim that ctx authenticates itself, nor grant authority to initData.
  if (!only(ctx, ['contract', 'owner_id', 'bot_id', 'receipt_proof']) || ctx.contract !== 'dot-bridge-management-v1') reject('management_contract_required');
  if (ctx.owner_id !== config.owner_id || ctx.bot_id !== config.bot_id) reject('management_binding_mismatch');
  const needed = RECEIPT_OPERATIONS.has(operation);
  if (!has(ctx, 'receipt_proof')) { if (needed) reject('verified_receipt_proof_required'); return null; }
  if (operation === 'notify') reject('unexpected_receipt_proof');
  const proof = ctx.receipt_proof;
  if (proof?.v === 2 ? !validateReceiptV2(proof) : !only(proof, PROOF_KEYS) || Object.keys(proof).length !== PROOF_KEYS.length || proof.v !== 1 || PROOF_KEYS.slice(1, 8).some(k => !positive(proof[k])) || typeof proof.text_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(proof.text_sha256)) reject('invalid_bridge_receipt');
  const seconds = Math.floor(now / 1000);
  if (proof.received_at < seconds - 86400 || proof.received_at > seconds + 60 || proof.message_date > proof.received_at + 60) reject('stale_bridge_receipt');
  if (proof.bot_id !== config.bot_id || proof.chat_id !== config.chat_id || proof.sender_id !== config.sender_id || proof.chat_id !== proof.sender_id) reject('receipt_binding_mismatch');
  return proof;
}

// The native isolate provides WebCrypto but does not guarantee TextEncoder.
// Match UTF-8 USVString encoding: replace each unpaired surrogate with U+FFFD.
function utf8Bytes(text) {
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
  }
  return new Uint8Array(bytes);
}

/** db implements documented async SDK get/run with named parameter objects. */
export function createRuntime({ db, api, BotApiError, crypto = globalThis.crypto, now = Date.now, richSupported = false }) {
  const query = (method, sql, values = []) => {
    const params = {}; let i = 0;
    const statement = sql.replace(/\?/g, () => { const name = ':p' + i; params[name] = values[i++]; return name; });
    if (i !== values.length) throw new Error('internal_sql_parameter_mismatch');
    return db[method](statement, params);
  };
  const get = (sql, ...values) => query('get', sql, values);
  const run = (sql, ...values) => query('run', sql, values);
  const hash = async value => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8Bytes(value))), n => n.toString(16).padStart(2, '0')).join('');
  const readAttempt = key => get('SELECT * FROM dot_bridge_attempts WHERE attempt_key=?', key);
  // Optional additive sidecars never reinterpret a v1 row. An incomplete v2
  // reservation is still v2-owned and cannot fall through to a legacy send.
  const hasUxAttempts = async () => !!await get("SELECT name FROM sqlite_master WHERE type='table' AND name='dot_bridge_ux_attempts'");
  const uxOwns = async key => await hasUxAttempts() && !!await get('SELECT attempt_key FROM dot_bridge_ux_attempts WHERE attempt_key=?', key);
  const inspectOutcome = row => ({ ...outcome(row), text_hash: row.text_hash });
  const stillEnabled = async config => {
    const current = await get('SELECT * FROM dot_bridge_config WHERE singleton=1');
    if (!current || current.enabled !== 1) reject('bridge_not_active');
    if (['owner_id', 'bot_id', 'chat_id', 'sender_id'].some(key => current[key] !== config[key])) reject('management_binding_mismatch');
  };
  const apiFailure = error => {
    if (typeof BotApiError === 'function' && error instanceof BotApiError && [400, 401, 403, 404, 409, 429].includes(error.code)) {
      const code = error.code === 401 ? 'telegram_auth_failed' : error.code === 409 ? 'telegram_conflict' : error.code === 429 ? 'telegram_rate_limited' : 'telegram_rejected';
      const reason = typeof error.description === 'string' && error.description.length <= 160 ? safeReasons.get(error.description.toLowerCase()) : null;
      return { state: 'rejected', result_code: code, telegram_http_status: error.code, rejection_reason: reason ?? 'unclassified_telegram_rejection' };
    }
    return { state: 'ambiguous', result_code: typeof BotApiError === 'function' && error instanceof BotApiError ? 'telegram_response_uncertain' : 'telegram_network_uncertain', telegram_http_status: null, rejection_reason: null };
  };
  const verifyBot = async config => {
    let me; try { me = await api.getMe(); } catch (error) { reject(apiFailure(error).result_code); }
    if (!positive(me?.id) || me.is_bot !== true) reject('telegram_response_uncertain');
    if (me.id !== config.bot_id) reject('bot_identity_changed');
  };
  const withOperation = async (eventKey, action) => {
    const holder = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
    const locked = await run('INSERT OR IGNORE INTO dot_bridge_operations (event_key,holder,started_at) VALUES (?,?,?)', eventKey, holder, now());
    if (Number(locked.rowsAffected) !== 1) return fail('bridge_operation_in_progress');
    const current = async () => {
      const row = await get('SELECT holder FROM dot_bridge_operations WHERE event_key=?', eventKey);
      if (row?.holder !== holder) reject('operation_lock_lost');
    };
    try { return await action(current); }
    finally {
      // No expiry/reclamation: a killed isolate cannot prove an in-flight API
      // request stopped. A stranded lock must remain visible and fail closed.
      await run('DELETE FROM dot_bridge_operations WHERE event_key=? AND holder=?', eventKey, holder);
    }
  };

  const readUxMetadata = key => get('SELECT * FROM dot_bridge_ux_attempts WHERE attempt_key=?', key);
  const knownUxError = error => {
    if (error instanceof RuntimeError) throw error;
    const allowed = ['ux_not_active', 'unsupported_receipt_source', 'verified_route_required', 'topic_route_required', 'topic_unavailable', 'verified_historical_route_required', 'rich_fallback_too_long', 'invalid_rich_content', 'invalid_rich_capability', 'invalid_ux_payload'];
    reject(allowed.includes(error?.message) ? error.message : 'bridge_storage_unavailable');
  };
  async function uxConfig(config) {
    let ux;
    try {
      ux = await readUxConfig(db, config);
    } catch (error) {
      knownUxError(error);
    }
    if (!ux) reject('ux_not_active');
    return ux;
  }
  async function checkedTopic(route, config) {
    if (!validateRoute(route)) reject('verified_route_required');
    if (route.kind === 'topic') {
      const topic = await get('SELECT * FROM dot_bridge_topics WHERE thread_id=?', route.thread_id);
      if (!topic || ['owner_id', 'bot_id', 'chat_id'].some(k => topic[k] !== config[k]) || topic.state !== 'open') reject('topic_unavailable');
    }
    return route;
  }
  async function resolvePayload(operation, args, config, proof) {
    const ux = await uxConfig(config);
    let route,
      target = null;
    if (operation === 'notify') {
      if (has(args, 'topic_key')) {
        const topic = await get('SELECT * FROM dot_bridge_topics WHERE topic_key=?', args.topic_key);
        if (!topic || ['owner_id', 'bot_id', 'chat_id'].some(k => topic[k] !== config[k]) || topic.state !== 'open') reject('topic_unavailable');
        route = {
          kind: 'topic',
          thread_id: topic.thread_id
        };
      } else {
        if (ux.topic_activation_at !== null) reject('topic_route_required');
        route = {
          kind: 'legacy_general'
        };
      }
    } else if (operation === 'complete') {
      const original = await readAttempt('reply:' + config.bot_id + ':' + proof.update_id);
      if (original?.state !== 'sent' || !positive(original.telegram_message_id)) reject('confirmed_reply_required');
      target = original.telegram_message_id;
      const metadata = await readUxMetadata(original.attempt_key);
      if (metadata) {
        if (metadata.payload_version !== 2 || typeof metadata.payload_sha256 !== 'string') reject('confirmed_reply_required');
        try {
          route = JSON.parse(metadata.route_json);
        } catch {
          reject('confirmed_reply_required');
        }
      } else {
        try {
          route = await admitProofRoute(proof, config, db, hash);
        } catch (error) {
          knownUxError(error);
        }
        if (route.kind !== 'legacy_general') reject('confirmed_reply_required');
      }
      await checkedTopic(route, config);
    } else {
      try {
        route = await admitProofRoute(proof, config, db, hash);
      } catch (error) {
        knownUxError(error);
      }
      target = proof.message_id;
    }
    const payload = {
      v: 2,
      operation,
      request_key: operation === 'notify' ? args.notification_key : config.bot_id + ':' + proof.update_id,
      route,
      reply_message_id: target,
      content: args.content,
      question: null
    };
    try {
      chooseWireContent(payload.content, {
        richSupported
      });
      const compiled = await compilePayload(payload);
      return {
        ...compiled,
        payload
      };
    } catch (error) {
      knownUxError(error);
    }
  }
  async function uxReplay(kind, args, config, proof, primaryHash = null) {
    let compiled;
    try {
      compiled = await compilePayload(args.payload);
    } catch (error) {
      knownUxError(error);
    }
    const p = args.payload,
      key = kind === 'notify' ? 'notify:' + p.request_key : kind + ':' + config.bot_id + ':' + proof.update_id;
    if (p.operation !== kind || p.request_key !== (kind === 'notify' ? p.request_key : config.bot_id + ':' + proof.update_id) || compiled.payload_sha256 !== args.payload_sha256) reject('invalid_ux_payload');
    const prior = await readAttempt(key),
      metadata = await readUxMetadata(key);
    const metadataMatches=metadata && metadata.payload_version===2 && metadata.payload_sha256===compiled.payload_sha256 && metadata.route_json===canonicalJson(p.route) && metadata.content_kind===p.content.kind;
    if (prior) {
      if (!metadataMatches || prior.text_hash !== (primaryHash ?? compiled.payload_sha256)) return fail(mismatch(kind));
      return outcome(prior);
    }
    if (metadata && !metadataMatches) return fail(mismatch(kind)); // only complete same-format metadata may finish its FIRST primary reservation
    return null;
  }
  async function sendUxAttempt(kind, args, config, proof, current = async () => {}, primaryHash = null) {
    const replay = await uxReplay(kind, args, config, proof, primaryHash);
    if (replay) return replay;
    const p = args.payload;
    // Resolve from native durable authority again immediately before reservation.
    const topicKey = kind === 'notify' && p.route.kind === 'topic' ? await get('SELECT topic_key FROM dot_bridge_topics WHERE thread_id=?', p.route.thread_id) : null;
    const resolved = await resolvePayload(kind, {
      content: p.content,
      ...(kind === 'notify' ? {
        notification_key: p.request_key,
        ...(topicKey ? {
          topic_key: topicKey.topic_key
        } : {})
      } : {})
    }, config, proof);
    if (resolved.payload_sha256 !== args.payload_sha256 || canonicalJson(resolved.payload) !== canonicalJson(p)) reject('invalid_ux_payload');
    let wire;
    try {
      wire = chooseWireContent(p.content, {
        richSupported
      });
    } catch (error) {
      knownUxError(error);
    }
    await verifyBot(config);
    await stillEnabled(config);
    await uxConfig(config);
    await current();
    const key = kind === 'notify' ? 'notify:' + p.request_key : kind + ':' + p.request_key;
    let reservation;
    try {reservation=await createUxStorage({db,now}).reserveAttempt({
      attempt_key:key,kind,owner_id:config.owner_id,payload_sha256:args.payload_sha256,
      route:p.route,content_kind:p.content.kind,
      ...(primaryHash===null?{}:{primary_text_sha256:primaryHash}),
    });}catch(error){knownUxError(error);}
    if (!reservation.reserved) return fail(mismatch(kind));
    if(kind==='reply'||kind==='complete')await finishIndication(p.request_key,current);
    let result = {
      state: 'ambiguous',
      result_code: 'telegram_response_uncertain',
      telegram_message_id: kind === 'complete' ? p.reply_message_id : null,
      telegram_http_status: null,
      rejection_reason: null
    };
    try {
      await stillEnabled(config);
      await uxConfig(config);
      await current();
      await checkedTopic(p.route, config);
      const params = {
        chat_id: config.chat_id,
        ...(p.route.kind === 'topic' ? {
          message_thread_id: p.route.thread_id
        } : {}),
        ...(kind === 'complete' ? {
          message_id: p.reply_message_id
        } : {}),
        ...(wire.kind === 'rich' ? {
          rich_message: wire.rich_message
        } : {
          text: wire.text
        }),
        ...(kind === 'reply' ? {
          reply_parameters: {
            message_id: p.reply_message_id,
            allow_sending_without_reply: false
          }
        } : {}),
        ...(wire.kind === 'plain' ? { link_preview_options: { is_disabled: true } } : {})
      };
      const sent = kind === 'complete' ? await api.editMessageText(params) : wire.kind === 'rich' ? await api.sendRichMessage(params) : await api.sendMessage(params);
      let matches = false;
      try {
        matches = wire.kind === 'rich' ? canonicalJson(projectReturnedRich(sent?.rich_message)) === canonicalJson(wire.semantic) : sent?.text === wire.text;
      } catch {/* A malformed returned rich object is uncertain, not a new send authority. */}
      if (positive(sent?.message_id) && (kind !== 'reply' || returnedReplyTargetMatches(sent,p.reply_message_id,config.chat_id,p.route)) && (kind !== 'complete' || sent.message_id === p.reply_message_id) && sent.chat?.type === 'private' && sent.chat.id === config.chat_id && (p.route.kind === 'topic' ? sent.message_thread_id === p.route.thread_id : !has(sent, 'message_thread_id')) && matches) result = {
        ...result,
        state: 'sent',
        result_code: null,
        telegram_message_id: sent.message_id, telegram_sent_at_s: kind === 'reply' ? sent.date : undefined
      };
    } catch (error) {
      result = {
        ...result,
        ...apiFailure(error)
      };
    }
    try {
      await run('UPDATE dot_bridge_attempts SET state=?,telegram_message_id=?,result_code=?,telegram_http_status=?,rejection_reason=? WHERE attempt_key=?', result.state, result.telegram_message_id, result.result_code, result.telegram_http_status, result.rejection_reason, key);
    } catch {
      return {
        ...fail(kind === 'complete' ? 'edit_outcome_storage_uncertain' : 'send_outcome_storage_uncertain'),
        status: 'ambiguous'
      };
    }
    return outcome(result, false);
  }
  async function plainUxReplay(kind, args, config, proof) {
    const key = kind + ':' + config.bot_id + ':' + proof.update_id,
      prior = await readAttempt(key),
      metadata = await readUxMetadata(key);
    if (!prior) return metadata ? fail(mismatch(kind)) : null;
    const textHash = await hash(args.text);
    if (!metadata) return prior.text_hash === textHash ? outcome(prior) : fail(mismatch(kind));
    let route;
    try {
      route = JSON.parse(metadata.route_json);
      if (kind === 'reply' && proof.v === 2 && canonicalJson(route) !== canonicalJson(proof.route)) return fail(mismatch(kind));
    } catch {
      return fail(mismatch(kind));
    }
    const payload = {
      v: 2,
      operation: kind,
      request_key: config.bot_id + ':' + proof.update_id,
      route,
      reply_message_id: kind === 'complete' ? prior.telegram_message_id : proof.message_id,
      content: {
        kind: 'plain',
        text: args.text
      },
      question: null
    };
    let compiled;
    try {
      compiled = await compilePayload(payload);
    } catch {
      return fail(mismatch(kind));
    }
    return uxReplay(kind, {
      payload,
      payload_sha256: compiled.payload_sha256
    }, config, proof, textHash);
  }
  async function sendPlainV2(kind, args, config, proof, current) {
    const replay = await plainUxReplay(kind, args, config, proof);
    if (replay) return replay;
    if(proof.v===1 && !await readUxConfig(db,config))return fail('confirmed_reply_required');
    const resolved = await resolvePayload(kind, {
      content: {
        kind: 'plain',
        text: args.text
      }
    }, config, proof);
    return sendUxAttempt(kind, {
      payload: resolved.payload,
      payload_sha256: resolved.payload_sha256
    }, config, proof, current, await hash(args.text));
  }

  async function sendAttempt(kind, args, config, proof, eventKey, current = async () => {}) {
    const key = kind === 'notify' ? 'notify:' + args.notification_key : kind + ':' + eventKey;
    const textHash = await hash(args.text);
    const prior = await readAttempt(key);
    if (prior) return !await uxOwns(key) && prior.text_hash === textHash ? outcome(prior) : fail(mismatch(kind));
    if (await uxOwns(key)) return fail(mismatch(kind));
    if (kind === 'notify') {
      try { if (await readTopicActivationAt(db, config) !== null) reject('topic_route_required'); }
      catch (error) { knownUxError(error); }
    }
    let targetId = null;
    if (kind === 'complete') {
      if (await uxOwns('reply:' + eventKey)) return fail('confirmed_reply_required');
      const final = await readAttempt('reply:' + eventKey);
      if (final?.state !== 'sent' || !positive(final.telegram_message_id)) return fail('confirmed_reply_required');
      targetId = final.telegram_message_id;
    }
    await verifyBot(config); await stillEnabled(config); await current();
    // Reservation is the sole authority for ONE attempt. Commit-then-throw,
    // crash and uncertain completion all remain locked, without timeout reset.
    const uxFence = await hasUxAttempts();
    const reservationSql = uxFence
      ? "INSERT OR IGNORE INTO dot_bridge_attempts (attempt_key,kind,owner_id,text_hash,state,attempted_at,telegram_message_id) SELECT ?,?,?,?,'sending',?,? WHERE NOT EXISTS (SELECT 1 FROM dot_bridge_ux_attempts WHERE attempt_key=?)"
      : "INSERT OR IGNORE INTO dot_bridge_attempts (attempt_key,kind,owner_id,text_hash,state,attempted_at,telegram_message_id) VALUES (?,?,?,?,'sending',?,?)";
    const inserted = await run(reservationSql, key, kind, config.owner_id, textHash, now(), targetId, ...(uxFence ? [key] : []));
    if (Number(inserted.rowsAffected) !== 1) {
      if (await uxOwns(key)) return fail(mismatch(kind));
      const saved = await readAttempt(key);
      return saved?.text_hash === textHash ? outcome(saved) : fail(mismatch(kind));
    }
    // Initialization can finish between the optional-table probe and INSERT.
    // A sidecar admitted first still fences dispatch; leave this reservation
    // ambiguous rather than adopting, deleting or resetting either format.
    if (await uxOwns(key)) return fail(mismatch(kind));
    if(kind==='reply'||kind==='complete')await finishIndication(eventKey,current);
    let result = { state: 'ambiguous', result_code: 'telegram_response_uncertain', telegram_message_id: targetId, telegram_http_status: null, rejection_reason: null };
    try {
      await stillEnabled(config); await current();
      const params = { chat_id: config.chat_id, ...(proof?.admitted_route?.kind==='topic' && kind!=='complete' ? {message_thread_id:proof.admitted_route.thread_id} : {}), ...(kind === 'complete' ? { message_id: targetId } : {}), text: args.text, ...(kind === 'reply' ? { reply_parameters: { message_id: proof.message_id, allow_sending_without_reply: false } } : {}), link_preview_options: { is_disabled: true } };
      const sent = kind === 'complete' ? await api.editMessageText(params) : await api.sendMessage(params);
      if (positive(sent?.message_id) && (kind !== 'complete' || sent.message_id === targetId) && sent.chat?.type === 'private' && sent.chat.id === config.chat_id && sent.text === args.text && (proof?.admitted_route?.kind!=='topic' || sent.message_thread_id===proof.admitted_route.thread_id)) result = { ...result, state: 'sent', result_code: null, telegram_message_id: sent.message_id, telegram_sent_at_s: kind === 'reply' ? sent.date : undefined };
    } catch (error) { result = { ...result, ...apiFailure(error) }; }
    try {
      await run('UPDATE dot_bridge_attempts SET state=?,telegram_message_id=?,result_code=?,telegram_http_status=?,rejection_reason=? WHERE attempt_key=?', result.state, result.telegram_message_id, result.result_code, result.telegram_http_status, result.rejection_reason, key);
    } catch { return { ...fail(kind === 'complete' ? 'edit_outcome_storage_uncertain' : 'send_outcome_storage_uncertain'), status: 'ambiguous' }; }
    return outcome(result, false);
  }

  async function indicationStorage() {
    try { return await statusStorageAvailable(db); } catch(error) { reject(error.message==='status_storage_invalid'?'status_storage_invalid':'bridge_storage_unavailable'); }
  }
  async function transition(eventKey,event,kind='draft') {
    try { return await transitionIndication({request_key:eventKey,event,now:now(),kind},db); }
    catch(error) { reject(['response_not_started','response_activity_expired','response_already_finished','indicator_kind_mismatch','operation_lock_lost'].includes(error.message)?error.message:'bridge_storage_unavailable'); }
  }
  async function finishIndication(eventKey,current) {
    if(!await indicationStorage())return;
    await current();
    await retainIndicationHistory(eventKey,await get('SELECT * FROM dot_bridge_progress WHERE event_key=?',eventKey),db);
    await transition(eventKey,'finish');
  }
  async function endIndication(args,eventKey,current) {
    if(!await indicationStorage())return fail('status_storage_required');
    await current();
    await retainIndicationHistory(eventKey,await get('SELECT * FROM dot_bridge_progress WHERE event_key=?',eventKey),db);
    const lease=await transition(eventKey,args.reason==='finished'?'finish':'wait');
    return {ok:true,state:lease.state,generation:lease.generation,telegram_contacted:false};
  }
  async function progress(operation, args, config, proof, eventKey, current) {
    if (await readAttempt('reply:' + eventKey)) return fail('response_already_finished');
    const existing = await get('SELECT * FROM dot_bridge_progress WHERE event_key=?', eventKey);
    const bounded=await indicationStorage();
    if(args.kind==='typing'&&!bounded)return fail('status_storage_required');
    if(bounded)await retainIndicationHistory(eventKey,existing,db);
    const prior=bounded?await readIndication(eventKey,db):null;
    const kind=args.kind??prior?.kind??'draft';
    if(kind==='typing'&&has(args,'text'))return fail('invalid_runtime_arguments');
    if(prior && prior.state!=='active')return fail(prior.state==='expired'?'response_activity_expired':'response_already_finished');
    if (!existing && operation === 'keep') return fail('response_not_started');
    if (existing && now() >= existing.began_at+1800000) {if(bounded)await transition(eventKey,'refresh',kind);return fail('response_activity_expired');}
    if(prior && now()>=prior.expires_at)await transition(eventKey,'refresh',kind);
    if(prior && prior.kind!==kind)return fail('indicator_kind_mismatch');
    const budget=()=>indicationBudget(kind,existing.began_at,existing.last_draft_at,now(),prior?.expires_at);
    if (existing && operation === 'begin') return { ok: existing.reaction_state === 'sent' && existing.draft_state === 'sent', replayed: true, read_indication: normalizeState(existing.reaction_state), thinking: normalizeState(existing.draft_state), expires_after_seconds: indicationLifetime(kind)/1000, ...budget(), automatic_retry_allowed: false };
    if (existing && existing.draft_state !== 'sent') return { ...fail('draft_outcome_uncertain'), thinking: normalizeState(existing.draft_state) };
    const interval=indicationInterval(kind);
    if (existing && now() - existing.last_draft_at < interval) return { ok: true, replayed: true, ...budget(), automatic_retry_allowed: false };
    await verifyBot(config); await stillEnabled(config); await current();
    const starting = !existing;
    const text = has(args, 'text') ? args.text : (existing?.last_draft_text ?? '');
    const lease=bounded?await transition(eventKey,starting?'begin':'refresh',kind):null;
    const active=async()=>{
      await stillEnabled(config);await current();
      if(!lease)return;
      const row=await readIndication(eventKey,db);
      if(row?.state!=='active'||row.generation!==lease.generation||row.kind!==kind||now()>=row.expires_at||now()>=row.began_at+1800000)reject('response_activity_expired');
    };
    if (starting) await run("INSERT INTO dot_bridge_progress (event_key,owner_id,began_at,reaction_state,draft_state,last_draft_at) VALUES (?,?,?,'sending','not_started',0)", eventKey, config.owner_id, now());
    await current();
    const sentAt=now();
    await run("UPDATE dot_bridge_progress SET draft_state='sending',last_draft_at=? WHERE event_key=?", sentAt, eventKey);
    const markRead = async () => {
      if (!starting) return existing.reaction_state;
      let state = 'ambiguous';
      try { await active(); if (await api.setMessageReaction({ chat_id: config.chat_id, message_id: proof.message_id, reaction: [{ type: 'emoji', emoji: '👀' }], is_big: false }) === true) state = 'sent'; }
      catch (error) { state = apiFailure(error).state; }
      await run('UPDATE dot_bridge_progress SET reaction_state=? WHERE event_key=?', state, eventKey);
      return state;
    };
    const showIndicator = async () => {
      let state = 'ambiguous';
      try {
        await active();
        const params={chat_id:config.chat_id,...(proof.admitted_route?.kind==='topic'?{message_thread_id:proof.admitted_route.thread_id}:{})};
        const sent=kind==='typing'?await api.sendChatAction({...params,action:'typing'}):await api.sendMessageDraft({...params,draft_id:proof.message_id,text});
        if(sent===true)state='sent';
      } catch (error) { state = apiFailure(error).state; }
      if (state === 'sent') await run('UPDATE dot_bridge_progress SET draft_state=?,last_draft_text=? WHERE event_key=?', state, text, eventKey);
      else await run('UPDATE dot_bridge_progress SET draft_state=? WHERE event_key=?', state, eventKey);
      return state;
    };
    const results = await Promise.allSettled([markRead(), showIndicator()]);
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    const [read, draft] = results.map(result => result.value);
    return { ok: read === 'sent' && draft === 'sent', replayed: false, read_indication: normalizeState(read), thinking: normalizeState(draft), expires_after_seconds: indicationLifetime(kind)/1000, ...indicationBudget(kind,existing?.began_at??sentAt,sentAt,now(),lease?.expires_at), automatic_retry_allowed: false };
  }

  async function status(args, config, proof) {
    const count = await get("SELECT count(*) AS count FROM dot_bridge_attempts WHERE kind='notify'");
    const total = await get('SELECT count(*) AS count FROM dot_bridge_attempts');
    const locks = await get('SELECT count(*) AS count FROM dot_bridge_operations');
    const result = { ok: true, standalone_send_available: config.enabled === 1, owner_verified: true, bridge_active: config.enabled === 1, attempt_count: Number(count?.count ?? 0), total_attempt_count: Number(total?.count ?? 0), locked_event_count: Number(locks?.count ?? 0), telegram_contacted: false, automatic_retry_allowed: false };
    if (has(args, 'notification_key')) {
      const row = await readAttempt('notify:' + args.notification_key);
      Object.assign(result, { found: !!row, outcome: row ? inspectOutcome(row) : null });
    }
    if (proof) {
      const key = `${config.bot_id}:${proof.update_id}`;
      const reply = await readAttempt('reply:' + key), completion = await readAttempt('complete:' + key);
      const draft = await get('SELECT reaction_state,draft_state,began_at,last_draft_at,last_draft_text FROM dot_bridge_progress WHERE event_key=?', key);
      const lock = await get('SELECT started_at FROM dot_bridge_operations WHERE event_key=?', key);
      const indication=await indicationStorage()?await readIndication(key,db):null;
      result.event = { indication:indication&&['finished','waiting'].includes(indication.state)?{ok:true,state:indication.state,generation:indication.generation,telegram_contacted:false}:null, reply: reply ? inspectOutcome(reply) : null, completion: completion ? inspectOutcome(completion) : null, progress: draft ? { read_indication: normalizeState(draft.reaction_state), thinking: normalizeState(draft.draft_state), began_at: draft.began_at, last_draft_at: draft.last_draft_at, last_confirmed_text_hash: await hash(draft.last_draft_text) } : null, operation_locked: !!lock };
    }
    return result;
  }

  return async function dotBridge(input, ctx) {
    const started = now();
    try {
      if (!validInput(input)) return fail('invalid_runtime_arguments');
      const config = await get('SELECT * FROM dot_bridge_config WHERE singleton=1');
      if (!config || typeof config.owner_id !== 'string' || !config.owner_id || !positive(config.bot_id) || !positive(config.chat_id) || config.chat_id !== config.sender_id || ![0, 1].includes(config.enabled)) return fail('owner_not_configured');
      const contextOperation=input.operation==='resolve_ux_payload'?input.args.operation:input.operation;
      let proof = verifyContext(ctx, config, contextOperation, now());
      if(input.operation==='resolve_ux_payload') {if(config.enabled!==1)return fail('bridge_not_active');const resolved=await resolvePayload(input.args.operation,input.args,config,proof);return {ok:true,payload:resolved.payload,payload_sha256:resolved.payload_sha256};}
      if (input.operation === 'status') return await status(input.args, config, proof);
      const plainUx=proof && has(input.args,'text') && ['reply','complete'].includes(input.operation) && (proof.v===2 || input.operation==='complete' && await hasUxAttempts() && !!await readUxMetadata('reply:'+config.bot_id+':'+proof.update_id));
      if(plainUx) {const replay=await plainUxReplay(input.operation,input.args,config,proof);if(replay)return replay;}
      if (has(input.args,'payload')) {const replay=await uxReplay(input.operation,input.args,config,proof);if(replay)return replay;}
      if (config.enabled !== 1) return fail('bridge_not_active');
      const eventKey = proof ? `${config.bot_id}:${proof.update_id}` : null;
      if(RECEIPT_ACTIONS.includes(input.operation)) {
        let route;
        try {route=await admitProofRoute(proof,config,db,hash);} catch(error){knownUxError(error);}
        if(input.operation==='approval_status')return await handleApproval(input.operation,input.args,{db,now,config,proof,route});
        return await withOperation(eventKey,async current=>{
          await stillEnabled(config); await current();
          if(input.operation==='authorize_artifact')return {ok:true,route,artifact_hash:input.args.artifact_hash};
          await verifyBot(config);
          return handleApproval(input.operation,input.args,{db,api,crypto,now,hash,current,config,proof,route});
        });
      }
      let result;
      if(has(input.args,'payload')) result=input.operation==='notify'?await sendUxAttempt('notify',input.args,config,null):await withOperation(eventKey,current=>sendUxAttempt(input.operation,input.args,config,proof,current));
      else if(plainUx)result=await withOperation(eventKey,current=>sendPlainV2(input.operation,input.args,config,proof,current));
      else if (input.operation === 'notify') result = await sendAttempt('notify', input.args, config);
      else {
        // Durable replays remain inspectable even after an isolate crash left
        // the coordination lock behind. This path never invokes Telegram.
        if (input.operation === 'reply' || input.operation === 'complete') {
          const prior = await readAttempt(input.operation + ':' + eventKey);
          if (prior) return !await uxOwns(input.operation + ':' + eventKey) && prior.text_hash === await hash(input.args.text) ? outcome(prior) : fail(mismatch(input.operation));
          if (await uxOwns(input.operation + ':' + eventKey)) return fail(mismatch(input.operation));
        }
        const route = await admitProofRoute(proof, config, db, hash);
        proof = {...proof,admitted_route:route};
        result = await withOperation(eventKey, current => input.operation === 'reply' || input.operation === 'complete'
          ? sendAttempt(input.operation, input.args, config, proof, eventKey, current)
          : input.operation==='end'?endIndication(input.args,eventKey,current):progress(input.operation, input.args, config, proof, eventKey, current));
      }
      if(input.operation==='end')return result;
      return { ...result, timing: { scope: 'serverless_runtime_only', started_at_ms: started, finished_at_ms: now(), processing_ms: Math.max(0, now() - started) } };
    } catch (error) { return fail(error instanceof RuntimeError ? error.code : 'bridge_storage_unavailable'); }
  };
}
