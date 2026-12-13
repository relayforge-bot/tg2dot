import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import worker from '../worker/index.js';

test('browser canary sends one fixed invalid request without credentials or application writes', async () => {
  const response = await worker.fetch(new Request('https://receiver.test/'), {});
  const html = await response.text();
  assert.match(html, /id="canary-button"/);
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  assert.ok(response.headers.get('content-security-policy').includes("'sha256-" + createHash('sha256').update(script).digest('base64') + "'"));
  const button = { disabled: false, addEventListener(name, callback) { assert.equal(name, 'click'); this.click = callback; } };
  const status = { textContent: '' }, calls = [];
  runInNewContext(script, {
    document: { getElementById: id => id === 'canary-button' ? button : status },
    AbortSignal,
    fetch: async (url, options) => {
      calls.push({ url, options });
      return worker.fetch(new Request('https://receiver.test' + url, options), {
        TELEGRAM_WEBHOOK_SECRET: 'fixture_only_secret_abcdefghijklmnopqrstuvwxyz',
        DB: { prepare() { throw new Error('Canary must be rejected before database access'); } },
      });
    },
  });
  assert.equal(calls.length, 0);
  await button.click();
  await button.click();
  assert.equal(calls.length, 1);
  const { url, options } = calls[0];
  assert.equal(url, '/telegram/webhook?diagnostic_canary=browser_20260930_A1');
  assert.equal(options.credentials, 'omit');
  assert.equal(options.redirect, 'error');
  assert.equal(options.referrerPolicy, 'no-referrer');
  assert.deepEqual(Object.keys(options.headers).sort(), ['X-Telegram-Bot-Api-Secret-Token', 'content-type']);
  assert.equal(options.headers['X-Telegram-Bot-Api-Secret-Token'], 'NONSECRET.CANARY.BROWSER.20260930.A1');
  assert.match(status.textContent, /Вход доступен.+403/);
});

test('public Receiver home is a static diagnostic, never a claim about installation state', async () => {
  const env = { TELEGRAM_WEBHOOK_SECRET:'fixture_only_secret_abcdefghijklmnopqrstuvwxyz',
    DB:{prepare(){ assert.fail('A public visit must not read the bridge'); }} };
  const request = method => worker.fetch(new Request('https://receiver.test/',{method}),env);
  const home = await request('GET');
  const html = await home.text();
  assert.match(html, /<html lang="ru">/);
  assert.match(html, /tg2dot/);
  assert.doesNotMatch(html, /activation is pending|activation remains off|fixture_only|<form|<input|<iframe|\b(?:src|href)=/i);
  const policy = home.headers.get('content-security-policy');
  const css = html.match(/<style>([\s\S]*?)<\/style>/)[1];
  assert.ok(policy.includes("style-src 'sha256-"+createHash('sha256').update(css).digest('base64')+"'"));
  assert.doesNotMatch(policy, /unsafe-inline/);
  assert.match(policy, /frame-ancestors 'none'/);
  assert.equal(home.headers.get('referrer-policy'),'no-referrer');
  assert.equal(home.headers.get('cache-control'),'no-store');
  const head = await request('HEAD');
  assert.equal(await head.text(),'');
  assert.equal(head.headers.get('content-security-policy'),policy);
});
