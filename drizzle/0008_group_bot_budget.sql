ALTER TABLE group_policies ADD COLUMN bot_remaining INTEGER NOT NULL DEFAULT 0 CHECK(bot_remaining BETWEEN 0 AND 999);
--> statement-breakpoint
ALTER TABLE group_policies ADD COLUMN bot_epoch INTEGER NOT NULL DEFAULT 0 CHECK(bot_epoch >= 0);
--> statement-breakpoint
ALTER TABLE group_questions ADD COLUMN bot_epoch INTEGER NOT NULL DEFAULT 0 CHECK(bot_epoch >= 0);
--> statement-breakpoint
ALTER TABLE group_policies ADD COLUMN stop_since INTEGER NOT NULL DEFAULT 0 CHECK(stop_since >= 0);
--> statement-breakpoint
CREATE TRIGGER group_bot_budget_debit AFTER INSERT ON group_questions
WHEN NEW.bot_epoch > 0
BEGIN
  UPDATE group_policies SET bot_remaining=bot_remaining-1
  WHERE chat_id=NEW.chat_id AND revision=NEW.policy_revision
    AND mode!='off' AND bot_epoch=NEW.bot_epoch AND bot_remaining>0;
  SELECT CASE WHEN changes()!=1 THEN RAISE(ABORT,'bot_budget_exhausted') END;
END;
