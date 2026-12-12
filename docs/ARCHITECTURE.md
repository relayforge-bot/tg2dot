# Архитектура и инварианты

Telegram Update → native handler → SQLite inbox → подписанный fixed Receiver relay → MCP event → тот же dot → чтение фактического сообщения → receipt-scoped Sender → native outbound → Telegram.

Sender Sites остаётся owner-private. Он проверяет authenticated owner и подписанные квитанции, допускает только фиксированные операции и destination binding. Management credential имеет широкие upstream-полномочия, но публичные tools не принимают произвольные код, SQL, module, URL или получателя. Не переносить management credential в Receiver/native source.

Receiver публичен только для машинного ingress после private bootstrap; читающие MCP tools требуют pinned authenticated owner. Ingress независимо проверяет HMAC, bot/chat/sender, cutoff и shape. Receiver хранит bounded metadata, а не неограниченную рекурсивную историю. Reply depth=1, entities имеют UTF-16 offsets; albums не собираются автоматически, edited updates не подписаны. Чтение metadata не равно чтению bytes.

Topic registry заполняется authenticated Telegram service events и узким lazy registration настоящего owner/private message_thread_id. Не создавать маршрут из цитаты/reply metadata. Не восстанавливать закрытые/удалённые темы автоматически. Topic names — только отображение, не граница безопасности или отдельная память.

Исходящие attempts обладают постоянным durable ownership. Таймаут не доказывает отмену вызова. Неопределённые операции остаются fenced; нельзя получить «повтор» новым request key или обходным legacy API. Completion разрешено только для собственного подтверждённого ответа, не для исходного вопроса.

Native `/manage/run` требует supplied module map; не полагаться на неявное исполнение опубликованного source. После cutover adapter получает bounded canonical project source внутренним read-only путём. Snapshot pins и optimistic expected revision не переписываются ради прохождения ошибки.

## Новая установка и апгрейд

Репозиторий содержит новый sanitized template lineage. Он сохраняет структуру и алгоритмы исходного кода, но fixed URL/IDs и source hashes отличаются. Конфигуратор предназначен только для новой установки. Никогда не применять его к чужой или уже работающей БД/native journal. Апгрейд существующей инсталляции должен иметь собственный reviewed migration и точное expected revision.

## Delivery state и восстановление

Fresh native prepare создаёт точные delivery/rejection sidecars вместе с рабочими schemas до единственного deploy. Они не переписывают inbox payload, counters, receipts, keys или topic binding. Scope: owner + bot/chat + topic; FIFO общей v1/v2 очереди сохраняет порядок известных записей. Terminal sidecars согласуются с исходной очередью, незавершённая голова блокирует область, а не все темы.

Один relay tick обрабатывает не более трёх голов областей; bootstrap ограничен десятью строками, lease — 60 секунд, backoff — 1–300 секунд, попыток не более 24. Ingress продолжает до трёх ticks в пределах 20-секундного admission budget. Независимого scheduled запуска в обычной установке нет: native контракт не содержит durable time-trigger. Pending после лимита/остановки может ждать следующего ingress или прямой команды владельца `/drain` для готовых pending. Необязательные внешние recovery-исходники выключены и отделены от основной установки; см. RECOVERY.md. При attempts=24 остаётся status-only reconcile, без новых sends.

Receiver хранит authenticated raw-hash provenance под существующим lease. Read-only delivery-status использует тот же derived relay key; запрос/ответ подписаны отдельными domain-separated HMAC, привязаны к nonce, immutable payload hash, relay version, update ID и freshness. Ответ ограничен статусом/reason/retry delay, без текста, receipts и ключей. Absent — снимок, не доказательство отсутствия in-flight эффекта. Ambiguous/unverifiable истории не получают новые доказательства задним числом.

Pause/resume сверяют fresh-profile revision/source hash и полную owner/bot/chat/sender/UX/relay привязку. Ни pause, ни resume не очищают очередь или неопределённый intent и не меняют подписку.

## Рабочие запросы

Native обрабатывает `/start`, `/help`, `/status`, `/drain` и `/brief` после проверки bot, владельца, chat и исходной темы. Вместе с первым сохранением входящего сообщения он пытается поставить ⚡. После получения события dot читает `read_bridge_message` на Receiver. Проверенные подписи связывают сообщение с владельцем и маршрутом. В `context.media_group_id` и `context.topic.topic_brief` передаются данные для группировки и отображения.

Sender принимает `telegram_send_artifact` и `telegram_request_approval` по квитанции. Для файла он резервирует попытку и отправляет проверенные байты в Telegram. Для подтверждения native связывает HMAC кнопки с действием, исходным сообщением и владельцем. Выбор и получение результата фиксируются отдельно, поэтому запоздалый или повторный callback не выдаёт повторного разрешения. Декларацию и точный текст действующей инструкции dot предоставляет MCP Resource своего Receiver.
