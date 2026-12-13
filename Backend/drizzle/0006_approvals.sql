ALTER TABLE "agents" ADD COLUMN "approval_ttl_seconds" integer DEFAULT 900 NOT NULL;--> statement-breakpoint
ALTER TABLE "payment_requests" ADD COLUMN "approval_deadline" bigint;--> statement-breakpoint
ALTER TABLE "payment_requests" ADD COLUMN "approval_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "payment_requests" ADD COLUMN "owner_sig" text;--> statement-breakpoint
-- Requests from before this version have no stored intent, so nobody can approve them.
UPDATE "payment_requests" SET "state" = 'expired', "updated_at" = now() WHERE "state" = 'awaiting_approval';--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_approval_ttl_pos" CHECK ("agents"."approval_ttl_seconds" > 0);--> statement-breakpoint
ALTER TABLE "payment_requests" ADD CONSTRAINT "payment_requests_approval_chk" CHECK (("payment_requests"."state" <> 'awaiting_approval' and "payment_requests"."owner_sig" is null) or ("payment_requests"."approval_deadline" is not null and "payment_requests"."approval_expires_at" is not null));