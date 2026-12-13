import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';

export const MAX_ARTIFACT_BYTES = 1024 * 1024;
const MAX_BASE64 = 4 * Math.ceil(MAX_ARTIFACT_BYTES / 3);
export const ARTIFACT_BODY_LIMIT = MAX_BASE64 + 16384;

// Container and stream checks only. No media decoder runs in the Worker.
function opus(bytes) {
  let offset = 0, number = 0, stream;
  while (offset < bytes.length) {
    if (offset + 27 > bytes.length || bytes.toString('latin1', offset, offset + 4) !== 'OggS' || bytes[offset + 4]) return false;
    const flags = bytes[offset + 5], serial = bytes.readUInt32LE(offset + 14);
    // Reserved flags, a second beginning-of-stream, or a continued first
    // packet on page 1 cannot be part of our single logical Opus stream.
    if ((flags & ~7) || (number && flags & 2) || (number === 1 && flags & 1)) return false;
    if (!number) stream = serial;
    if (serial !== stream || bytes.readUInt32LE(offset + 18) !== number) return false;
    const segments = bytes[offset + 26], start = offset + 27 + segments;
    if (!segments || start > bytes.length) return false;
    let end = start;
    for (let i = offset + 27; i < start; i++) end += bytes[i];
    if (end > bytes.length) return false;
    if (number === 0 && (flags !== 2 || end - start < 19 || bytes.toString('latin1', start, start + 8) !== 'OpusHead' ||
        bytes[start + 8] !== 1 || ![1, 2].includes(bytes[start + 9]))) return false;
    if (number === 1 && bytes.toString('latin1', start, start + 8) !== 'OpusTags') return false;
    if (flags & 4) return number >= 2 && end === bytes.length && end > start;
    offset = end;
    number++;
  }
  return false;
}

function mp4(bytes) {
  // ISO BMFF. Only descend through moov/trak/mdia (at most three levels).
  // Metadata, audio tags and the actual media bytes can contain "vide" too.
  let video = false, data = false;
  function boxes(start, end, level) {
    while (start < end) {
      if (end - start < 8) return false;
      const type = bytes.toString('latin1', start + 4, start + 8);
      let size = bytes.readUInt32BE(start), header = 8;
      if (size === 1) {
        // The entire artifact is <= 1 MiB. An extended size must fit in 32 bits.
        if (end - start < 16 || bytes.readUInt32BE(start + 8) !== 0) return false;
        size = bytes.readUInt32BE(start + 12);
        header = 16;
      } else if (size === 0) {
        if (level !== 0) return false;
        size = end - start;
      }
      if (size < header || size > end - start) return false;
      const body = start + header;
      if (!start && (type !== 'ftyp' || size - header < 8)) return false;
      if (level === 0 && type === 'mdat' && size > header) data = true;
      if (level === 3 && type === 'hdlr' && size - header >= 12 &&
          bytes.toString('latin1', body + 8, body + 12) === 'vide') video = true;
      if (type === ['moov', 'trak', 'mdia'][level] &&
          !boxes(body, start + size, level + 1)) return false;
      start += size;
    }
    return true;
  }
  return boxes(0, bytes.length, 0) && video && data;
}

const prefix = hex => bytes => bytes.subarray(0, hex.length / 2).toString('hex') === hex;
const formats = {
  'application/pdf': { ext: /\.pdf$/i, valid: prefix('255044462d'), method: 'sendDocument', field: 'document' },
  'image/png': { ext: /\.png$/i, valid: prefix('89504e470d0a1a0a'), method: 'sendPhoto', field: 'photo' },
  'image/jpeg': { ext: /\.jpe?g$/i, valid: prefix('ffd8ff'), method: 'sendPhoto', field: 'photo' },
  'audio/ogg': { ext: /\.ogg$/i, valid: opus, method: 'sendVoice', field: 'voice' },
  'video/mp4': { ext: /\.mp4$/i, valid: mp4, method: 'sendVideo', field: 'video' },
};
const albumTypes = ['image/png','image/jpeg','video/mp4','application/pdf'];
const fileProps = {
  filename: { type: 'string', maxLength: 100 },
  mime_type: { enum: Object.keys(formats) },
  data_base64: { type: 'string', maxLength: MAX_BASE64 },
};
const fields = Object.keys(fileProps);
export function artifactSchema(receipt) {
  const item = { type: 'object', properties: { ...fileProps, mime_type: { enum: albumTypes } },
    required: fields, additionalProperties: false };
  return { type: 'object', properties: { receipt, ...fileProps, caption: {type:'string',minLength:1,maxLength:1024}, album: { type: 'array', minItems: 2, maxItems: 10, items: item } },
    required: ['receipt'], additionalProperties: false, oneOf: [
      { required: fields, not: { required: ['album'] } },
      { required: ['album'], not: { anyOf: fields.map(name => ({ required: [name] })) } },
    ] };
}

export function decodeArtifact(input) {
  const {caption, ...payload} = input;
  if (Object.hasOwn(input, 'caption') && (typeof caption !== 'string' || !caption.trim() ||
      caption !== caption.trim() || caption.length > 1024 ||
      /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(caption))) return null;
  const album = Object.hasOwn(payload, 'album');
  const items = album ? payload.album : [payload];
  if (album && (Object.keys(payload).length !== 1 || !Array.isArray(items) || items.length < 2 || items.length > 10)) return null;
  const files = [];
  let remaining = MAX_ARTIFACT_BYTES;
  for (const item of items) {
    if (!item || typeof item !== 'object' || Object.keys(item).length !== fields.length || !fields.every(k => Object.hasOwn(item, k))) return null;
    const { filename, mime_type, data_base64 } = item;
    if (typeof mime_type !== 'string' || !Object.hasOwn(formats, mime_type) || (album && !albumTypes.includes(mime_type))) return null;
    const fmt = formats[mime_type];
    // Telegram permits documents only in document-only albums.
    if (album && (mime_type === 'application/pdf') !== (items[0].mime_type === 'application/pdf')) return null;
    if (typeof filename !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._ -]{0,99}(?![\s\S])/.test(filename) || !fmt.ext.test(filename)) return null;
    if (typeof data_base64 !== 'string' || !data_base64.length || data_base64.length > 4 * Math.ceil(remaining / 3) || data_base64.length % 4) return null;
    const bytes = Buffer.from(data_base64, 'base64');
    if (bytes.length > remaining || bytes.toString('base64') !== data_base64 || !fmt.valid(bytes)) return null;
    remaining -= bytes.length;
    files.push({ filename, mime_type, bytes, ...fmt });
  }
  if (caption) files[0].caption = caption;
  return files;
}

export function artifactHash(files) {
  // Preserve the existing single-file journal identity. Length framing and
  // ordered parts keep the album distinct from any single file.
  const hash = createHash('sha256');
  if (files[0].caption) hash.update('tg2dot-caption-v1.').update(JSON.stringify(files[0].caption));
  if (files.length > 1) hash.update('tg2dot-album-v1.');
  for (const f of files) {
    const meta = [f.filename, f.mime_type];
    if (files.length > 1) meta.push(f.bytes.length);
    hash.update(JSON.stringify(meta)).update(f.bytes);
  }
  return hash.digest('hex');
}

export function attachMedia(form, files) {
  const album = files.length > 1;
  const media = files.map((f, i) => {
    const key = album ? 'part' + i : f.field;
    form.set(key, new Blob([f.bytes], { type: f.mime_type }), f.filename);
    if (!album && f.caption) form.set('caption', f.caption);
    return { type: f.field, media: 'attach://' + key, ...(f.caption ? {caption:f.caption} : {}) };
  });
  if (album) form.set('media', JSON.stringify(media));
  return album ? 'sendMediaGroup' : files[0].method;
}

export function mediaMatches(sent, file) {
  if (sent?.caption !== file.caption) return false;
  const item = sent?.[file.field];
  if (file.field === 'photo') return Array.isArray(item) && item.length > 0 &&
    item.every(size => typeof size?.file_id === 'string' && size.file_id.length > 0);
  if (file.field === 'document')
    return item?.file_name === file.filename && item.mime_type === file.mime_type && item.file_size === file.bytes.length;
  return typeof item?.file_id === 'string' && item.file_id.length > 0 &&
    Number.isSafeInteger(item.duration) && item.duration >= 0 &&
    (item.mime_type === undefined || item.mime_type === file.mime_type) &&
    (item.file_size === undefined || item.file_size === file.bytes.length);
}
