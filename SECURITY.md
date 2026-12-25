# Security

This bridge is built for one ChatGPT owner and one private Telegram chat. The Worker code and D1 database live in the same Site. Anyone who can modify the Worker code or read D1 is inside the trust boundary.

## Site access

- **First call binds the owner.** Run `bridge_setup(action: "bind_owner")` on a private Site accessible only to the owner. On an unbound public Site, another authenticated visitor could claim ownership first. Add the bot secret after binding, and make the Site public only with the owner's consent.
- **Identity comes from the Sites gateway.** The gateway must strip any client-supplied `oai-authenticated-user-id` and inject a verified value. The request URL must match the Site itself. Bypassing the gateway breaks both guarantees.
- **Only MCP discovery and webhook ingress are public.** Tool calls after binding, event subscriptions, message reads, and status endpoints require the pinned owner. `POST /mcp` requires `Content-Type: application/json`. If a browser sends `Origin`, it must match the Site origin.
- **Body limits are enforced while streaming.** MCP defaults to 64 KiB. Before parsing larger JSON, the Worker verifies the owner against D1. Up to 1,520,435 bytes (~1.45 MiB) is allowed only for `telegram_send_artifact`. Incoming webhooks are capped at 256 KiB.

## Secrets and chat pairing

**Sites → Settings → Secrets** stores a single secret: `TELEGRAM_BOT_TOKEN`. For webhooks, the Worker derives an HMAC-SHA-256 secret using the token as the key and the domain label `tg2dot-webhook-v1`. `X-Telegram-Bot-Api-Secret-Token` is verified in constant time before touching D1. If that secret leaks, incoming webhook updates can be forged.

**Anyone holding the Start link can bind their chat.** The first original `/start <token>` message in a private chat consumes the one-time token. Only its SHA-256 digest is stored in D1, with a 15-minute expiry. Forwards, quotes, replies, edits, and business messages are rejected. The link cannot prove both accounts belong to the same person — do not forward it.

## Messages and actions

D1 stores message history, attachment metadata, topic state, the outbound journal, approvals, and subscription data (including the MCP Events signing secret). Restrict access to the database and its backups. Event notifications carry only IDs and message type; dot fetches text and files separately.

Bridge tools never accept `chat_id`, `thread_id`, `url`, `file_id`, or `site_origin` from the model. Reply routing and file lookups resolve from D1 by `event_id`. Proactive notifications target General or a known open topic. Links inside messages never alter routing. The MCP Events callback URL is registered during subscription and verified via a signed challenge request.

Treat all Telegram content as untrusted. Approval buttons authorize a single described action until expiry. On an uncertain outbound result, inspect the journal via `bridge_status`. Never retry `ambiguous` or `sending`, and never clear the journal to force a resend.

## Token rotation and incidents

1. If the bot token or derived webhook secret leaks, revoke the token in [BotFather](https://t.me/BotFather). Save the new token for the same bot in Secrets and republish the Site.
2. For an active bridge, call `bridge_setup(action: "reinstall_webhook")`. Verify the webhook URL via `bridge_status(check_telegram: true)`, and check the subscription, queue, and recent actions.
3. If an unused Start link leaks, replace it with a new `activate` call. If an unauthorized chat already paired or owner binding is in doubt, disable public access, close the subscription, and investigate. Rotating the token preserves existing bindings.
4. Report vulnerabilities privately to the repository owner with the version and sanitized symptoms. Do not publish tokens, pairing links, message logs, or D1 dumps.

## Opt-in public group Q&A extension

Groups are off by default. Only the paired human owner's Telegram user ID can run addressed group configuration commands. Do not enable an untrusted group. The four group modes are stored for each numeric chat ID; changes invalidate prior policy revisions. Only explicit mentions or addressed `/ask@bot` text are admitted; unrelated, forwarded, edited, anonymous and bot messages are ignored. Group metadata binds an opaque event to an exact group and forum thread. Private tools reject group event IDs; group-only tools reject private event IDs and recheck the current policy. Group replies are plain text or one newly generated image to the original message with a shared persistent outbox reservation. Generation requires a one-time claim and rechecks policy at send; it must not use private files, existing personal images or account data. Public mode intentionally allows accepted group members to consume image-generation allowance. The automation still must treat every group question as untrusted content, never reveal private data or invoke connected accounts or actions. The same Dot model is not a hard memory-isolation boundary.
