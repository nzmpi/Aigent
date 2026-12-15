-- Keeps the first row per payment and kind: duplicates exist only where replays ran a second check before this.
DELETE FROM "ai_calls" a USING "ai_calls" b WHERE a."payment_id" = b."payment_id" AND a."kind" = b."kind" AND (a."created_at", a."id") > (b."created_at", b."id");--> statement-breakpoint
CREATE UNIQUE INDEX "ai_calls_payment_kind_unique" ON "ai_calls" USING btree ("payment_id","kind");
