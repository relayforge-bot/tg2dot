// Server-rendered, owner-only view. Never interpolate identifiers or upstream text.
import {createHash} from 'node:crypto';

import {onboarding} from '../lib/install-state.mjs';

const stages = [
  ['sender_owner', 'Владелец Sender'],
  ['telegram_binding', 'Бот и личный чат'],
  ['configure', 'Настройка доступа'],
  ['receiver', 'Связь с dot'],
  ['bridge', 'Приём сообщений'],
  ['native', 'Telegram Serverless'],
];
const actions = new Map(Object.entries({
  bootstrap_sender_owner: ['Подключаем Sender', 'dot закрепляет за вами приватный проект. Только вы сможете отвечать через этого бота.'],
  configure_telegram_bot_token: ['Добавьте ключ бота', 'В BotFather выберите своего бота и скопируйте его API Token. Откройте приватный Sender в Sites и сохраните ключ в защищённых настройках.'],
  telegram_health: ['Проверяем бота', 'dot сверит имя бота и пришлёт личную ссылку в исходный разговор. Откройте её и нажмите «Старт» в Telegram. Ссылка действует 15 минут.'],
  telegram_pair_owner: ['Подтвердите чат', 'В исходном разговоре с dot подтвердите, что нажали «Старт» со своего аккаунта и бот не подключён к другому приложению. Достаточно одного подтверждения.'],
  configure_fresh_install: ['Чат привязан', 'dot собирает два компонента моста. Они будут работать с вашим личным чатом и этим разговором.'],
  configure_shared_secret: ['Связываем компоненты', 'dot проверяет общий ключ в защищённых настройках Sender и Receiver. Копировать его вручную не нужно.'],
  subscribe_telegram_message: ['Подключаем события', 'dot проверяет подписку для этого разговора. Ваше первое обычное сообщение придёт сюда.'],
  arm_receiver: ['Подключаем сообщения', 'dot проверит подписку и включит приём новых сообщений. Переписка до этого момента останется в Telegram.'],
  receiver_status: ['Проверяем Receiver', 'dot сверяет состояние приёма и подписки. Если потребуется ваше решение, оно появится в исходном разговоре.'],
  telegram_activate_bridge: ['Подключите бота', 'Проверьте запрос на включение моста в карточке ChatGPT. Telegram начнёт передавать новые сообщения на подписанный вход Receiver.'],
  configure_management_token: ['Ключ Serverless', 'Этот ключ разрешает менять настройки проекта и публиковать код. После отдельного согласия откройте в BotFather своего бота → Serverless → CLI Access → Access token. Сохраните его в приватном Sender.'],
  'telegram_serverless_maintenance.inspect_runtime': ['Проверяем Serverless', 'dot сверяет бота и проект Telegram через уже подключённый Sender. Дополнительное подключение не требуется.'],
  'telegram_serverless_native_migration.install': ['Подтвердите установку', 'В карточке ChatGPT проверьте установку в пустой проект Telegram. Она подготовит таблицы, опубликует код и переключит приём сообщений.'],
  'telegram_serverless_native_migration.status': ['Проверяем состояние', 'Предыдущая операция могла завершиться. dot проверит журнал в этом же Sender до любых дальнейших изменений.'],
  review_existing_installation: ['Установка сохранена', 'Есть расхождение в настройках. dot проверит текущий проект и журнал. Сохраните бота, ключи и подписку.'],
}));
const active = ['Можно писать боту', 'Установка завершена. Пишите боту как обычно. После первого ответа здесь появится время от вопроса до ответа в Telegram.'];
const unavailable = ['Статус пока недоступен', 'Обновите страницу. Если проблема останется, dot сможет проверить Sender и его базу.'];

function credentials(guide){
  if(!guide?.secret_name)return '';
  const arrow='<svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 13 13 3M4 3H13V12" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>';
  const key=guide.secret_name==='TELEGRAM_BOT_TOKEN'?'TELEGRAM_BOT_TOKEN':'TGCLOUD_MANAGEMENT_TOKEN';
  const both=guide.secret_names.length===2;
  const fields=both ? '<span>API Token</span><code>TELEGRAM_BOT_TOKEN</code>'+
    '<span>Serverless → CLI Access → Access token</span><code>TGCLOUD_MANAGEMENT_TOKEN</code>' : '<code>'+key+'</code>';
  return '<div class="keys"><strong>Settings → Secrets</strong>'+fields+
    '<nav><a href="https://t.me/BotFather" rel="noreferrer noopener" target="_blank">BotFather '+arrow+'</a>'+
    '<a href="https://chatgpt.com/sites" rel="noreferrer noopener" target="_blank">Открыть Sites '+arrow+'</a></nav></div>';
}

const css = `
:root{color-scheme:dark;--mint:#74f3ce;--ink:#f3f8ff;--dim:#b3c8df;--rule:#28405a}
*{box-sizing:border-box}
body{margin:0;font:16px/1.55 system-ui,sans-serif;color:var(--ink);background:radial-gradient(ellipse at 76% 10%,#112f50,transparent 65%),#071426;min-height:100vh}
main{width:min(92%,960px);margin:auto;padding:clamp(18px,5vw,64px) 0}
header,nav,.branding,footer{display:flex;align-items:center;gap:14px;flex-wrap:wrap}
header,footer{justify-content:space-between}
.branding{font:bold 28px/1 system-ui;letter-spacing:-1.5px;gap:9px}
small,.eyebrow{font:600 14px/1.6 ui-monospace,monospace;letter-spacing:.04em;text-transform:uppercase;color:var(--mint)}
header small{color:var(--dim);letter-spacing:.04em}
section{display:grid;grid-template-columns:minmax(0,1fr) 302px;border:1px solid var(--rule);border-radius:26px;overflow:hidden;margin:32px 0 22px;background:#0b1d34}
article{min-width:0;overflow-wrap:anywhere;padding:clamp(24px,4vw,52px);background:radial-gradient(ellipse at 0 0,#113552,transparent 75%)}
h1{font-size:clamp(30px,4.3vw,51px);line-height:1.07;letter-spacing:-.04em;margin:20px 0}
p{color:var(--dim);margin:12px 0 24px}
[role=alert]{border-left:3px solid #ffba73;padding:6px 0 6px 14px;color:#ffe2c4;font-weight:550;margin-bottom:16px}
ol{list-style:none;margin:0;padding:32px;background:#0a192d;display:grid;align-content:center;gap:15px}
li{display:flex;gap:14px;align-items:center;color:var(--dim);font-size:15px}
li b{flex:none;display:grid;place-items:center;border-radius:50%;border:1px solid var(--rule);width:28px;height:28px;font-size:13px}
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
.keys{display:grid;gap:8px;background:#091a2e;border:1px solid #2d5266;padding:16px 18px;border-radius:14px;margin:16px 0 24px}
.keys span{font-size:14px;color:var(--dim)}
.keys code{font-size:16px;font-weight:700;color:var(--mint);user-select:all}
.keys nav{margin-top:5px;gap:20px;font-size:15px}
dd{margin:4px 0 0;font-size:22px;line-height:1.2;font-weight:700;color:var(--mint)}
.metric-note{font-size:14px}
@media(max-width:730px){section{grid-template-columns:minmax(0,1fr);margin-top:22px}ol{padding:24px;gap:12px}nav{font-size:15px}.keys code{font-size:clamp(13px,4.2vw,16px)}header small{font-size:13px}}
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
  const complete = state?.phase==='active';
  const index = complete ? stages.length : stages.findIndex(([name]) => name === state?.phase);
  const metrics = complete ? confirmedExchange(snapshot.reply_latency) : null;
  const guide = state ? onboarding(snapshot) : null;
  const [heading,copy] = metrics ? ['Обмен подтверждён','Telegram принял ответ от бота. Здесь показаны до 50 последних ответов на ваши сообщения.']
    : guide?.secret_names?.length===2 ? ['Добавьте ключи','В BotFather выберите бота. Оба ключа можно сохранить за один раз. Второй даёт dot право публиковать код и менять настройки Serverless. Подтвердите этот доступ отдельно в разговоре с dot.']
    : index < 0 ? unavailable : complete ? active : actions.get(state.next_action) || unavailable;
  const badge = {owner:'Ваш шаг',dot:'Выполняет dot',platform:'Подтверждение',review:'Проверка'}[guide?.actor];
  const eyebrow = complete ? 'Мост подключён' : index < 0 ? 'Проверка подключения' : badge + ' · ' + (index + 1) + ' из ' + stages.length;
  const problem=state?.blockers?.[0];
  const alerts=new Map([
    ['serverless_bot_identity_mismatch','Ключ управления относится к другому боту. Проверьте выбранного бота в BotFather.'],
    ['serverless_access_rejected','Telegram отклонил ключ управления. Проверьте Access token для этого бота.'],
    ['serverless_management_secret_missing_or_invalid','Проверьте ключ управления. В этом поле нужен Access token из раздела Serverless.'],
    ['token_format_invalid','Проверьте ключ бота. В этом поле нужен API Token из BotFather.'],
  ]);
  const warning=alerts.has(problem)?'<p role="alert">'+alerts.get(problem)+'</p>':'';
  const rows = stages.map(([,label],i) => {
    const done = i < index;
    const attr = done ? ' class="done"' : i === index ? ' aria-current="step"' : '';
    return '<li' + attr + '><b>' + (done ? '✓' : i + 1) + '</b>' + label + '</li>';
  }).join('');
  return `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>tg2dot · Подключение</title><style>${css}</style></head>
<body><main><header>
<div class="branding"><svg width="42" height="38" viewBox="0 0 42 38" aria-hidden="true"><path fill="#9adcff" d="M1 17L37 2 30 32 19 24 13 30 12 22 30 9 10 20Z"/><circle cx="35" cy="29" r="6" stroke="#0b2033" stroke-width="3" fill="#74f3ce"/></svg>tg2dot</div>
<small>Приватный Sender</small></header>
<section><article><span class="eyebrow">${eyebrow}</span><h1>${heading}</h1>${warning}<p>${copy}</p>${credentials(guide)}${metrics || ''}
<nav><a class="refresh" href="/">Обновить</a><a href="/api/status">Статус в JSON</a></nav></article>
<ol aria-label="Этапы установки">${rows}</ol></section>
<footer><p>${!snapshot?'Секрет TELEGRAM_BOT_TOKEN хранится в Sites → Settings. ':''}Ключи остаются в защищённых настройках. Никогда не присылайте их в чат.</p></footer>
</main></body></html>`;
}
