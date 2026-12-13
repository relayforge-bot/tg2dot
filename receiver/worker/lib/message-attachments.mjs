const validFile = f => f && typeof f === 'object' && typeof f.file_id === 'string' && /^[A-Za-z0-9_-]{1,1024}$/.test(f.file_id);
const number = n => Number.isSafeInteger(n) && n >= 0;
export const ATTACHMENT_LIMIT_BYTES = 10_485_760;
export function messageAttachment(message) {
  // These older overlapping media fields must not be misclassified as ordinary
  // documents/photos. Their captions can be added separately in a future change.
  if (message.animation || message.live_photo || message.paid_media || message.sticker) return null;
  const kinds = ['photo','document','voice','audio','video','video_note'].filter(k => message[k] !== undefined);
  if (kinds.length !== 1) return null;
  const kind = kinds[0]; let f = message[kind];
  if (kind === 'photo') {
    if (!Array.isArray(f) || !f.length || f.length > 20) return null;
    const candidates = f.filter(validFile); if (!candidates.length) return null;
    const within = candidates.filter(x => !number(x.file_size) || x.file_size <= ATTACHMENT_LIMIT_BYTES);
    f = (within.length ? within : candidates).slice().sort((a,b) => (Number(b.width) * Number(b.height) || 0) - (Number(a.width) * Number(a.height) || 0))[0];
  }
  if (!validFile(f)) return null;
  if (kind === 'video_note' && number(f.length)) f = { ...f, width: f.length, height: f.length };
  const attachment = { kind, file_id: f.file_id };
  for (const [key, max] of [['file_unique_id',256],['file_name',256],['mime_type',128]]) if (typeof f[key] === 'string') attachment[key] = f[key].slice(0,max);
  for (const key of ['file_size','width','height','duration']) if (number(f[key])) attachment[key] = f[key];
  return attachment;
}
