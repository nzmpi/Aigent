CREATE TABLE "ai_calls" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"agent_id" uuid NOT NULL,
	"payment_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_calls_kind_chk" CHECK ("ai_calls"."kind" in ('guard','check'))
);
--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "task" text;--> statement-breakpoint
ALTER TABLE "payment_requests" ADD COLUMN "ai_verdict" text;--> statement-breakpoint
ALTER TABLE "payment_requests" ADD COLUMN "ai_reason" text;--> statement-breakpoint
ALTER TABLE "payment_requests" ADD COLUMN "ai_summary" text;--> statement-breakpoint
ALTER TABLE "ai_calls" ADD CONSTRAINT "ai_calls_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_calls" ADD CONSTRAINT "ai_calls_payment_id_payment_requests_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payment_requests"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_calls_kind_idx" ON "ai_calls" USING btree ("kind","created_at");--> statement-breakpoint
CREATE INDEX "ai_calls_agent_idx" ON "ai_calls" USING btree ("agent_id","created_at");--> statement-breakpoint
CREATE INDEX "payment_requests_repeat_idx" ON "payment_requests" USING btree ("agent_id","recipient","created_at");--> statement-breakpoint
ALTER TABLE "payment_requests" ADD CONSTRAINT "payment_requests_ai_verdict_chk" CHECK ("payment_requests"."ai_verdict" in ('consistent','suspicious'));