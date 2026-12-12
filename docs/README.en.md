# tg2dot · Your existing dot in Telegram

Send a photo, document, voice note or question to your personal bot. The dot conversation where you installed the bridge receives the event. Replies return to the original Telegram topic. Topics organize the chat and share the same dot context.

[Русский](../README.md) · [Setup](SETUP.md) · [Security](../SECURITY.md) · [Contributing](../CONTRIBUTING.md)

## Try it offline

Use Node.js 24 in a clean checkout. No npm install, bot or credentials required.

```sh
git clone https://github.com/sernote/tg2dot.git
cd tg2dot
node tools/demo.mjs
```

The demo runs the native handler, Receiver and Sender with local transports and temporary SQLite. It simulates a lost acknowledgement after delivery. The bridge reconciles the signed status after a restart, then sends one scripted reply in the original topic. Telegram, the model and external platform services are simulated. Console output and bot replies are in Russian.

## Install for one owner

You need a bot you own, a dot with MCP Events, two new Sites projects with D1, private MCP and protected settings, an empty Telegram Serverless project with management API access, Node.js 24 and Python 3. Availability depends on your account.

Give the repository to the dot conversation that should receive your messages. Ask it to follow [AGENTS.md](../AGENTS.md) at a fixed commit, check prerequisites, verify you as the bot’s private chat owner and create one persistent `telegram.message` subscription. Confirm chat ownership, signed machine ingress and the broad management token separately. Keep Sender private. Enter secrets only in protected settings. Verify a real question and reply in the same topic after deployment.

Already running a bridge? Review [upgrade boundaries](UPGRADE.md) first. Never run the fresh installer over a live database.

## Using the bridge

Send standalone owner commands at least ten seconds apart. Forwarded messages, quotes and replies cannot operate the queue.

| Command | Result |
|---|---|
| `/start`, `/help` | Show help |
| `/brief`, `/brief text`, `/brief -` | Read, set or clear this topic’s description |
| `/status` | Inspect the delivery queue across topics |
| `/drain` | Attempt up to three fresh eligible deliveries once |

⚡ means queued. 👀 indicates processing has begun. Reactions are best effort. Delivery status cannot tell you whether the task is finished. There is no scheduled retry in the default install. Ask dot to check an uncertain delivery before taking any further action.

Incoming files are limited to 10 MiB each. Voice transcription requires a local offline model and supports up to 20 minutes. Outgoing PDF, PNG and JPEG files are limited to 1 MiB. Groups and guest users are unsupported.

## Verify the source

Run `python3 tools/verify-release.py` before configuration. It compares two source builds and tests both components on a fresh synthetic install. npm may need registry access. The [technical guides](DEVELOPMENT.md) are in Russian.

[MIT](../LICENSE) © 2026 sernote · [Third-party notices](../LICENSE-NOTICE.md)
