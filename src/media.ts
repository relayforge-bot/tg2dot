import { base64ToBytes, bytesToBase64, sha256Hex, type AttachmentMeta } from './db.ts';
import { callTelegramApi, downloadTelegramFile } from './telegram.ts';
import { BridgeError, ownerMessage, requireValid, sendOnce, validText, type Options } from './outbound.ts';

const inboundLimit = 10 * 1024 * 1024;
const outboundLimit = 1024 * 1024;

const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

function hasVideoBoxes(bytes: Uint8Array) {
  const data = view(bytes);
  let moov = false, mdat = false;
  for (let offset = 0; offset < bytes.length;) {
    const remaining = bytes.length - offset;
    if (remaining < 8) return false;
    const type = data.getUint32(offset + 4);
    let size = data.getUint32(offset);
    const header = size === 1 ? 16 : 8;
    if (remaining < header) return false;
    if (size === 1) size = Number(data.getBigUint64(offset + 8));
    else if (size === 0) size = remaining;
    if (size < header || size > remaining) return false;
    if (type === 0x6d6f6f76) moov = true; // moov
    if (type === 0x6d646174 && size > header) mdat = true; // mdat
    offset += size;
  }
  return moov && mdat;
}

function isOpus(bytes: Uint8Array) {
  if (bytes.length < 36 || bytes[4] !== 0 || (bytes[5]! & 2) === 0 || view(bytes).getUint32(18) !== 0) return false;
  const segments = bytes[26]!, start = 27 + segments;
  return segments > 0 && bytes[27]! >= 9 && start + bytes[27]! <= bytes.length &&
    String.fromCharCode(...bytes.subarray(start, start + 8)) === 'OpusHead' && bytes[start + 8] === 1;
}

function magic(bytes: Uint8Array) {
  const header = String.fromCharCode(...bytes.subarray(0, 16));
  if (header.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (header.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (/^GIF8[79]a/.test(header)) return 'image/gif';
  if (header.startsWith('RIFF')) {
    if (header.startsWith('WEBP', 8)) return 'image/webp';
    if (header.startsWith('WAVE', 8)) return 'audio/wav';
  }
  if (header.startsWith('%PDF-')) return 'application/pdf';
  if (header.startsWith('OggS')) return 'audio/ogg';
  if (header.startsWith('ftyp', 4)) {
    const size = view(bytes).getUint32(0);
    if (size < 16 || size > bytes.length) return 'application/octet-stream';
    switch (header.slice(8, 12)) {
      case 'isom': case 'iso2': case 'mp41': case 'mp42': case 'avc1': case 'M4V ': return 'video/mp4';
      case 'M4A ': case 'M4B ': return 'audio/mp4';
      case 'heic': case 'heix': case 'mif1': return 'image/heic';
      case 'avif': case 'avis': return 'image/avif';
      default: return 'application/octet-stream';
    }
  }
  const frame = bytes[1] ?? 0;
  if (header.startsWith('ID3') || (bytes[0] === 255 && (frame & 0xe0) === 0xe0 &&
    (frame & 0x18) !== 0x08 && (frame & 0x06) === 0x02)) return 'audio/mpeg';
  if (header.startsWith('fLaC')) return 'audio/flac';
  if (header.startsWith('\x1a\x45\xdf\xa3')) return 'video/webm';
  return null;
}

function checkSize(size: number | undefined, limit=inboundLimit) {
  requireValid(size === undefined || (Number.isSafeInteger(size) && size >= 0 && size <= limit), 'file_too_large');
}

export async function readAttachment(db: D1Database, token: string, eventId: string,
  attachmentIndex?: number, opts: Options = {}) {
  const { msg } = await ownerMessage(db, token, eventId);
  const attachments: AttachmentMeta[] = JSON.parse(msg.attachments_json ?? '[]');
  const index = attachmentIndex ?? 0;
  const item = attachments[index];
  requireValid(Number.isInteger(index) && index >= 0 && item?.file_id, 'attachment_not_found');
  return downloadAttachment(token,eventId,item,index,attachments.length,opts);
}

export async function downloadAttachment(token:string,eventId:string,item:AttachmentMeta,index:number,count:number,opts:Options={},limit=inboundLimit) {
  checkSize(item.file_size,limit);
  const file = await callTelegramApi<{ file_path: string; file_size?: number }>(
    token, 'getFile', { file_id: item.file_id }, opts);
  checkSize(file.file_size,limit);
  const { bytes } = await downloadTelegramFile(token, file.file_path, limit, opts);
  const detected = magic(bytes);
  const declared = item.mime_type?.toLowerCase();
  // Never promote an unrecognized payload to an image or executable document by declaration.
  const mimeType = detected ?? (declared && /^(text\/plain|application\/(json|zip)|(?:audio|video)\/[\w.+-]+)$/.test(declared)
    ? declared : 'application/octet-stream');
  const data = bytesToBase64(bytes);
  const block = mimeType.startsWith('image/') ? { type: 'image', data, mimeType } : {
    type: 'resource', resource: { uri: 'tg2dot://attachment/' + encodeURIComponent(eventId) + '/' + index,
      mimeType, blob: data },
  };
  const metadata = {
    ok: true, filename: item.file_name ?? null, mime_type: mimeType, byte_size: bytes.length,
    attachment_index: index, attachment_count: count, type: item.type,
    duration: item.duration ?? null, width: item.width ?? null, height: item.height ?? null,
  };
  return { metadata, block };
}

const formats = {
  'application/pdf': ['document', 'sendDocument'],
  'image/png': ['photo', 'sendPhoto'],
  'image/jpeg': ['photo', 'sendPhoto'],
  'video/mp4': ['video', 'sendVideo'],
  'audio/ogg': ['voice', 'sendVoice'],
} as const;
export const artifactTypes = Object.keys(formats);

interface ArtifactFile {
  filename: string;
  mime_type: keyof typeof formats;
  data_base64: string;
}

function decode(raw: string, remaining: number) {
  requireValid(typeof raw === 'string' && raw.length > 0 && raw.length % 4 === 0, 'invalid_base64');
  requireValid(raw.length <= Math.ceil(remaining / 3) * 4, 'artifact_too_large');
  let bytes;
  try {
    bytes = base64ToBytes(raw);
  } catch {
    throw new BridgeError('invalid_base64');
  }
  requireValid(bytesToBase64(bytes) === raw, 'invalid_base64');
  requireValid(bytes.length <= remaining, 'artifact_too_large');
  return bytes;
}

async function prepareFiles(files: ArtifactFile[]) {
  requireValid(Array.isArray(files) && files.length >= 1 && files.length <= 10, 'invalid_file_count');
  let remaining = outboundLimit;
  const prepared = [];
  for (const file of files) {
    requireValid(file && Object.hasOwn(formats, file.mime_type), 'unsupported_mime_type');
    const { filename: name, mime_type: mime } = file;
    requireValid(typeof name === 'string' && !!name.trim() && !/^[.]{1,2}$|[\\/\p{Cc}\p{Cs}]/u.test(name),
      'invalid_filename');
    const bytes = decode(file.data_base64, remaining);
    remaining -= bytes.length;
    requireValid(magic(bytes) === mime, 'container_mismatch');
    const [type, method] = formats[mime];
    if (type === 'video') requireValid(hasVideoBoxes(bytes), 'container_mismatch');
    if (type === 'voice') {
      requireValid(files.length === 1, 'voice_requires_single_file');
      requireValid(isOpus(bytes), 'opus_required');
    }
    const sha256 = await sha256Hex(bytes);
    prepared.push({ type, method, name, mime, sha256, blob: new Blob([bytes], { type: mime }) });
  }
  const documents = prepared.filter(f => f.type === 'document').length;
  requireValid(documents === 0 || documents === files.length, 'invalid_album_combination');
  return prepared;
}

// Group output is limited to one newly generated PNG or JPEG, not general files.
export async function prepareGroupPhoto(mime: unknown, data: string) {
  requireValid(mime === 'image/jpeg' || mime === 'image/png', 'unsupported_mime_type');
  const name = mime === 'image/jpeg' ? 'generated-image.jpg' : 'generated-image.png';
  const [photo] = await prepareFiles([{ filename:name, mime_type:mime, data_base64:data }]);
  return photo!;
}

export async function sendArtifact(db: D1Database, token: string, eventId: string,
  files: ArtifactFile[], caption?: string, opts: Options = {}) {
  const { chat, msg } = await ownerMessage(db, token, eventId);
  requireValid(caption === undefined || validText(caption, 1024), 'invalid_caption');
  const prepared = await prepareFiles(files);
  const hash = await sha256Hex(JSON.stringify({
    kind: 'artifact', eventId, caption, files: prepared.map(({ name, mime, sha256 }) => ({ name, mime, sha256 })),
  }));
  const form = new FormData();
  form.set('chat_id', String(chat));
  if (msg.thread_id != null) form.set('message_thread_id', String(msg.thread_id));
  let method: string;
  if (prepared.length === 1) {
    const file = prepared[0]!;
    method = file.method;
    form.set(file.type, file.blob, file.name);
    if (caption) form.set('caption', caption);
  } else {
    method = 'sendMediaGroup';
    const media = prepared.map(({ type, blob, name }, i) => {
      form.set('file_' + i, blob, name);
      return { type, media: 'attach://file_' + i, caption: i === 0 ? caption : undefined };
    });
    form.set('media', JSON.stringify(media));
  }
  return sendOnce(db, { kind: 'artifact', key: eventId, hash, chat, thread: msg.thread_id, topicKey: msg.topic_key, msg, count: files.length },
    () => callTelegramApi(token, method, form, opts), opts);
}
