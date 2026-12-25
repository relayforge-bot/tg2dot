CREATE TABLE group_onboarding (
 chat_id INTEGER PRIMARY KEY NOT NULL,
 join_date INTEGER NOT NULL DEFAULT 0,
 join_update_id INTEGER NOT NULL DEFAULT -1,
 notice_sent INTEGER NOT NULL DEFAULT 0 CHECK(notice_sent IN (0,1))
);
--> statement-breakpoint
INSERT INTO group_onboarding(chat_id,notice_sent)
 SELECT chat_id,1 FROM group_policies WHERE mode!='off' OR intent_since>0 OR context_since>0;
