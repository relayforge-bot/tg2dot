import { bytesToBase64Url, constantTimeEqual } from './db.ts';

export function botIdFromToken(token: string): number {
  const prefix = typeof token === 'string' && /^([1-9]\d*):[A-Za-z0-9_-]{20,128}$/.exec(token);
  const id = prefix && Number(prefix[1]);
  if (!id || !Number.isSafeInteger(id)) throw new Error('invalid_bot_token');
  return id;
}

export async function deriveWebhookSecret(token: string) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(token),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode('tg2dot-webhook-v1'));
  return bytesToBase64Url(new Uint8Array(signature));
}

export async function verifyWebhookSecret(token: string, headerValue: string | null) {
  return !!headerValue && constantTimeEqual(await deriveWebhookSecret(token), headerValue);
}

type ErrorKind = 'auth' | 'rate_limited' | 'rejected' | 'conflict' | 'redirect'
  | 'network_uncertain' | 'invalid_response';

export class TelegramApiError extends Error {
  readonly kind: ErrorKind;
  readonly httpStatus: number | null;
  readonly retryAfterS: number | null;
  readonly errorCode: number | null;

  constructor(kind: ErrorKind, status: number | null = null, description: string = kind,
    code: number | null = null, retryAfterS: number | null = null) {
    super(description);
    this.name = 'TelegramApiError';
    this.kind = kind;
    this.httpStatus = status;
    this.errorCode = code;
    this.retryAfterS = retryAfterS;
  }
}

interface Options {
  fetcher?: typeof fetch;
  timeoutMs?: number;
}

async function request(url: string, init: RequestInit, opts: Options) {
  let response: Response;
  try {
    response = await (opts.fetcher ?? fetch).call(globalThis, url, {
      ...init, redirect: 'manual', signal: AbortSignal.timeout(opts.timeoutMs ?? 10000),
    });
  } catch {
    // Transport exceptions may contain the full request URL.
    throw new TelegramApiError('network_uncertain');
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    throw new TelegramApiError('redirect', response.status);
  }
  return response;
}

interface Envelope<T> {
  ok?: boolean;
  result?: T;
  description?: string;
  error_code?: number;
  parameters?: { retry_after?: number };
}

export function redactToken(text: string, token: string) {
  return text.replaceAll(token, '[redacted]').replaceAll(encodeURIComponent(token), '[redacted]')
    .replaceAll(token.slice(token.indexOf(':') + 1), '[redacted]');
}

function failure(status: number, token: string, data?: Envelope<unknown>) {
  const code = Number.isSafeInteger(data?.error_code) ? data!.error_code! : status;
  let kind: ErrorKind = 'rejected';
  if (status >= 500 || code >= 500 || status === 408) kind = 'network_uncertain';
  else if (code === 429 || status === 429) kind = 'rate_limited';
  else if (code === 401 || code === 403) kind = 'auth';
  else if (code === 409) kind = 'conflict';
  else if (status < 400 && code < 400) kind = 'invalid_response';
  const retry = data?.parameters?.retry_after;
  const description = typeof data?.description === 'string'
    ? redactToken(data.description, token).slice(0, 512)
    : kind;
  return new TelegramApiError(kind, status, description, code, typeof retry === 'number' && retry > 0 ? retry : null);
}

export async function callTelegramApi<T>(token: string, method: string,
  body: Record<string, unknown> | FormData = {}, opts: Options = {}): Promise<T> {
  botIdFromToken(token);
  if (!/^[a-z][a-z0-9]*$/i.test(method)) throw new TelegramApiError('rejected', null, 'invalid_method');
  const payload = body instanceof FormData ? { body } :
    { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } };
  const response = await request(`https://api.telegram.org/bot${token}/${method}`, { method: 'POST', ...payload }, opts);
  let data: Envelope<T> | null;
  try {
    data = await response.json<Envelope<T>>();
  } catch (error) {
    if (!response.ok) throw failure(response.status, token);
    throw new TelegramApiError(error instanceof SyntaxError ? 'invalid_response' : 'network_uncertain', response.status);
  }
  if (!response.ok || data?.ok === false) throw failure(response.status, token, data ?? undefined);
  if (data?.ok !== true || data.result == null) throw new TelegramApiError('invalid_response', response.status);
  return data.result;
}

export async function downloadTelegramFile(token: string, filePath: string, maxBytes = 10 * 1024 * 1024,
  opts: Options = {}) {
  botIdFromToken(token);
  if (typeof filePath !== 'string' || filePath.includes('..') || !/^[\w.-]+(?:\/[\w.-]+)*$/.test(filePath)
    || filePath.split('/').includes('.') || !Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new TelegramApiError('rejected', null, 'invalid_file_request');
  }
  const response = await request(`https://api.telegram.org/file/bot${token}/${filePath}`, {}, opts);
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw failure(response.status, token);
  }
  const reader = response.body?.getReader();
  if (!reader) throw new TelegramApiError('invalid_response', response.status);
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const part = await reader.read().catch(() => { throw new TelegramApiError('network_uncertain', response.status); });
    if (part.done) break;
    size += part.value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new TelegramApiError('rejected', response.status, 'file_too_large');
    }
    chunks.push(part.value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return { bytes, contentType: response.headers.get('content-type') };
}
