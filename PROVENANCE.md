# Происхождение исходников

Текущая версия включает новые обработчики меню, вложений и фонового восстановления. Точный состав и хеш исходного шаблона отмечены в [манифесте](sender/serverless/reviewed/current.json). Локальные результаты для этой версии собраны в [VALIDATION.md](VALIDATION.md).

## Основа проекта

Дата выпуска: 31 октября 2026. Основа переносимого starter: 26 октября 2026. Основа — рабочая совместная реализация Telegram Sender/Receiver/native runtime, экспортированная в очищенный starter. Lite — отдельная локальная переработка для **новых** установок, не production snapshot и не upgrade существующей системы.

Включены исправления bounded long-text, ordered delivery, signed status reconciliation и rejection notices. Fresh-only подготовка sidecars адаптирована к новой установке с UX OFF, а не копирует историческую production migration.

Сохранена текущая логика owner message/topics/attachments/rich/progress/proactive notifications. Удалены frontend framework/UI, исторические native snapshots и upgrader, публичные experiments/choice tools. Native sources устанавливаются сразу текущим набором в пустой проект; это новая lineage `telegram-dot-workflow-v3`, revision1.

Owner/bot/site IDs и адреса заменены шаблонами. Конфигуратор пересчитывает reviewed source digest только при первом local setup. Новый digest никогда не подставляется в существующий production journal.

Не включены приватная переписка, внутренние инструкции/память ассистента, секреты, реальные authorizations, runtime DB, receipts, rawlogs, .git и node_modules. Значения credentials в тестах — синтетические fixtures. Для новой установки использовать чистый checkout репозитория, не настроенную копию.

Проект лицензирован по MIT, Copyright (c) 2026 sernote; см. LICENSE. Зависимости остаются под своими лицензиями и сохраняют сторонние notices; см. LICENSE-NOTICE.md. Получение исходников не развёртывает их в аккаунте получателя, не изменяет действующие установки и не переносит их полномочия.

## Историческая сверка исходного набора

Независимый review сопоставил исходные 22 native-модуля с проверенным исходным
набором действующего моста. Его digest совпал с предоставленным подтверждением
развёрнутого native source. В переносимом наборе намеренно отличаются только
санитизированный Receiver origin и fresh-only preparation sidecars. Здесь своя
lineage и свои pins; история апгрейдов чужой установки не переносится.

Также перенесены ранее отсутствовавшие exact-holder acquisition cleanup и
receipt-scoped read-only status (router/adapter обходят setup и reconcile).
Проверены исходные regression-сценарии в новой message-only lineage. Полное
развёрнутое дерево Sender/Receiver отдельно не выгружалось: сверка этих компонентов
выполнена с подготовленными проверенными исходниками, публикация которых была
подтверждена владельцем исходной установки. Это не свидетельство публикации
или доступности функций у получателя.
