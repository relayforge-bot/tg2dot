import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  botIdFromToken, callTelegramApi, deriveWebhookSecret, downloadTelegramFile,
  TelegramApiError, verifyWebhookSecret,
} from '../src/telegram.ts';

const token = '1234567890:' + 'a_B-'.repeat(9);

test('local token identity rejects invalid and unsafe numeric prefixes', () => {
  assert.equal(botIdFromToken(token), 1234567890);
  for (const bad of ['abc:abc', '1:', '1:short', ' ' + token, token + '/', token + ':extra',
    token.replace('1234567890', '0'), '9007199254740992' + token]) {
    assert.throws(() => botIdFromToken(bad), /invalid_bot_token/);
  }
});

test('domain-separated webhook secret has canonical length and exact header match', async () => {
  const secret = await deriveWebhookSecret(token);
  assert.match(secret, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(secret, createHmac('sha256', token).update('tg2dot-webhook-v1').digest('base64url'));
  assert.equal(await verifyWebhookSecret(token, secret), true);
  assert.equal(await verifyWebhookSecret(token, null), false);
  assert.equal(await verifyWebhookSecret(token, secret + ' '), false);
  assert.equal(await verifyWebhookSecret(token + 'b', secret), false);
});

test('API returns result, sends JSON and leaves multipart boundaries to fetch', async () => {
  let captured;
  const fetcher = async function (_, init) {
    assert.equal(this, globalThis);
    captured = init;
    return Response.json({ ok: true, result: { message_id: 1 } });
  };
  const result = await callTelegramApi(token, 'sendMessage', { text: 'ok' }, { fetcher });
  assert.equal(result.message_id, 1);
  assert.equal(captured.method, 'POST');
  assert.equal(captured.redirect, 'manual');
  assert.ok(captured.signal instanceof AbortSignal);
  assert.equal(captured.body, '{"text":"ok"}');
  const form = new FormData();
  await callTelegramApi(token, 'sendPhoto', form, { fetcher });
  assert.equal(captured.body, form);
  assert.equal(captured.headers, undefined);
});

test('typed Telegram failures preserve rate limits and redact secrets', async () => {
  for (const [status, kind] of [[401, 'auth'], [403, 'auth'], [409, 'conflict'], [429, 'rate_limited'],
    [400, 'rejected'], [307, 'redirect'], [502, 'network_uncertain']]) {
    const fetcher = async () => Response.json({ ok: false, description: 'failed ' + token + ' ' + token.split(':')[1],
      error_code: status, parameters: { retry_after: 12 } }, { status });
    await assert.rejects(callTelegramApi(token, 'getMe', {}, { fetcher }), error => {
      assert.ok(error instanceof TelegramApiError);
      assert.equal(error.kind, kind);
      assert.ok(!error.message.includes(token.split(':')[1]));
      assert.equal(error.httpStatus, status);
      assert.ok(!JSON.stringify(error).includes(token) && !error.message.includes(token));
      if (status === 429) {
        assert.equal(error.retryAfterS, 12);
        assert.equal(error.errorCode, 429);
      }
      return true;
    });
  }
  for (const body of ['{}', 'null', 'html', '{"ok":true}']) {
    await assert.rejects(callTelegramApi(token, 'getMe', {}, { fetcher: async () => new Response(body) }),
      { kind: 'invalid_response' });
  }
  const fetcher = async url => { throw new Error(url); };
  await assert.rejects(callTelegramApi(token, 'getMe', {}, { fetcher }),
    { kind: 'network_uncertain', message: 'network_uncertain' });
});

test('file paths cannot traverse or redirect', async () => {
  let calls = 0;
  const fetcher = async () => { calls++; return new Response(null, { status: 302 }); };
  for (const path of ['../file', '/file', 'a\\b', 'a\nb', 'a?b', 'a#b', '%2e%2e/file', 'a//b', 'a/./b']) {
    await assert.rejects(downloadTelegramFile(token, path, 10, { fetcher }), { kind: 'rejected' });
  }
  assert.equal(calls, 0);
  await assert.rejects(downloadTelegramFile(token, 'photos/file.jpg', 10, { fetcher }), { kind: 'redirect' });
  assert.equal(calls, 1);
});

test('file download keeps content type and cancels at first chunk past 10 MiB', async () => {
  let cancelled = false;
  let count = 0;
  const body = new ReadableStream({
    pull(controller) { count++; controller.enqueue(new Uint8Array(1024 * 1024)); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const fetcher = async () => new Response(body, { headers: { 'content-length': '1' } });
  await assert.rejects(downloadTelegramFile(token, 'video.mp4', undefined, { fetcher }), /file_too_large/);
  assert.equal(count, 11);
  assert.ok(cancelled);
  let options;
  const result = await downloadTelegramFile(token, 'voice/a.ogg', 2, {
    fetcher: async (_, init) => {
      options = init;
      return new Response(new Uint8Array([1, 2]), { headers: { 'content-type': 'audio/ogg' } });
    },
  });
  assert.equal(options.redirect, 'manual');
  assert.ok(options.signal instanceof AbortSignal);
  assert.deepEqual(result, { bytes: new Uint8Array([1, 2]), contentType: 'audio/ogg' });
});
