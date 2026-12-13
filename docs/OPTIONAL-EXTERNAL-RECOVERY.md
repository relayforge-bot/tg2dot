# Необязательный внешний recovery: исходники выключены

Этот раздел — только справочник для возможной будущей внешней установки. **Не выполнять при обычной установке этого пакета.** Это Cloudflare Worker вне Telegram Serverless. Никакие ключи, service access или cron для событийной доставки не нужны. Обычная установка использует отложенные задачи Telegram. Здесь описан отдельный резервный путь, который включают только по отдельному запросу.

Native для новой установки получает revision 1. Идентификатор lineage и точный состав исходников указаны в [reviewed/current.json](../sender/serverless/reviewed/current.json). Развёртывание описано в [SETUP.md](SETUP.md), очередь и команды владельца — в [RECOVERY.md](RECOVERY.md).

## Зачем существовал отдельный Worker

Результаты ниже получены для сценария без Telegram Tasks. Актуальный путь через встроенные задачи описан в [RECOVERY.md](RECOVERY.md).

В прежнем коде параллельные обработчики завершались за занятой головой темы,
а оставшийся обработчик доставлял максимум три записи. Следующего запуска
не было. Теперь ingress после успешного прогресса выполняет до трёх bounded
drain-вызовов. Сами leases, FIFO, подписи, receipt identity и дедупликация сохраняются.

Немедленная обработка ограничена: после 20 секунд новый drain не начинается;
уже начатый вызов этим лимитом не прерывается. Девять быстрых параллельных фото
в тесте проходят без следующего сообщения или scheduled запуска. При 5 секундах
на фото шесть проходят немедленным путём за 30 секунд, ещё три в тесте прошли только после смоделированного внешнего запуска. Без него они могут остаться pending.
Большая очередь, гонка завершения прохода, backoff и смерть процесса также могут
требовать страховочного запуска. Это не обещание мгновенной доставки любого burst.

При attempts=24 новые отправки запрещены, но подписанная status-сверка остаётся
достижимой с интервалом не менее пяти минут. Неопределённая запись остаётся pending
и удерживает FIFO своей темы. Исчерпание попыток никогда не означает delivered.
Исторические blocked/attempt_limit также допускают только такую сверку.

## Независимый путь

`sender/recovery-worker/index.mjs` содержит настоящий Cloudflare `scheduled()`.
Каждый запуск посылает один запрос на фиксированный `/api/telegram-recovery`.
Worker не хранит Telegram management token. Его права — только отдельный HMAC
ключ и service-access bearer приватного Sender. Service access проходит внешний
Sites Dispatch gate и не создаёт пользовательскую identity. Sender берёт owner
из существующей DB и выполняет только фиксированный guarded drain.

HMAC запроса и ответа разделён доменами и связан с POST, полным фиксированным URL
и точными bytes тела. Envelope содержит только `v`, `wake_id`, `issued_at`;
лимит 512 bytes, свежесть ±90 секунд. Additive migration `0018` создаёт durable
nonce/minute/lease admission. Одновременный запуск не обходит уникальность.
Минутные слоты выдерживают jitter, active/uncertain lease — 120 секунд.
Endpoint выполняет до трёх drains за общий deadline 50 секунд; Worker ждёт
не более 55 секунд. Отмена запроса не отменяет удалённую работу.

Nonce-журнал сохраняется постоянно: максимум около 525 600 записей в год при
минутной активности. Индекс ограничивает стоимость поиска active leases.
Автоматической очистки, которая могла бы стереть replay/uncertainty evidence, нет.
Планируйте вместимость и отдельную проверенную политику хранения.

Смерть Sender между записью `native_drain_pending` и ответом восстанавливается
после 120 секунд. Timestamp CAS не позволяет старому завершению изменить журнал
нового владельца. Перед каждым drain заново проверяются exact source/revision,
immutable owner/bot/chat/sender binding, схемы и enabled flags.

## Подготовка и отдельная активация

1. Пройдите обычную новую установку по SETUP. Не применяйте конфигуратор к живой
   инсталляции. Затем локально выполните
   `python3 tools/configure-recovery.py https://<проверенный-private-Sender-origin>`.
   Команда канонизирует URL, фиксирует цель в обоих компонентах и отказывается
   от повторной привязки. Она не выполняет сетевых операций.
2. Проверьте тесты, сборки и source pins уже настроенной копии. Сохраните исходный
   artifact, текущие версии и совместимость DB до любых изменений.
3. Получите отдельное разрешение на публикацию Sender/migration, внешний Worker,
   persistent service-access credential, отдельный HMAC secret и расписание.
   Подготовка этого архива не является таким разрешением. Аудитория Sender
   остаётся private/custom; не делайте endpoint публичным ради scheduler.
4. После разрешения разместите компоненты выключенными, проверьте private Dispatch
   gate и официальную service-access авторизацию для custom route. Локальные
   тесты не доказывают поведение живой платформы.
5. Provision secrets защищённым runtime-механизмом: Sender —
   `TELEGRAM_RECOVERY_HMAC_KEY` (64 lowercase hex), Worker — тот же ключ как
   `RECOVERY_HMAC_KEY` и `SITE_SERVICE_ACCESS_BEARER`. Management token остаётся
   только в существующем Sender. Не вставляйте значения в чат, исходники или prompt.
6. После approved preflight включите Sender `TELEGRAM_RECOVERY_ENABLED=true`,
   Worker `RECOVERY_ENABLED=true`, затем отдельно согласованное расписание.
   В поставке `crons: []` и Worker flag `false`; Sender без exact `true` отвечает 404.
   Минутный cron — возможность восстановления, не жёсткий SLA: dispatch, leases,
   backoff и недоступность Receiver могут увеличить задержку.
7. Проверьте разрешённый canary, метрики pending/accepted, отсутствие дублей и
   корректность topic FIFO. Успешный signed wake означает завершение bounded
   прохода, а не пустую очередь и не пробуждение dot после callback.

## Откат

Сначала выключите Sender recovery gate, затем Worker flag и расписание.
Изменения Cron Triggers распространяются не мгновенно, поэтому удаление расписания
само по себе не является стоп-краном. Сохраните очереди, leases, nonce и dedup
журналы; не сбрасывайте in-flight/uncertain записи. Восстановите совместимую
проверенную версию после сверки текущих source/revision и истечения leases.
Не используйте fresh-install конфигуратор как средство downgrade или rebind.
При ротации оба компонента остаются выключенными до синхронной замены ключа;
старый ключ не имеет grace period.

## Что подтверждают тесты

Реальные local SQLite, native VM без Node/timers, Receiver и exported scheduled
handler; новые экземпляры обработчиков с сохранённой DB и управляемым временем.
Проверены burst, разные темы, enqueue/process-death, lost ACK, lease expiry,
terminal commit gap, 25 bootstrap записей, duplicate wake/nonce, source и owner
mismatch, disabled path, неверные status nonce/hash/version, attempt exhaustion.
Transport и падения процесса моделируются локально; живые D1/Dispatch/Telegram,
фактический native execution limit и cron запуск здесь не проверялись.

Официальные контракты:
- https://developers.cloudflare.com/workers/runtime-apis/handlers/scheduled/
- https://developers.cloudflare.com/workers/configuration/cron-triggers/
- Sites skill `references/identity-and-secrets.md`, Service Access.
