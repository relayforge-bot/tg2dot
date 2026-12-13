// Public, constant HTML. This route must not read a deployment or personal data.
import {createHash} from 'node:crypto';

const canaryScript = `const button = document.getElementById('canary-button');
const status = document.getElementById('canary-status');
button.addEventListener('click', async () => {
  if (button.disabled) return;
  button.disabled = true;
  status.textContent = 'Проверяем ответ…';
  try {
    const response = await fetch('/telegram/webhook?diagnostic_canary=browser_20260930_A1', {
      method: 'POST', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store', signal: AbortSignal.timeout(8000),
      headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': 'NONSECRET.CANARY.BROWSER.20260930.A1' },
      body: JSON.stringify({ diagnostic_canary: 'NONSECRET.BODY.BROWSER.20260930.A1' })
    });
    const body = await response.json();
    status.textContent = response.status === 403 && body.error === 'Forbidden'
      ? 'Вход доступен. Receiver отклонил тестовый запрос с кодом 403, как и ожидалось.'
      : 'Ответ отличается от ожидаемого. Проверьте конфигурацию через dot.';
  } catch { status.textContent = 'Не удалось получить ответ. Проверьте соединение и обновите страницу.'; }
});`;

const css = `
:root{color-scheme:dark;--mint:#74f3ce;--ink:#f3f8ff;--dim:#b3c8df}
*{box-sizing:border-box}
body{margin:0;color:var(--ink);background:radial-gradient(ellipse at 73% 0,#153456,transparent 66%),#071426;min-height:100vh;font:16px/1.55 system-ui,sans-serif}
main{width:min(92%,790px);margin:auto;padding:clamp(22px,7vw,92px) 0}
header,.branding,.check{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
header{justify-content:space-between}
.branding{font:bold 28px/1 system-ui;letter-spacing:-1.5px;gap:9px}
small{font:600 12px/1.6 ui-monospace,monospace;letter-spacing:.07em;text-transform:uppercase;color:var(--dim)}
article{padding:clamp(24px,5vw,54px);background:radial-gradient(ellipse at 0 0,#113552,transparent 78%),#0b1d34;border:1px solid #2a425d;border-radius:24px;margin:28px 0 20px}
article small{color:var(--mint)}
h1{font-size:clamp(26px,5.8vw,48px);line-height:1.08;letter-spacing:-.04em;margin:15px 0 20px}
p,footer{color:var(--dim);max-width:62ch}
.check{margin-top:28px;padding-top:24px;border-top:1px solid #2a4867;gap:16px 24px}
button{background:var(--mint);border:none;color:#06242b;padding:13px 22px;border-radius:12px;cursor:pointer;font:600 16px/1.45 system-ui,sans-serif}
button:hover{background:#9cffe2}
button:disabled{cursor:default;background:#193f46;color:var(--mint)}
button:focus-visible{outline:3px solid white;outline-offset:4px}
#canary-status{flex:1 1 230px;color:var(--dim);font-size:15px}
footer{font-size:14px}
`;
const page = `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>tg2dot · Проверка входа Receiver</title><style>${css}</style></head>
<body><main><header>
<div class="branding"><svg width="42" height="38" viewBox="0 0 42 38" aria-hidden="true"><path fill="#9adcff" d="M1 17L37 2 30 32 19 24 13 30 12 22 30 9 10 20Z"/><circle cx="35" cy="29" r="6" stroke="#0b2033" stroke-width="3" fill="#74f3ce"/></svg>tg2dot</div>
<small>Receiver</small></header>
<article>
<small>Диагностика</small>
<h1>Проверка входа<br>для Telegram</h1>
<p>По кнопке ниже браузер отправит один тестовый запрос без секретов и сообщений. Приёмник должен отклонить его с кодом <strong>HTTP 403</strong>.</p>
<div class="check">
<button id="canary-button" type="button">Проверить вход</button>
<span id="canary-status" role="status" aria-live="polite">Проверка ещё не запускалась.</span>
</div>
<noscript>Для этой проверки нужен JavaScript.</noscript>
</article>
<footer>Проверка не меняет настройки и не подтверждает доставку в dot. Чтобы узнать этап установки, откройте приватную страницу Sender.</footer>
</main><script>${canaryScript}</script></body></html>`;

const hash = text => "'sha256-" + createHash('sha256').update(text).digest('base64') + "'";
const policy = "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; connect-src 'self'; style-src " +
  hash(css) + '; script-src ' + hash(canaryScript);

export function receiverHome(method) {
  return new Response(method === 'HEAD' ? null : page, {headers:{
    'Content-Type':'text/html; charset=utf-8', 'Cache-Control':'no-store',
    'X-Content-Type-Options':'nosniff', 'Referrer-Policy':'no-referrer',
    'Content-Security-Policy':policy,
  }});
}
