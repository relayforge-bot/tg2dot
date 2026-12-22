# tg2dot

<p>
  <a href="https://github.com/sernote/tg2dot/actions/workflows/verify.yml"><img src="https://github.com/sernote/tg2dot/actions/workflows/verify.yml/badge.svg?branch=main" alt="Verify tg2dot"></a>
  <img src="https://img.shields.io/badge/Node.js-24-32744b" alt="Node.js 24">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-276693" alt="MIT"></a>
</p>

<p>
  <a href="#setup">Setup</a> · <a href="#commands">Commands</a> · <a href="#capabilities">Capabilities</a> · <a href="#architecture">Architecture</a> · <a href="#local">Local demo</a> · <a href="SECURITY.md">Security</a>
</p>

Message your Telegram bot to keep talking to the same ChatGPT dot conversation. Send a ticket, set a topic brief like "Trip to Kazan", and ask when to leave — dot receives the message, brief, and attachment, and replies in the same topic.

Each Telegram topic keeps its own brief and delivery order while sharing one dot conversation.

<a id="setup"></a>
## Connect your dot

Paste this into the dot conversation that should receive Telegram messages:

```text
Install tg2dot from https://github.com/sernote/tg2dot following AGENTS.md.
Check prerequisites and resume an existing setup if appropriate.
Only ask me for the secret in Sites Settings, approvals, or a blocker.
```

1. **Bot token.** Your dot deploys a private Site with D1 and shares its project name and links to [BotFather](https://t.me/BotFather) and [Sites](https://chatgpt.com/sites). Add `TELEGRAM_BOT_TOKEN` under **Settings → Secrets**, and confirm that the Site may accept Telegram webhooks. Do not paste the token in chat.
2. **Start link.** Once the Site is public and the `telegram.message` subscription is active, dot sends you a private one-time link. The link is valid for 15 minutes. Tap **Start** in Telegram to pair your chat. Typing `/start` alone cannot pair your account. If the link expires or you lose it, ask Dot for a fresh link in the same conversation.
3. **First message.** Send anything to your bot whenever you are ready. Replies arrive in the same topic.

Requires Sites with D1 and Secrets, MCP Events in the target dot conversation, and an unused Telegram bot.

<a id="commands"></a>
## Commands

Wait at least 10 seconds between commands. You can also send `/status` as a regular Telegram reply. The bot returns the queue status in the same topic. Send all other commands as standalone messages. Forwarded messages and replies with selected quotes do not trigger commands.

| Command | Behavior |
|---|---|
| `/start` | Pairs your chat from a one-time link. After pairing, opens help |
| `/help` | Opens the help, queue, and topic menu (active for 15 minutes) |
| `/brief` | Shows the current topic brief. `/brief Trip to Kazan` sets it; `/brief -` clears it |
| `/status` | Shows queue counts across topics and time until the next retry |
| `/drain` | Retries delivery for up to three queued messages across topics, including failed heads |

`⚡` means the message is saved. `👀` means dot read it. Reactions are best effort. If a message stays queued after a transient outage, check `/status` and send `/drain`.

<a id="capabilities"></a>
## Capabilities and limits

| Area | Supported |
|---|---|
| Private chat & topics | One owner, one bot, one dot conversation. Each topic has its own queue and brief (up to 320 UTF-16 units) |
| Text & formatting | Plain replies (up to 4,000 UTF-16 units), one-time edit via `complete`, typing/draft indicators, and Bot API 10.3 rich messages (headings, lists, quotes, code, links, tables, details) |
| Incoming files | Photos, documents, voice messages, audio, video, and video notes up to 10 MiB each. Album reads return up to 10 accepted items |
| Outgoing files | Up to 1 MiB per file or full 2–10 file album. PNG, JPEG, and MP4 can be mixed; PDFs group separately; Ogg Opus sends individually. Captions up to 1,024 UTF-16 units |
| Approvals | Inline Approve / Decline buttons for a single described action (TTL 30 seconds to 15 minutes) |
| Notifications | Owner-approved messages to General or an open topic, keyed against duplicates |
| Local media helpers | Optional [Python scripts](scripts/media/) for offline transcription, voice/video preparation, and attachment extraction |

<a id="architecture"></a>
## How it works

```mermaid
sequenceDiagram
    participant T as Telegram
    participant S as ChatGPT Site (Worker + D1)
    participant D as ChatGPT dot
    T->>S: POST /webhook (verified secret header)
    S->>D: Signed MCP Event (telegram.message)
    D->>S: telegram_read_message (event_id)
    D->>S: telegram_reply / send_artifact (event_id)
    S->>T: Bot API response in original topic
```

The entire bridge runs inside a single ChatGPT Site in your own account using `TELEGRAM_BOT_TOKEN` from Sites Secrets — there is no external server or third-party relay. Tool calls reference messages by `event_id` rather than exposing `chat_id`, `thread_id`, or `file_id` directly.

<a id="local"></a>
## Run locally

Requires Node.js 24 and Python 3. No bot token or external network access is needed for the local demo or tests.

```sh
npm ci
npm run build
npm run demo
```

```text
1. Private Site pinned the owner (bind_owner). telegram.message subscription and webhook are active.
2. Owner tapped Start via the one-time link. Private chat is paired.
3. Command "/brief Trip to Kazan" saved the topic brief.
4. "Where should I start the walk?" — dot returned 503. Bridge retried with the same event_id and received 204.
5. telegram_read_message returned the question and topic brief. telegram_reply formatted the reply in bold — "Start at the Kazan Kremlin."
6. Repeated telegram_reply returned the cached sent result. Only one reply was sent to Telegram.
```

Full check suite:

```sh
npm run typecheck
npm run validate
npm test
python3 -m py_compile scripts/media/*.py
```

[Agent setup guide](AGENTS.md) · [Security](SECURITY.md) · [MIT License](LICENSE) · [Third-party notices](LICENSE-NOTICE.md)
