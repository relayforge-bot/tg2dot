# tg2dot v2

Message your Telegram bot to continue the conversation with the same dot in ChatGPT. For example, set a topic brief like "Trip to Kazan", send a ticket, and ask when to leave. Your dot receives the question, the topic brief, and the attachment, and replies in the same topic.

The bridge runs on a single ChatGPT Site — one Cloudflare Worker, one D1 database, and one secret (`TELEGRAM_BOT_TOKEN`). There are zero runtime dependencies. v2 is ~2,100 lines of strict TypeScript, down from ~9,500 lines and 3–4 runtimes in v1.

## Setup in two messages to dot

1. In the target dot conversation, write: "Install tg2dot from https://github.com/sernote/tg2dot on branch `v2` following [AGENTS.md](AGENTS.md)." Your dot will deploy a private Site with D1 and pin it to your account.
2. Get a bot token from [BotFather](https://t.me/BotFather). Open [Sites](https://chatgpt.com/sites) → the project created by dot → **Settings → Secrets**. Add `TELEGRAM_BOT_TOKEN`. Tell dot: "Token added. You may make the Site public for Telegram and connect the bot." Do not paste the token in chat.
3. Your dot will republish the Site, switch its audience to public, subscribe to `telegram.message` via MCP Events, and configure the webhook. Open the private link from dot and tap **Start** in Telegram. The link expires in 15 minutes and binds your chat immediately.

Setup requires Sites with D1 and Secrets, MCP Events in this conversation, and an unused bot. Approve platform prompts as they appear. See [SECURITY.md](SECURITY.md) for the threat model and incident response.

## Telegram commands

Send commands as standalone messages at least 10 seconds apart.

| Command | Behavior |
|---|---|
| `/start` | Binds the chat via a one-time link. After binding, opens help |
| `/help` | Shows commands and inline menu buttons |
| `/brief` | Shows the topic brief. `/brief Trip to Kazan` saves it for future messages; `/brief -` clears it |
| `/status` | Shows queue status across topics and time until the next retry |
| `/drain` | Retries delivery for up to three ready messages across topics, including failed heads |

`⚡` means the bridge saved the message. `👀` means dot read it. Reactions may be unavailable in some clients.

## Capabilities and limits

| Area | Supported in v2 |
|---|---|
| Private chat & topics | One owner, one bot, one dot conversation. Each topic has its own queue and a brief up to 320 UTF-16 units |
| Text | Plain replies up to 4,000 UTF-16 units, one-time refinement via edit, typing indicator, and drafts |
| Formatting | Bot API 10.3 rich messages — headings, lists, quotes, code, links, tables, and collapsible details |
| Incoming files | Up to 10 MiB per file. Photos, documents, voice messages, audio, video, and video notes. Albums expose up to 10 accepted items |
| Outgoing files | Up to 1 MiB per file or full 2–10 file album. PNG, JPEG, and MP4 can be mixed; PDFs group separately; Ogg Opus sends individually. Captions up to 1,024 UTF-16 units |
| Approvals | One decision for a described action. Buttons expire after 30 seconds to 15 minutes |
| Notifications | Owner-approved notifications to an open topic, with duplicate protection |
| Local media helpers | [Python scripts](scripts/media/) for offline speech-to-text, voice prep, video prep, and attachment extraction. Run separately with local tools and models |

v2 keeps the user-facing workflows of v1 while simplifying delivery recovery. Instead of Telegram Serverless background tasks, it uses Telegram webhook retries and opportunistic draining on authenticated dot calls. If a message stays queued, check `/status` and send `/drain`. Ambiguous outbound sends remain fenced against automatic retry.

## Local verification

Requires Node.js 24 and Python 3. Run from the repository root:

```sh
npm ci
npm run typecheck
npm run build
npm run validate
npm test
npm run demo
python3 -m py_compile scripts/media/*.py
```

The demo runs the compiled Worker in Miniflare with a local D1 database. Telegram and the dot event receiver are mocked locally. After installing dependencies, no network access or tokens are needed. The demo verifies pairing, topic briefs, retry after HTTP 503, and duplicate-reply suppression.
