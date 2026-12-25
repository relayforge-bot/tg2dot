ALTER TABLE group_policies ADD COLUMN context_n INTEGER NOT NULL DEFAULT 0 CHECK(context_n BETWEEN 0 AND 999);
--> statement-breakpoint
ALTER TABLE group_policies ADD COLUMN context_since INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE TABLE group_history (
 chat_id INTEGER NOT NULL REFERENCES group_policies(chat_id) ON DELETE CASCADE,
 thread_id INTEGER NOT NULL DEFAULT 0,
 message_id INTEGER NOT NULL,
 sender_id INTEGER NOT NULL,
 message_date INTEGER NOT NULL,
 text TEXT NOT NULL,
 summary TEXT,
 summary_claimed_at INTEGER,
 PRIMARY KEY(chat_id,message_id)
);
--> statement-breakpoint
CREATE INDEX idx_group_history_topic ON group_history(chat_id,thread_id,message_id);
--> statement-breakpoint
CREATE TABLE nim_health (
 id INTEGER PRIMARY KEY CHECK(id=1),
 consecutive_failures INTEGER NOT NULL DEFAULT 0,
 successful_jobs INTEGER NOT NULL DEFAULT 0,
 failed_jobs INTEGER NOT NULL DEFAULT 0,
 last_failure_at INTEGER,
 last_success_at INTEGER
);
