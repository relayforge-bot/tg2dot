CREATE TABLE installation (
  id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
  owner_user_id TEXT,
  owner_bound_at INTEGER,
  bot_id INTEGER,
  bot_username TEXT,
  owner_chat_id INTEGER,
  paired_at INTEGER,
  pairing_update_id INTEGER,
  pairing_token_hash TEXT,
  pairing_expires_at INTEGER,
  site_origin TEXT,
  webhook_active INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'unbound' CHECK (state IN ('unbound','bound_private','activating','awaiting_start','active')),
  last_command_at INTEGER,
  last_command_update_id INTEGER,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE subscription (
  id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
  sub_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  url TEXT NOT NULL,
  secret TEXT NOT NULL,
  previous_secret TEXT,
  previous_until INTEGER,
  state TEXT NOT NULL CHECK (state IN ('active','closed')),
  expires_at INTEGER NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE topics (
  topic_key TEXT PRIMARY KEY NOT NULL,
  thread_id INTEGER,
  name TEXT,
  brief TEXT,
  is_closed INTEGER NOT NULL DEFAULT 0,
  lifecycle_message_id INTEGER NOT NULL DEFAULT 0,
  display_message_id INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE messages (
  event_id TEXT PRIMARY KEY NOT NULL,
  update_id INTEGER NOT NULL UNIQUE,
  message_id INTEGER NOT NULL,
  topic_key TEXT NOT NULL,
  thread_id INTEGER,
  media_group_id TEXT,
  message_type TEXT NOT NULL,
  message_date INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  text TEXT,
  caption TEXT,
  reply_to_json TEXT,
  attachments_json TEXT,
  topic_name_snapshot TEXT,
  topic_brief_snapshot TEXT,
  delivery_state TEXT NOT NULL DEFAULT 'pending' CHECK (delivery_state IN ('pending','delivering','delivered','failed')),
  delivery_attempts INTEGER NOT NULL DEFAULT 0,
  delivery_claim_holder TEXT,
  delivery_claim_until INTEGER,
  next_attempt_at INTEGER,
  last_error TEXT,
  read_at INTEGER,
  progress_json TEXT
);
--> statement-breakpoint
CREATE TABLE outbox (
  op_key TEXT PRIMARY KEY NOT NULL,
  event_id TEXT,
  kind TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('sending','sent','rejected','ambiguous')),
  telegram_message_id INTEGER,
  reply_elapsed_s INTEGER,
  error_code TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE approvals (
  approval_id TEXT PRIMARY KEY NOT NULL,
  event_id TEXT NOT NULL,
  nonce TEXT NOT NULL UNIQUE,
  action_hash TEXT NOT NULL,
  description TEXT NOT NULL,
  topic_key TEXT NOT NULL,
  thread_id INTEGER,
  prompt_message_id INTEGER,
  status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','consumed','expired')),
  expires_at INTEGER NOT NULL,
  decided_at INTEGER,
  consumed_at INTEGER,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_messages_topic_fifo ON messages (topic_key, delivery_state, update_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_messages_album ON messages (media_group_id, message_id) WHERE media_group_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_approvals_event_status ON approvals (event_id, status);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_outbox_event ON outbox (event_id) WHERE event_id IS NOT NULL;
