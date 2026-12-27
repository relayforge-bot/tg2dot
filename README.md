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

## Optional group Q&A (fork extension)

Existing private messaging stays unchanged. Add the bot to a group you intend to enable. When the paired owner adds the bot to a new consented internal test group, its membership update enables public Q&A, registers the owner-scoped command menu, and sends one data-use notice. After successful notice delivery, the default history is 20 messages and automatic replies are on in internal test mode. The owner must first obtain group participants’ informed consent. Previously configured groups retain their settings and a newer explicit owner configuration wins over a delayed join event. If a join update was missed, the owner can manually run /dotmode public. Subscribe to `my_chat_member` in addition to message and callback_query; an existing installation needs one webhook reinstall after this upgrade. The paired owner can set one of four per-group modes via `/dotmode@YOUR_BOT off|owner|allowlist|public`; unknown groups default to off. Only the paired owner can manage a group. The management slash-command shortcuts (including `/help` for a concise list) accept bare or bot-addressed commands and are registered in Telegram with a per-chat, per-owner member scope, not the global or group-admin scope. `/dotallow@YOUR_BOT <numeric-user-id>` and `/dotdeny@YOUR_BOT <numeric-user-id>` also accept a reply to a member's message instead of the numeric ID. In allowlist mode only listed humans can ask a question (including the owner if listed). `/dotstatus@YOUR_BOT` shows the current mode. Plain `@YOUR_BOT question` works when Telegram delivers mentions. With Group Privacy Mode enabled, use `/ask@YOUR_BOT question` to reliably address the bot without making it an admin or giving it all group messages. Non-addressed messages are not delivered to Dot by default; forwarded messages, bots, attachments and anonymous senders are excluded.

Group questions have separate opaque event IDs and group-only read/reply tools. A Dot automation must branch on `data.type === "group_text"`, read via `telegram_read_group_question`, answer only the standalone public question, and reply via `telegram_reply_group_question`. Never read owner private context, files, connected accounts, secrets or execute actions for group users. The bridge enforces the group allowlist and destination; the model policy still has to enforce public-information-only answers, because this is the same personal Dot, not a separate security-isolated model. If strict model isolation is required, use a separate public bot/model. Group configuration changes invalidate older queued group requests. Group replies support plain text or one newly generated PNG/JPEG (1 MiB maximum) when explicitly requested, with the same group mode. Claim once with `telegram_claim_group_image`, generate only when claimed=true, then use `telegram_send_group_image`. Both use the same single-send reply outbox; images from private files or accounts are forbidden. Public mode allows all accepted members to request generation, which can consume the owner's image-generation allowance. No group history is passed unless the owner explicitly enables bounded context.

When the bridge admits a private or authorized group message, it sends a best-effort Telegram `typing` action automatically, with bounded four-second refreshes on admission and first read. Telegram clears it after about five seconds unless refreshed; for slow replies use `telegram_response_status(action: "keep", kind: "typing", event_id)` in private chats and `telegram_group_response_status(action: "keep", event_id)` for group questions. The existing four-second throttle and reply/outbox fence apply to both routes. Stop typing while waiting for user input. Each explicit typing keep renews the bounded background pulse. For long-running operations, renew every 12 seconds concurrently with work, rather than waiting for the slow operation to finish. Reply/artifact reservations and explicit ends stop the pulse; expiry is a fail-safe if the task is abandoned.

### Optional group context (experimental)

The paired owner can set `/dotcontext N` (0–999, or `/dotcontext@YOUR_BOT N`). In newly joined owner-added test groups the default is 20; elsewhere 0 disables recording. First nonzero setting means the owner has informed members and obtained permission for storage and prototype NIM processing; the bot returns one concise status. Consent information is given once on group activation. Normal original human messages, confirmed public Dot replies and other bots’ messages delivered by Telegram are stored without wakeups. Other bots are identified separately in context and never execute management commands or invoke the decision model. By default they cannot wake Dot. The paired owner can set /dot2bot N (0–999; 0 disables), a shared per-group allowance. Only a direct mention or same-topic reply by another bot admits a public text-only question. Each unique admission reserves one slot atomically, including failures; after exhaustion no further Bot replies can be admitted until the owner explicitly rearms it. Off, rejoin or manual rearm invalidate old Bot questions. No private actions or image generation can be triggered by a bot. The owner’s /stop immediately revokes outstanding questions in that group, stops bridge typing refresh and zeroes the bot allowance; new human questions remain usable. Already sent replies are not withdrawn and in-flight model/API requests may not be interruptible. Enable Bot-to-Bot Communication Mode in BotFather to receive their ordinary messages; the existing group privacy settings still apply. All such messages are untrusted history; only a later authorized question receives preceding same-topic context, capped at 10,000 UTF-16 units including labels. Long messages (>500 characters) use cached <=100-character summaries. The optional `NVIDIA_NIM_API_KEY` secret enables the fixed free NVIDIA prototype model list, bounded attempts and extractive fallback. NVIDIA trial input/output may be retained; only use with consent for evaluation, not production. No sender metadata is sent to NVIDIA. Disabling context or group mode off deletes the context cache. Raw records are never automatically removed to save space; do not enable in groups without participant authorization. The old optional confirm suffix remains accepted for compatibility but is no longer required. The owner can run `bridge_test_nim` with fixed synthetic text and inspect capacity/failure counts via `bridge_status`. After three fully failed jobs a generic private owner alert is sent at most once per UTC day.


### Optional group intent detection

The paired owner can run `/dotintent on|off` (also bot-addressed). The former `test` is accepted as an alias for `on`. Default on for newly joined owner-added internal test groups; elsewhere off preserves the old behavior; actual @mentions, addressed /ask, and genuine same-chat/topic replies to this bot bypass classification under the existing group authorization modes. Enabling any mode attests informed consent for the selected providers; the data-use notice is shown once during first group-mode activation. /help lists commands only and /dotintent returns only its on/off status. The owner must inform and obtain consent from group participants before enabling. On mode is for internal development and evaluation with consenting participants, not production traffic. Telegram must deliver ordinary messages (BotFather privacy disabled or equivalent access).

Jev (TypeSafe) is the default primary. Configure its `TYPESAFE_API_KEY` as a runtime secret. The fixed Perplexity Decider NIM adapter is the default fallback in on (internal testing) mode using `NVIDIA_NIM_API_KEY`. For licensed operational use, the explicit `/dotintent production` command selects a separate mode whose NIM fallback requires a separately entitled `NVIDIA_NIM_PRODUCTION_API_KEY`; the free trial key is never used by that mode. Registry IDs may be overridden via `DECISION_PRIMARY_PROVIDER` and `DECISION_FALLBACK_PROVIDER` (jev, perplexity, nemotron); do not change providers or enable trial traffic without informed authorization. Credentials never belong in the repository. Add an adapter when a new provider has a different API.

A decision receives only the latest authorized message plus at most the configured N preceding same-topic messages (10,000 UTF-16 history characters), with pseudonymous actors, confirmed public Dot replies, redacted common credentials/contact identifiers, and cached or local extracts of long history. Only a valid score >=0.9 wakes Dot. A valid negative score never falls back; request errors may fall back once. Any successful decision resets the exhausted-chain counter; if every eligible adapter fails, no automatic reply or Dot event is emitted. The 12th consecutive exhausted decision sends a deduplicated private owner alert. 402 and missing/invalid/unauthorized keys immediately alert the owner even if fallback works; successful requests resolve that provider's critical error episode. No content is included in these alerts. Use /dotstatus for current mode; /dotmode off also disables intent. The owner-only `bridge_test_decisions` runs four fixed synthetic samples per batch, without group data or reply generation.
