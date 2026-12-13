/** Frozen v2 bridge shapes and digest domains. No authority, storage or host APIs.
 * Validators do not authenticate receipts, routes, Telegram updates or choices.
 * Invocation WebCrypto is resolved at call time; v1 hashes remain untouched.
 */
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const exact = (value, keys) => record(value) && Object.getOwnPropertySymbols(value).length === 0 && Object.getOwnPropertyNames(value).length === keys.length && keys.every(key => own(value, key));
const positive = value => Number.isSafeInteger(value) && value > 0;
const key = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value);
const eventKey = value => typeof value === 'string' && /^[1-9][0-9]*:[1-9][0-9]*$/.test(value) && value.split(':').every(part => positive(Number(part)));
const nonempty = value => Array.isArray(value) && value.length > 0 && Object.keys(value).length === value.length && Object.keys(value).every((key, i) => key === String(i));
const fail = code => { throw Error(code); };
const safe = check => value => { try { return check(value) === true; } catch { return false; } };

// Reject, rather than silently replacing, unpaired UTF-16 surrogates. The same
// traversal supplies Unicode-scalar lengths and a codec independent of Node.
function scalars(text) {
  if (typeof text !== 'string') return -1;
  let count = 0;
  for (let i = 0; i < text.length; i++, count++) {
    const high = text.charCodeAt(i);
    if (high >= 0xd800 && high <= 0xdbff) {
      const low = text.charCodeAt(++i);
      if (!(low >= 0xdc00 && low <= 0xdfff)) return -1;
    } else if (high >= 0xdc00 && high <= 0xdfff) return -1;
  }
  return count;
}
const boundedText = (value, max) => { const n = scalars(value); return n >= 1 && n <= max; };

export const validateRoute = safe(value =>
  (exact(value, ['kind']) && value.kind === 'legacy_general') ||
  (exact(value, ['kind', 'thread_id']) && value.kind === 'topic' && positive(value.thread_id)));

function ipv6(value) {
  let address = value.slice(1, -1);
  if (address.includes('.')) {
    const split = address.lastIndexOf(':');
    const octets = address.slice(split + 1).split('.');
    if (octets.length !== 4 || !octets.every(octet => /^(0|[1-9][0-9]{0,2})$/.test(octet) && Number(octet) <= 255)) return false;
    address = address.slice(0, split + 1) + '0:0';
  }
  const halves = address.split('::');
  if (halves.length > 2) return false;
  const groups = halves.flatMap(half => half === '' ? [] : half.split(':'));
  return groups.every(group => /^[0-9a-f]{1,4}$/i.test(group)) && (halves.length === 2 ? groups.length < 8 : groups.length === 8);
}
function httpsUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || scalars(value) < 0 || /[\s\u0000-\u001f\u007f-\u009f\\]/u.test(value)) return false;
  // Parse authority without URL/TextEncoder globals (not guaranteed in native).
  const match = /^https:\/\/([^/?#]+)(?:[/?#].*)?$/i.exec(value);
  if (!match || match[1].includes('@')) return false;
  const authority = /^(\[[0-9a-f:.]+\]|[^:[\]]+)(?::([0-9]{1,5}))?$/i.exec(match[1]);
  if (!authority || (authority[2] !== undefined && Number(authority[2]) > 65535)) return false;
  const host = authority[1];
  return host.startsWith('[') ? ipv6(host) : !/[/?#:@\[\]\\%<>^|]/u.test(host) && host.split('.').every(label => label.length > 0 && !label.startsWith('-') && !label.endsWith('-'));
}

export const validateContent = safe(value => {
  if (exact(value, ['kind', 'text']) && value.kind === 'plain') return typeof value.text === 'string' && value.text.length <= 4000 && value.text.trim().length > 0 && scalars(value.text) >= 0;
  if (!exact(value, ['kind', 'blocks']) || value.kind !== 'rich') return false;
  let nodes = 0, textCount = 0;
  const node = depth => ++nodes <= 100 && depth <= 6;
  const text = value => { const n = scalars(value); if (n < 0) return false; textCount += n; return textCount <= 16000; };
  const inlines = (values, depth, inLink = false, codeOnly = false) => nonempty(values) && values.every(value => {
    if (!node(depth) || !record(value)) return false;
    if (value.type === 'text') return exact(value, ['type', 'text']) && text(value.text);
    if (codeOnly) return false;
    if (['strong', 'emphasis', 'code'].includes(value.type)) return exact(value, ['type', 'children']) && inlines(value.children, depth + 1, inLink, value.type === 'code');
    if (value.type === 'link') return !inLink && exact(value, ['type', 'url', 'children']) && httpsUrl(value.url) && inlines(value.children, depth + 1, true);
    return false;
  });
  const blocks = (values, depth) => nonempty(values) && values.every(value => {
    if (!node(depth) || !record(value)) return false;
    switch (value.type) {
      case 'paragraph': return exact(value, ['type', 'text']) && inlines(value.text, depth + 1);
      case 'heading': return exact(value, ['type', 'text', 'size']) && Number.isInteger(value.size) && value.size >= 1 && value.size <= 6 && inlines(value.text, depth + 1);
      case 'list': return exact(value, ['type', 'ordered', 'items']) && typeof value.ordered === 'boolean' && nonempty(value.items) && value.items.every(item => node(depth) && exact(item, ['blocks']) && blocks(item.blocks, depth + 1));
      case 'pre': return (exact(value, ['type', 'text']) || exact(value, ['type', 'text', 'language'])) && text(value.text) && (!own(value, 'language') || (typeof value.language === 'string' && /^[A-Za-z0-9_+-]{1,32}$/.test(value.language)));
      case 'quote': return exact(value, ['type', 'blocks']) && blocks(value.blocks, depth + 1);
      case 'divider': return exact(value, ['type']);
      case 'table': {
        if (!exact(value, ['type', 'cells']) || !nonempty(value.cells) || value.cells.length > 30 || !nonempty(value.cells[0]) || value.cells[0].length > 8) return false;
        const width = value.cells[0].length;
        return value.cells.every(row => node(depth) && nonempty(row) && row.length === width && row.every(cell => inlines(cell, depth + 1)));
      }
      case 'details': return exact(value, ['type', 'summary', 'blocks', 'is_open']) && typeof value.is_open === 'boolean' && inlines(value.summary, depth + 1) && blocks(value.blocks, depth + 1);
      default: return false;
    }
  });
  return blocks(value.blocks, 1);
});

const validSource = value => exact(value, ['kind']) && value.kind === 'message';
const receiptKeys = ['v', 'bot_id', 'chat_id', 'sender_id', 'message_id', 'update_id', 'message_date', 'received_at', 'text_sha256', 'route', 'source'];
export const validateReceiptV2 = safe(value => exact(value, receiptKeys) && value.v === 2 &&
  receiptKeys.slice(1, 8).every(name => positive(value[name])) && typeof value.text_sha256 === 'string' && /^[a-f0-9]{64}$/.test(value.text_sha256) && validateRoute(value.route) && validSource(value.source));

// Display is authenticated transport context, never route/choice authority.
// Match native Telegram name storage: 1–128 UTF-16 units, no lone surrogates.
export const validateTopicName = safe(value => typeof value==='string' && value.length>=1 && value.length<=128 && scalars(value)>0);
export const validateRelayV2 = safe(value => {
  if (!exact(value, own(value??{},'display') ? ['v','update','issued_at','route','choice','display'] : ['v', 'update', 'issued_at', 'route', 'choice']) || value.v !== 2 || !positive(value.issued_at) || !validateRoute(value.route) || value.choice !== null || !record(value.update) || !Number.isSafeInteger(value.update.update_id) || value.update.update_id < 0) return false;
  const { update, route } = value;
  if (own(value, 'display')) {
    const display = value.display;
    const hasBrief = record(display) && own(display, 'topic_brief');
    if (route.kind !== 'topic' || !exact(display, hasBrief ? ['topic_name', 'topic_brief'] : ['topic_name']) || !validateTopicName(display.topic_name)) return false;
    if (hasBrief && !(typeof display.topic_brief === 'string' && display.topic_brief.length <= 320 && scalars(display.topic_brief) > 0)) return false;
  }
  const routeMatches = message => route.kind === 'topic' ? message.message_thread_id === route.thread_id : !own(message, 'message_thread_id') && message.is_topic_message !== true;
  const messageShape = message => record(message) && positive(message.message_id) && positive(message.date) && record(message.from) && positive(message.from.id) && record(message.chat) && positive(message.chat.id) && message.chat.type === 'private' && routeMatches(message);
  if (!exact(update, ['update_id', 'message']) || !messageShape(update.message)) return false;
  canonicalJson(update); // Raw Telegram JSON stays intact, not projected.
  return true;
});

/** JSON data only: no coercions, silent omissions, accessors, cycles or codecs. */
export function canonicalJson(value) {
  const ancestors = new Set();
  const visit = value => {
    if (value === null || typeof value === 'boolean') return JSON.stringify(value);
    if (typeof value === 'string') { if (scalars(value) < 0) fail('invalid_canonical_value'); return JSON.stringify(value); }
    if (typeof value === 'number') { if (!Number.isFinite(value)) fail('invalid_canonical_value'); return JSON.stringify(value); }
    if (!record(value) && !Array.isArray(value)) fail('invalid_canonical_value');
    if (ancestors.has(value) || Object.getOwnPropertySymbols(value).length) fail('invalid_canonical_value');
    const prototype = Object.getPrototypeOf(value);
    if (!Array.isArray(value) && prototype !== null && Object.getPrototypeOf(prototype) !== null) fail('invalid_canonical_value');
    ancestors.add(value);
    try {
      const keys = Object.keys(value);
      if (Array.isArray(value) && (keys.length !== value.length || keys.some((key, i) => key !== String(i)))) fail('invalid_canonical_value');
      for (const key of keys) if (!own(Object.getOwnPropertyDescriptor(value, key), 'value')) fail('invalid_canonical_value');
      if (Array.isArray(value)) return '[' + value.map(visit).join(',') + ']';
      return '{' + keys.sort().map(key => visit(key) + ':' + visit(value[key])).join(',') + '}';
    } finally { ancestors.delete(value); }
  };
  try { return visit(value); } catch { fail('invalid_canonical_value'); }
}

function utf8(text) {
  const bytes = [];
  for (let i = 0; i < text.length; i++) {
    let point = text.charCodeAt(i);
    if (point >= 0xd800 && point <= 0xdbff) { point = 0x10000 + ((point - 0xd800) << 10) + text.charCodeAt(++i) - 0xdc00; }
    if (point <= 0x7f) bytes.push(point);
    else if (point <= 0x7ff) bytes.push(0xc0 | (point >> 6), 0x80 | (point & 0x3f));
    else if (point <= 0xffff) bytes.push(0xe0 | (point >> 12), 0x80 | ((point >> 6) & 0x3f), 0x80 | (point & 0x3f));
    else bytes.push(0xf0 | (point >> 18), 0x80 | ((point >> 12) & 0x3f), 0x80 | ((point >> 6) & 0x3f), 0x80 | (point & 0x3f));
  }
  return new Uint8Array(bytes);
}
async function digest(domain, json) {
  try {
    const bytes = await globalThis.crypto.subtle.digest('SHA-256', utf8(domain + json));
    return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
  } catch { fail('ux_crypto_unavailable'); }
}

export async function compilePayload(payload) {
  let canonical_json;
  try {
    if (!exact(payload, ['v', 'operation', 'request_key', 'route', 'reply_message_id', 'content', 'question']) || payload.v !== 2 || !['reply', 'complete', 'notify'].includes(payload.operation) || !validateRoute(payload.route) || !validateContent(payload.content) || payload.question !== null ||
      (payload.operation === 'notify' ? !key(payload.request_key) || payload.reply_message_id !== null : !eventKey(payload.request_key) || !positive(payload.reply_message_id))) fail('invalid_ux_payload');
    canonical_json = canonicalJson(payload);
  } catch { fail('invalid_ux_payload'); }
  return { canonical_json, payload_sha256: await digest('dot-ux-payload-v2.', canonical_json) };
}

export function relayIdentity(envelope) {
  if (!validateRelayV2(envelope)) fail('invalid_relay_v2');
  const { v, update, route, choice } = envelope;
  return { v, update, route, choice, ...(own(envelope,'display')?{display:envelope.display}:{}) };
}
export async function relayPayloadSha256(envelope) {
  return digest('dot-serverless-payload-v2.', canonicalJson(relayIdentity(envelope)));
}

/** Returned target evidence is optional, but every supplied field must agree.
 * This confirms an immutable requested reply; it never derives routing authority. */
export function returnedReplyTargetMatches(message, targetId, chatId, route) {
  try {
    if (!own(message,'reply_to_message')) return true;
    const target=message.reply_to_message;
    if (!record(target)||!positive(target.message_id)||target.message_id!==targetId) return false;
    if (own(target,'chat') && (!record(target.chat)||!positive(target.chat.id)||target.chat.id!==chatId||(own(target.chat,'type')&&target.chat.type!=='private'))) return false;
    if (own(target,'message_thread_id') && (!positive(target.message_thread_id)||route.kind!=='topic'||target.message_thread_id!==route.thread_id)) return false;
    if (own(target,'is_topic_message') && target.is_topic_message!==(route.kind==='topic')) return false;
    return true;
  } catch { return false; }
}

// getUpdates intentionally leaves the owner's pairing message unacknowledged.
// A webhook may receive it at the exact cutoff, or an owner may tap Start again.
// This discriminator is only a filter. Ownership is verified separately on Sender.
export const pairingChallengePattern = '^(?:/start tg2dot_[A-Za-z0-9_-]{48}|dot-probe [A-Za-z0-9_-]{24,80})$';
const pairingPattern = new RegExp(pairingChallengePattern);
export const isPairingCommand = text => typeof text==='string' && pairingPattern.test(text);
