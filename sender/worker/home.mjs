// Server-rendered, owner-only view. Never interpolate identifiers or upstream text.
import {createHash} from 'node:crypto';

const stages = [
  ['sender_owner', 'Владелец Sender'],
  ['telegram_binding', 'Бот и личный чат'],
  ['configure', 'Связь двух Sites'],
  ['receiver', 'События в dot'],
  ['bridge', 'Активация моста'],
  ['native', 'Telegram Serverless'],
  ['active', 'Первый обмен'],
];
const actions = new Map(Object.entries({
  bootstrap_sender_owner: ['Закрепите владельца', 'Попросите dot закрепить за этим Sender ваш аккаунт Sites. При первой установке оба проекта должны оставаться приватными.'],
  configure_telegram_bot_token: ['Подключите своего бота', 'Возьмите токен у BotFather. Откройте настройки приватного Sender и введите токен в защищённое поле.'],
  telegram_inspect_test: ['Напишите своему боту', 'Дождитесь одноразовой фразы от dot. Отправьте её боту в личном чате, затем вернитесь в исходный разговор.'],
  telegram_bind_test_chat: ['Подтвердите чат', 'Подтвердите в исходном разговоре с dot, что именно вы отправили одноразовую фразу. Сверьте бота и чат перед привязкой.'],
  configure_fresh_install: ['Соберите пару Sites', 'Попросите dot закончить настройку по проверенным данным бота. Владелец Sender уже закреплён.'],
  configure_shared_secret: ['Свяжите Sender и Receiver', 'Задайте общий ключ в защищённых настройках обоих проектов. Сначала закрепите владельца Receiver, затем отдельно подтвердите открытие входа для подписанных событий.'],
  subscribe_telegram_message: ['Подключите события', 'Попросите dot проверить подписку telegram.message в нужном разговоре. Оставьте одну действующую подписку.'],
  arm_receiver: ['Активируйте приём', 'Попросите dot вызвать arm_receiver после проверки подписки. Receiver будет принимать новые сообщения с момента активации.'],
  receiver_status: ['Проверьте Receiver', 'Попросите dot проверить состояние Receiver, доступность подписки и общий ключ. Сохраните исходную привязку.'],
  telegram_activate_bridge: ['Включите мост', 'Подтвердите активацию после проверки бота и Receiver. Sender проверит подпись и адрес назначения.'],
  configure_management_token: ['Проверьте права доступа', 'Токен управления Telegram Serverless даёт широкие права на проект. Проверьте, что проект пуст, и отдельно согласуйте доступ с dot.'],
  'telegram_serverless_maintenance.inspect_runtime': ['Сверьте проект', 'Попросите dot проверить среду Telegram Serverless и убедиться, что проект принадлежит вашему боту.'],
  'telegram_serverless_native_migration.install': ['Подтвердите установку', 'Операция install подготовит таблицы, опубликует проверенный код и подключит webhook. Проверьте, что проект новый.'],
  'telegram_serverless_native_migration.deploy': ['Подтвердите публикацию', 'Подготовка завершена. Сверьте журнал с dot перед публикацией проверенного кода.'],
  'telegram_serverless_native_migration.activate': ['Подключите webhook', 'Код уже опубликован. Попросите dot сверить версию и включить приём сообщений.'],
  'telegram_serverless_native_migration.status': ['Сверьте журнал', 'Попросите dot проверить состояние Telegram Serverless. До сверки сохраните текущую версию и настройки.'],
}));
const active = ['Проверьте обмен', 'Отправьте обычный вопрос боту и дождитесь ответа в той же теме. Команда /help работает локально и сама по себе не подтверждает доставку в dot.'];
const unavailable = ['Статус пока недоступен', 'Обновите страницу. Если проблема останется, попросите dot проверить Sender и его базу D1.'];

const css = `
:root{color-scheme:dark;--mint:#74f3ce;--ink:#f3f8ff;--dim:#b3c8df;--rule:#28405a}
*{box-sizing:border-box}
body{margin:0;font:16px/1.55 system-ui,sans-serif;color:var(--ink);background:radial-gradient(ellipse at 76% 10%,#112f50,transparent 65%),#071426;min-height:100vh}
main{width:min(92%,960px);margin:auto;padding:clamp(18px,5vw,64px) 0}
header,nav,.branding,footer{display:flex;align-items:center;gap:14px;flex-wrap:wrap}
header,footer{justify-content:space-between}
.branding{font:bold 28px/1 system-ui;letter-spacing:-1.5px;gap:9px}
small,.eyebrow{font:600 12px/1.6 ui-monospace,monospace;letter-spacing:.1em;text-transform:uppercase;color:var(--mint)}
header small{color:var(--dim);letter-spacing:.04em}
section{display:grid;grid-template-columns:1fr 310px;border:1px solid var(--rule);border-radius:26px;overflow:hidden;margin:32px 0 22px;background:#0b1d34}
article{padding:clamp(24px,4vw,52px);background:radial-gradient(ellipse at 0 0,#113552,transparent 75%)}
h1{font-size:clamp(30px,4.3vw,51px);line-height:1.07;letter-spacing:-.04em;margin:20px 0}
p{color:var(--dim);margin:12px 0 24px}
ol{list-style:none;margin:0;padding:32px;background:#0a192d;display:grid;align-content:center;gap:15px}
li{display:flex;gap:14px;align-items:center;color:var(--dim);font-size:15px}
li b{display:grid;place-items:center;border-radius:50%;border:1px solid var(--rule);width:28px;height:28px;font-size:13px}
li.done b{color:var(--mint);background:#103433;border-color:#215352}
li[aria-current]{font-weight:650;color:var(--mint)}
li[aria-current] b,.refresh{background:var(--mint);color:#06242b}
a{color:#98d9ff;text-underline-offset:4px}
a:focus-visible{outline:3px solid #fff;outline-offset:4px}
a:hover{filter:brightness(1.12)}
.refresh{display:inline-block;text-decoration:none;padding:12px 20px;border-radius:13px;font-weight:700}
footer{color:var(--dim);font-size:14px}
code{color:var(--ink);overflow-wrap:anywhere}
footer p{margin:0;max-width:680px}
dl{display:flex;gap:16px 24px;flex-wrap:wrap;margin:18px 0 26px}
dt{color:var(--dim);font-size:13px}
dd{margin:4px 0 0;font-size:22px;line-height:1.2;font-weight:700;color:var(--mint)}
.metric-note{font-size:14px}
@media(max-width:730px){section{grid-template-columns:minmax(0,1fr);margin-top:22px}ol{padding:24px;gap:12px}nav{font-size:15px}header small{font-size:10px}}
`;
export const homePolicy = "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; style-src 'sha256-" +
  createHash('sha256').update(css).digest('base64') + "'";

const duration = n => Number.isSafeInteger(n) && n >= 0;
const elapsed = n => n === 0 ? 'Менее секунды' : n + ' с';

function confirmedExchange(summary) {
  if (!Number.isInteger(summary?.confirmed) || summary.confirmed < 1 || summary.confirmed > 50) return null;
  const cells = [['Ответов в выборке',summary.confirmed]];
  if (duration(summary.last_s)) cells.push(['Последний ответ',elapsed(summary.last_s)]);
  if (summary.samples > 1 && Number.isInteger(summary.samples) && summary.samples <= summary.confirmed &&
      duration(summary.p50_s) && duration(summary.p95_s))
    cells.push(['Медиана',elapsed(summary.p50_s)],['95-й процентиль',elapsed(summary.p95_s)]);
  const values = cells.map(([label,value]) => `<div><dt>${label}</dt><dd>${value}</dd></div>`).join('');
  const measured = duration(summary.samples) && summary.samples <= summary.confirmed ? summary.samples : 0;
  const note = measured ? 'Замеров по отметкам Telegram — ' + measured + '. Момент показа на экране неизвестен.'
    : 'Для измерения нужны отметки времени вопроса и ответа в Telegram.';
  return `<dl>${values}</dl><p class="metric-note">${note}</p>`;
}

export function renderHome(snapshot) {
  const state = snapshot?.install_state;
  const index = stages.findIndex(([name]) => name === state?.phase);
  const metrics = state?.phase === 'active' ? confirmedExchange(snapshot.reply_latency) : null;
  const [heading,copy] = metrics ? ['Обмен подтверждён','Telegram принял ответ от бота. Здесь показаны до 50 последних отправок в ответ на ваши сообщения.']
    : index < 0 ? unavailable : state.phase === 'active' ? active : actions.get(state.next_action) || unavailable;
  const eyebrow = metrics ? 'Мост подключён' : index < 0 ? 'Проверка подключения' : 'Шаг ' + (index + 1) + ' из ' + stages.length;
  const rows = stages.map(([,label],i) => {
    const done = metrics || i < index;
    const attr = done ? ' class="done"' : i === index ? ' aria-current="step"' : '';
    return '<li' + attr + '><b>' + (done ? '✓' : i + 1) + '</b>' + label + '</li>';
  }).join('');
  return `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>tg2dot · Подключение</title><style>${css}</style></head>
<body><main><header>
<div class="branding"><svg width="42" height="38" viewBox="0 0 42 38" aria-hidden="true"><path fill="#9adcff" d="M1 17L37 2 30 32 19 24 13 30 12 22 30 9 10 20Z"/><circle cx="35" cy="29" r="6" stroke="#0b2033" stroke-width="3" fill="#74f3ce"/></svg>tg2dot</div>
<small>Приватный Sender</small></header>
<section><article><span class="eyebrow">${eyebrow}</span><h1>${heading}</h1><p>${copy}</p>${metrics || ''}
<nav><a class="refresh" href="/">Обновить</a><a href="/api/status">Статус в JSON</a></nav></article>
<ol aria-label="Этапы установки">${rows}</ol></section>
<footer><p>Вводите <code>TELEGRAM_BOT_TOKEN</code> только в защищённых настройках Sites → Settings. Храните ключи вне переписки и файлов проекта.</p></footer>
</main></body></html>`;
}
