# tg2dot · Your existing dot in Telegram

Send your bot a ticket and ask when to leave for the station. The dot conversation where you installed the bridge receives the question and the file. Its answer goes back to the original Telegram topic. Each topic has its own brief and delivery order. They share one dot conversation.

[Русский](../README.md) · [Setup](SETUP.md) · [Security](../SECURITY.md) · [Contributing](../CONTRIBUTING.md)

<picture>
  <source media="(max-width: 680px)" srcset="assets/conversation-mobile.svg">
  <img src="assets/conversation.svg" width="100%" alt="Offline demo in Russian. A train leaves at 18:40. The bridge checks delivery after a lost acknowledgement and replies once in the same topic.">
</picture>

## Try it offline

Download [demo.html](demo.html) and open it locally to try four interactive examples in Russian. To run the delivery code, use Node.js 24 in a clean checkout. No dependencies, bot or credentials are required.

```sh
git clone https://github.com/sernote/tg2dot.git
cd tg2dot
node tools/demo.mjs
```

The demo runs the native handler, Receiver, Telegram task and Sender with temporary SQLite databases. It simulates a lost acknowledgement and a Receiver restart. A signed status check resolves the event before the scripted reply. Network calls and the model are simulated.

## Install from one request

Paste this in the dot conversation that should receive Telegram messages.

```text
Install tg2dot from https://github.com/sernote/tg2dot following AGENTS.md.
Check prerequisites first. Use my bot and fresh resources.
Guide me through confirmations and verify one exchange with me in Telegram.
```

You need your own [BotFather](https://t.me/BotFather) bot, two new private Sites projects with D1, protected secret inputs, MCP Events and an empty Telegram Serverless project with tasks enabled in the same environment. Your dot can run `python3 tools/install.py status`, build the private Sender, verify your chat and prepare both Workers. The private Sender page shows the next step.

Keep Sender owner-private. Confirm chat ownership, opening Receiver's signed ingress and granting the broad management credential separately. Enter secrets only in protected settings. Verify a real reply in the original topic and a `sent` result. For existing installations, read [upgrade boundaries](UPGRADE.md) first.

## Using the bridge

Send standalone owner commands at least ten seconds apart. Forwarded messages, quotes and replies cannot operate the queue.

| Command | Result |
|---|---|
| `/start`, `/help` | Open the bot’s help, queue and topic panels for 15 minutes |
| `/brief`, `/brief text`, `/brief -` | Read, set or clear this topic’s brief |
| `/status` | Inspect the delivery queue across topics |
| `/drain` | Attempt up to three fresh eligible deliveries once |

⚡ means queued. 👀 indicates processing has begun. Reactions are best effort. One delayed Telegram task can check the queue after a failure. Follow-ups are bounded and use the same signed identity. Ambiguous outcomes stay fenced. No external scheduler is required.

Incoming photos, documents, audio, video and video notes are limited to 10 MiB each. Album reads return up to ten known items in message order. Voice transcription requires a local model and supports up to 20 minutes. Replies support formatted text, PDF, JPEG, PNG, Ogg Opus, MP4, photo/video albums and PDF albums. Files share one 1 MiB outgoing budget per receipt. [Media guide](ATTACHMENTS.md)

`receiver_status.callback_http` reports transport timing for successful samples in the latest 50 events. When both Telegram dates are known, `delivery_timing.elapsed_s` reports the interval between the question and a newly confirmed reply to one-second resolution. The private Sender page and `connector_status.reply_latency` summarize up to 50 confirmed replies, including files, with sample counts and nearest-rank p50/p95. Replays do not add another observation. These timings do not measure client visibility.

## Verify the source

Run `python3 tools/verify-release.py` before configuration. It compares two packages and tests both stages of a fresh synthetic installation. Use Python 3.9+, Node 24, npm, FFmpeg and ffprobe on Linux. npm may need registry access or a populated cache. The check does not deploy anything.

[MIT](../LICENSE) © 2026 sernote · [Third-party notices](../LICENSE-NOTICE.md)
