import { Buffer } from 'node:buffer';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { telegramApi, TelegramError } from './telegram.mjs';
export const MAX_ATTACHMENT_BYTES = 10_485_760;
class AttachmentError extends Error { constructor(code) { super(code); this.code = code; } }
const reject = code => { throw new AttachmentError(code); };
const positive = n => Number.isSafeInteger(n) && n > 0;
const object = o => !!o && typeof o === 'object' && !Array.isArray(o);

function verify(value, secret, bound) {
  if (typeof value !== 'string' || value.length > 4096) reject('invalid_attachment_receipt');
  const parts = value.split('.');
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]) || !/^[A-Za-z0-9_-]{43}$/.test(parts[1])) reject('invalid_attachment_receipt');
  const expected = createHmac('sha256', secret).update('telegram-attachment-receipt-v1.' + parts[0]).digest();
  const actual = Buffer.from(parts[1], 'base64url');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) reject('invalid_attachment_receipt');
  let proof;
  try { const bytes = Buffer.from(parts[0], 'base64url'); if (bytes.toString('base64url') !== parts[0]) reject('invalid_attachment_receipt'); proof = JSON.parse(bytes.toString('utf8')); } catch { reject('invalid_attachment_receipt'); }
  const keys = ['v','bot_id','chat_id','sender_id','message_id','update_id','received_at','attachment'];
  if (!object(proof) || Object.keys(proof).length !== keys.length || keys.some(k => !Object.hasOwn(proof, k)) || proof.v !== 1 || keys.slice(1,7).some(k => !positive(proof[k]))) reject('invalid_attachment_receipt');
  if (proof.bot_id !== bound.bot_id || proof.chat_id !== bound.chat_id || proof.sender_id !== bound.sender_id || proof.chat_id !== proof.sender_id) reject('attachment_binding_mismatch');
  const now = Math.floor(Date.now() / 1000);
  if (proof.received_at < now - 86400 || proof.received_at > now + 60) reject('stale_attachment_receipt');
  const a = proof.attachment;
  if (!object(a) || !['photo','document','voice','audio','video','video_note'].includes(a.kind) || typeof a.file_id !== 'string' || !/^[A-Za-z0-9_-]{1,1024}$/.test(a.file_id)) reject('invalid_attachment_receipt');
  const allowed = ['kind','file_id','file_unique_id','file_size','file_name','mime_type','width','height','duration'];
  if (Object.keys(a).some(k => !allowed.includes(k))) reject('invalid_attachment_receipt');
  for (const [key, max] of [['file_unique_id',256],['file_name',256],['mime_type',128]]) if (a[key] !== undefined && (typeof a[key] !== 'string' || a[key].length > max)) reject('invalid_attachment_receipt');
  for (const key of ['file_size','width','height','duration']) if (a[key] !== undefined && (!Number.isSafeInteger(a[key]) || a[key] < 0)) reject('invalid_attachment_receipt');
  return a;
}
function sniff(bytes, kind) {
  const b = bytes, start = b.subarray(0,16);
  if (b.length >= 8 && start.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return 'image/png';
  if (b.length >= 3 && b[0] === 255 && b[1] === 216 && b[2] === 255) return 'image/jpeg';
  if (['GIF87a','GIF89a'].includes(start.subarray(0,6).toString())) return 'image/gif';
  if (start.subarray(0,4).toString() === 'RIFF' && start.subarray(8,12).toString() === 'WEBP') return 'image/webp';
  if (start.subarray(0,5).toString() === '%PDF-') return 'application/pdf';
  if (start.subarray(0,4).equals(Buffer.from([80,75,3,4]))) return 'application/zip';
  if (start.subarray(0,4).toString() === 'OggS') return 'audio/ogg';
  if (start.subarray(0,4).toString() === 'fLaC') return 'audio/flac';
  if (start.subarray(0,4).toString() === 'RIFF' && start.subarray(8,12).toString() === 'WAVE') return 'audio/wav';
  if (start.subarray(0,3).toString() === 'ID3' || (b.length >= 2 && b[0] === 255 && (b[1] & 224) === 224)) return 'audio/mpeg';
  if (start.subarray(4,8).toString() === 'ftyp') return ['voice','audio'].includes(kind) ? 'audio/mp4' : 'video/mp4';
  if (start.subarray(0,4).equals(Buffer.from([26,69,223,163]))) return ['voice','audio'].includes(kind) ? 'audio/webm' : 'video/webm';
  try {
    // Validate all UTF-8 without making a second attachment-sized text string.
    const decoder = new TextDecoder('utf-8', { fatal: true });
    for (let at = 0; at < bytes.byteLength; at += 65_536) {
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(decoder.decode(bytes.subarray(at, at + 65_536), { stream: true }))) return 'application/octet-stream';
    }
    decoder.decode();
    return 'text/plain';
  } catch { /* Unknown binary stays inert. */ }
  return 'application/octet-stream';
}
function compatible(actual, hint, kind) {
  const mime = hint?.toLowerCase().split(';')[0].trim();
  if (['video','video_note'].includes(kind) && !['video/mp4','video/webm'].includes(actual)) return false;
  if (kind === 'photo' && !actual.startsWith('image/')) return false;
  if (['voice','audio'].includes(kind) && !actual.startsWith('audio/')) return false;
  if (!mime || mime === 'application/octet-stream' || actual === mime) return true;
  if (actual === 'text/plain') return mime.startsWith('text/') || ['application/json','application/xml','application/csv'].includes(mime);
  const aliases = { 'image/jpeg':['image/jpg'], 'audio/ogg':['application/ogg','audio/opus'], 'audio/wav':['audio/x-wav','audio/wave'], 'audio/mpeg':['audio/mp3'], 'audio/mp4':['audio/m4a','audio/x-m4a'], 'application/zip':['application/x-zip-compressed','application/vnd.openxmlformats-officedocument.wordprocessingml.document','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','application/vnd.openxmlformats-officedocument.presentationml.presentation'] };
  return aliases[actual]?.includes(mime) === true || (actual === 'application/octet-stream' && !/^(image|audio|video)\//.test(mime));
}
async function download(token, path, fetcher) {
  // Only paths returned by Telegram getFile, never a caller-selected URL.
  if (typeof path !== 'string' || path.length > 1024 || !/^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+$/.test(path) || path.split('/').some(p => p === '.' || p === '..')) reject('unsafe_attachment_path');
  const controller = new AbortController();
  let reader, timer;
  const cancel = body => { try { Promise.resolve(body?.cancel()).catch(() => {}); } catch { /* Cancellation is best effort, never an unbounded wait. */ } };
  const task = (async () => {
    let response;
    try { response = await fetcher(`https://api.telegram.org/file/bot${token}/${path}`, { method: 'GET', redirect: 'manual', signal: controller.signal }); } catch { reject('attachment_download_unavailable'); }
    if (controller.signal.aborted) { cancel(response.body); reject('attachment_download_unavailable'); }
    if (!response.ok) { cancel(response.body); reject(response.status >= 300 && response.status < 400 ? 'attachment_redirect_refused' : 'attachment_download_unavailable'); }
    const length = response.headers.get('content-length');
    if (length && (!/^\d+$/.test(length) || Number(length) > MAX_ATTACHMENT_BYTES)) { cancel(response.body); reject('attachment_too_large'); }
    reader = response.body?.getReader();
    // One bounded backing buffer; do not retain arbitrary numbers of chunks or
    // their larger backing arrays. Geometric growth limits aggregate copying.
    let bytes = Buffer.allocUnsafe(length ? Number(length) : 65_536), size = 0;
    try {
      if (reader) while (true) {
        const part = await reader.read();
        if (controller.signal.aborted) reject('attachment_download_unavailable');
        if (part.done) break;
        const next = size + part.value.byteLength;
        if (next > MAX_ATTACHMENT_BYTES) { cancel(reader); reject('attachment_too_large'); }
        if (next > bytes.byteLength) {
          const grown = Buffer.allocUnsafe(Math.min(MAX_ATTACHMENT_BYTES, Math.max(next, bytes.byteLength * 2)));
          grown.set(bytes.subarray(0, size)); bytes = grown;
        }
        bytes.set(part.value, size); size = next;
      }
      return bytes.subarray(0, size);
    } catch (e) {
      cancel(reader);
      if (e instanceof AttachmentError) throw e;
      reject('attachment_download_unavailable');
    } finally { try { reader?.releaseLock(); } catch { /* A pending read is being cancelled. */ } }
  })();
  const deadline = new Promise((_, rejectTimeout) => {
    timer = setTimeout(() => {
      controller.abort(); cancel(reader);
      rejectTimeout(new AttachmentError('attachment_download_unavailable'));
    }, 30_000);
  });
  try { return await Promise.race([task, deadline]); }
  finally { clearTimeout(timer); }
}
export async function readAttachment(args, { secret, bound, token, fetcher }) {
  try {
    const a = verify(args.attachment_receipt, secret, bound);
    if (a.file_size > MAX_ATTACHMENT_BYTES) reject('attachment_too_large');
    const file = await telegramApi(token, 'getFile', { file_id: a.file_id }, fetcher);
    if (!file || (file.file_size !== undefined && (!Number.isSafeInteger(file.file_size) || file.file_size < 0))) reject('attachment_metadata_invalid');
    if (file.file_size > MAX_ATTACHMENT_BYTES) reject('attachment_too_large');
    if (a.file_unique_id && file.file_unique_id && a.file_unique_id !== file.file_unique_id) reject('attachment_identity_mismatch');
    const bytes = await download(token, file.file_path, fetcher);
    if (file.file_size !== undefined && file.file_size !== bytes.byteLength) reject('attachment_size_mismatch');
    if (a.file_size !== undefined && a.file_size !== bytes.byteLength) reject('attachment_size_mismatch');
    const mime = sniff(bytes, a.kind); if (!compatible(mime, a.mime_type, a.kind)) reject('attachment_mime_mismatch');
    const name = (a.file_name ?? `${a.kind}-attachment`).replaceAll('\\','/').split('/').at(-1).replace(/[\x00-\x1f\x7f]/g,'').slice(0,256) || 'attachment';
    return { ok: true, kind: a.kind, file_name: name, mime_type: mime, size_bytes: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex'), contents_are_untrusted: true, bytes_base64: bytes.toString('base64') };
  } catch (e) { return { ok: false, code: e instanceof AttachmentError || e instanceof TelegramError ? e.code : 'attachment_unavailable', limit_bytes: MAX_ATTACHMENT_BYTES }; }
}

export function attachmentToolResult(value) {
  const { bytes_base64, ...metadata } = value;
  const content = [{ type: 'text', text: JSON.stringify(metadata) }];
  if (value.ok) {
    if (value.mime_type.startsWith('image/')) content.push({ type: 'image', mimeType: value.mime_type, data: bytes_base64 });
    else content.push({ type: 'resource', resource: { uri: `telegram-attachment://sha256/${value.sha256}`, mimeType: value.mime_type, blob: bytes_base64 } });
  }
  return { structuredContent: metadata, content, ...(value.ok ? {} : { isError: true }) };
}
