CREATE TABLE group_policies (
  chat_id INTEGER PRIMARY KEY NOT NULL CHECK(chat_id < 0),
  mode TEXT NOT NULL DEFAULT 'off' CHECK(mode IN ('off','owner','allowlist','public')),
  allowlist_json TEXT NOT NULL DEFAULT '[]',
  revision INTEGER NOT NULL DEFAULT 1,
  last_command_message_id INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE group_questions (
  event_id TEXT PRIMARY KEY NOT NULL REFERENCES messages(event_id) ON DELETE CASCADE,
  chat_id INTEGER NOT NULL REFERENCES group_policies(chat_id) ON DELETE CASCADE,
  sender_id INTEGER NOT NULL CHECK(sender_id > 0),
  policy_revision INTEGER NOT NULL
);
