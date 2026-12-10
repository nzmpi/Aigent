ALTER TABLE "ledger_transactions" ADD COLUMN "source_key" text;--> statement-breakpoint
ALTER TABLE "ledger_transactions" ADD CONSTRAINT "ledger_transactions_source_key_unique" UNIQUE("source_key");