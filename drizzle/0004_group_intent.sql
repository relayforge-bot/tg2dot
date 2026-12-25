ALTER TABLE group_policies ADD COLUMN intent_mode TEXT NOT NULL DEFAULT 'off' CHECK(intent_mode IN ('off','on','test'));
--> statement-breakpoint
ALTER TABLE group_policies ADD COLUMN intent_since INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE group_questions ADD COLUMN intent_since INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE group_history ADD COLUMN is_bot INTEGER NOT NULL DEFAULT 0 CHECK(is_bot IN (0,1));
--> statement-breakpoint
CREATE TABLE decision_attempts (
 chat_id INTEGER NOT NULL,
 message_id INTEGER NOT NULL,
 revision INTEGER NOT NULL,
 intent_since INTEGER NOT NULL,
 context_n INTEGER NOT NULL,
 context_since INTEGER NOT NULL,
 result TEXT NOT NULL DEFAULT 'pending' CHECK(result IN ('pending','reply','ignore')),
 PRIMARY KEY(chat_id,message_id)
);
--> statement-breakpoint
CREATE TABLE decision_health (
 id INTEGER PRIMARY KEY CHECK(id=1),
 consecutive_failures INTEGER NOT NULL DEFAULT 0,
 successful_jobs INTEGER NOT NULL DEFAULT 0,
 failed_jobs INTEGER NOT NULL DEFAULT 0,
 failure_epoch INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE decision_provider_health (
 provider TEXT PRIMARY KEY NOT NULL,
 critical_error TEXT,
 error_epoch INTEGER NOT NULL DEFAULT 0
);
