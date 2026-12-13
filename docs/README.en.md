# tg2dot · Your existing dot in Telegram

Send your bot a ticket and ask when to leave for the station. The dot conversation where you installed the bridge receives the question and the file. Its answer goes back to the original Telegram topic. Each topic has its own brief and delivery order. They share one dot conversation.

[Русский](../README.md) · [Release v1](https://github.com/sernote/tg2dot/releases/tag/v1) · [Setup](SETUP.md) · [Security](../SECURITY.md) · [Contributing](../CONTRIBUTING.md)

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
Install tg2dot from https://github.com/sernote/tg2dot at tag v1 following AGENTS.md.
Check prerequisites and resume an existing setup if appropriate.
Only ask for secrets in protected settings, confirmations or a blocker.
Verify the connection without a test conversation.
```

Your dot needs MCP Events, two private Sites with D1 and an empty Telegram Serverless project with tasks. It checks the existing connection first. For a fresh setup, it sends you the exact Sender project name and links to [BotFather](https://t.me/BotFather) and [Sites](https://chatgpt.com/sites). Enter both keys in protected settings only. The management credential can deploy code and change Serverless settings. Agree to that access explicitly.

Open the private link from your dot, tap **Start** in Telegram within 15 minutes and confirm ownership in the original dot conversation. Confirm that no other app consumes updates. Separately approve Receiver's signed public ingress. Keep Sender private. Your dot uses the existing Sender connection throughout. It checks live infrastructure without sending a test message. Your first regular reply provides the delivery confirmation.

If 1.0.0 stopped at `Unknown tool` or an OAuth error, [resume the existing installation](UPGRADE.md#resume-100). You can keep the bot, bindings, secrets and subscription.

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
