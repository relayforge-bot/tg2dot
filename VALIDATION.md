# Проверка исходников

## Локальный прогон 13 декабря 2026 года

**875 тестов прошли без пропусков.** Команда `python3 tools/verify-release.py` проверила чистую копию на Node.js 24.19.0, npm 11.17.0 и Python 3.12.14 с локальным кешем npm и `npm_config_offline=true`. Две упаковки исходников совпали побайтно.

| Набор | Пройдено |
|---|---:|
| Инструменты Python и документация | 37/37 |
| Диагностика времени до чтения | 9/9 |
| Receiver | 100/100 |
| Sender и Telegram Serverless | 729/729 |

### От установки до первого ответа

1. [Начальная сборка](tools/tests/fixtures/bootstrap-handoff.mjs) работает с синтетическим владельцем. В приватном каталоге Sender доступны четыре операции. Проверены личная ссылка «Старт», привязка одним вызовом, запрет тестовой отправки и передача проверенной привязки установщику без вывода в журнал.
2. [Сквозная проверка](tools/tests/fixtures/paired-install.mjs) запускает оба Worker из `dist` с сохранённой базой первого этапа. Она проверяет инструкцию dot по SHA-256 и подписку. Новая установка проходит проверку Serverless до открытия входа. Вторая установка продолжает с уже включённым базовым webhook. В каждом сценарии задействован только обычный `/mcp`, опубликована одна ревизия. До обычного вопроса нет отправленных в Telegram сообщений или событий для dot.
3. Проверка `verify_native` различает смену бота, чужой webhook, изменение кода и недоступность Receiver. Подтверждение ответа учитывается отдельно. Тесты старого каталога, чужого аккаунта и неопределённой операции запрещают неподтверждённые вызовы.
4. Виртуальная машина Node запускает именно те модули, которые Sender передал на публикацию. Первые ответы Receiver на доставку и на проверку статуса теряются. Фоновая задача сверяет подпись. Получены одно событие и один ответ в нужной теме, включая повторный вызов Sender.
5. FFmpeg создаёт файлы Ogg Opus, PNG и MP4 с H.264. Проверяются размер, тип, байты, порядок альбома, привязка к теме и отсутствие повторной загрузки. Результат `node tools/demo.mjs` сверяется с README. В тестах есть часовая задержка `Retry-After`, отказ в постановке задачи, перезапуск, смена владельца, остановка доставки и просроченные кнопки.

### Отдельная проверка установки 1.0.0

Команда `python3 tools/verify-resume.py` из копии с историей Git собирает исходную версию `f1bbddc` с синтетическими настройками и сверяет сохранённую сборку. После исправления отличается только `server/index.js`. С исходным Receiver и теми же модулями Telegram пройден этап от базового webhook до `active` через `/mcp`. Получены одна публикация и ноль тестовых отправок. Отдельно прошли 655 тестов Sender и 98 тестов Receiver ветки 1.0.0. Эти прогоны не входят в число выше.

### Что остаётся проверить на платформе

Внешние HTTP-вызовы перехвачены. Тесты используют временную SQLite, имитацию Telegram SDK и подписки dot. Они не подтверждают наличие прав, доступность фоновых задач в конкретном аккаунте и реальную задержку. После публикации [проверка подключения](docs/SETUP.md#finish) проходит без тестовой переписки. Первое обычное сообщение даст живой замер `delivery_timing` при подтверждённом ответе. Время HTTP-вызова подписки дано отдельно в `receiver_status.callback_http`.

## Архив проверок

Данные в таблице ниже относятся к локальной проверке 1 ноября 2026 года. Актуальные результаты для каждого изменения публикует CI соответствующего pull request.

Среда: Node.js 24.19.0, npm 11.9.0, Python 3.12.14. Проверки локальные,
с синтетическими владельцем/ботом/адресами; production не является тестовым стендом.

## Набор проверок

| Проверка | Зафиксированный результат |
| --- | --- |
| Полный Sender npm test после переноса исправлений | 696/696 |
| Полный Receiver npm test после настройки и build | 144/144 |
| Status / acquisition / native ambiguity regression | 28/28; до переноса status/fence исправлений 12 отказов |
| Receiver origin: mixed-case, :443, нестандартный :8443 | PASS; до исправления mixed-case regression падал |
| Package/verification regression | 11/11; включены SQLite sidecars, symlinks, path aliases, tampering, nested manifest и byte-identical ZIP |
| Sender/Receiver build + validate | PASS после новой синтетической настройки |
| Bootstrap/config/rehash/rebind rejection | tools/test-setup.py |
| Независимый review | Исправлены выявленные пропуски; нет открытых Critical/Important по runtime и упаковке |

Верификатор запускает **полные** наборы из свежей распаковки. Основная синтетическая
установка не настраивает recovery; отдельный smoke-тест проверяет optional конфигуратор
в своей временной копии, без включения и без credentials. Нет обращения к живым
Sender/Receiver/Telegram.
`npm ci` может обращаться к реестру зависимостей. Успех команды не доказывает
развёртывание или наличие нужных прав/платформенных возможностей у получателя.

## Воспроизведение проверки исходников

Из ненастроенного исходного дерева (ZIP здесь — временный вход проверки, не отдельный поставляемый продукт):

```sh
python3 tools/package.py /tmp/tg2dot-portable.zip
python3 tools/verify-release.py /tmp/tg2dot-portable.zip
```

ZIP должен быть вне source tree и не существовать до упаковки. Верификатор
проверяет CRC, допустимые пути и полный SHA256SUMS, сканирует содержимое,
запускает Python regression и настройку/rehash, создаёт новую синтетическую
конфигурацию, затем npm ci/build/validate/test сначала Receiver, потом Sender.
Результат каждого шага и итоговые количества выводятся в stdout; exit 0 означает
успех всей последовательности. Не заменяйте эту проверку тестом только working tree.

Повторная упаковка неизменённых исходников тем же Python/zlib должна дать те же
bytes: порядок, timestamp, permissions и compression заданы явно. SHA256SUMS
проверяет целостность, но не является подписью автора.

## Source profile

Проверяемые lineage, revision, перечень модулей и SHA-256 ненастроенного native pool указаны в [reviewed/current.json](sender/serverless/reviewed/current.json). Сборка сверяет с ними исходники. Конфигуратор пересчитывает digest с origin конкретного Receiver до первой публикации. Сгенерированный runtime bundle и `SHA256SUMS` создаются соответственно при сборке и упаковке.

## Сквозные сценарии и пределы доказательств

Локальные интеграционные тесты запускают настоящий native код в новом VM на каждый
вызов, сохранённую SQLite и настоящий Receiver. Отдельные тесты выключенного
внешнего recovery вызывают его exported scheduled handler и HMAC endpoint с
поддельным транспортом. Проверены FIFO и независимые темы, process-death границы,
lost ACK, terminal commit gap, expired lease/stale holder, bootstrap backlog,
duplicate wakes, source/owner mismatch, disabled path, signature identity и attempt24.

Fake-time результаты, **не production SLA**:

- 100 ms/photo: девятое фото accepted за 0.9 s без нового ingress или scheduler.
- 5 s/photo: шесть за 30 s немедленным путём; без независимого wake остаток pending.
- Только в отдельном тесте внешнего recovery wake на 60 s завершает медленный burst
  на 75 s; сохранённую быструю очередь — на 60.9 s. Такой wake не включён в установку.

Падение процесса моделируется на границах durable операций; это не OS-kill тест.
Реальные private Dispatch/service access, D1, Telegram runtime execution limit,
cloud scheduler и задержка пробуждения dot этими тестами не измерены.

## Проверка в GitHub Actions

Workflow `.github/workflows/verify.yml` повторяет упаковку и полную проверку ZIP
на Ubuntu 24.04 с Node.js 24.19.0 и проверяет побайтную воспроизводимость.
Состояние удалённого запуска относится к точному коммиту и доступно во вкладке
Actions репозитория. В этой таблице выше приведены локальные результаты; наличие
workflow само по себе не означает успешный запуск. CI не публикует приложения.

## Вложения 10 МиБ

Новые тесты проверяют ровно 10 485 760 байт и превышение на один байт в metadata,
getFile, HTTP headers и фактически прочитанном потоке, неизвестную/chunked длину,
зависший transport, отказ отмены, совместимость старой v1-квитанции голосового
и ограниченный JSON/base64-конверт локального materializer. Нативный код не менялся.

Локальный собранный MCP Worker вернул два одновременных ответа с вложениями
по 10 МиБ: каждый JSON-конверт составил 13 981 715 байт. Это проверка локального
протокола; она **не доказывает** лимит ответа hosted Sites/коннектора или достаточность
памяти production isolate при параллельной обработке. Для действующей установки
нужна отдельная проверка через штатный подписанный путь.

Репозиторий включает [локальный CLI для офлайн-расшифровки](docs/ATTACHMENTS.md)
с пределом 1200 секунд декодированного аудио. Движок и модель распознавания
не входят в пакет; их доступность и работу нужно проверить в среде владельца.
Тесты используют синтетическое аудио и подмену движка: они проверяют декодирование,
интеграцию и ограничения CLI, но не качество распознавания.

## Status budgets and Receiver timing

[Проверка PR № 2](https://github.com/sernote/tg2dot/actions/runs/45526487956)
прошла обе сборки, валидацию и повторную упаковку, 146 тестов Receiver,
704 теста Sender и 9 тестов CLI диагностики. Из 18 Python-тестов 11 прошли,
7 были пропущены из-за отсутствия FFmpeg. Эти 7 тестов отдельно прошли локально
на том же коммите с FFmpeg 7.1.5. Это не проверка живой доставки или ASR-модели.

Status tests cover remaining budgets after slow calls/replays, expiry, legacy MCP
parity and bounded transport sanitization. The MCP-to-native path verifies direct
begin admission and rejection for invalid owner/signature/source, terminal or
uncertain outcomes, locks and an in-flight final. No guards are bypassed.

Receiver MCP tests verify reads during pending callback settlement, unchanged
state/receipts across repeated reads, and separate body-read, outer-owner lookup
and read-handler intervals with injected delays and a backwards wall clock.
Miniflare Worker/D1 tests check the numeric timing contract. Authentication,
input, storage and unavailable-read failures, and disabled choice, expose no new
metrics. Invalid clock samples do not break an otherwise authorized read.

The offline analyzer accepts old timing projections and the optional MCP block,
rejects payload fields, and distinguishes original reads from repeated reads.
These synthetic checks do not measure hosted dispatch latency or Telegram client
visibility. See [timing reference](docs/PRE-READ-DIAGNOSTICS.md) and
[status lifecycle](docs/STATUS-LIFECYCLE.md).
