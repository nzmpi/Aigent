CREATE TABLE "x402_auths" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"payment_id" uuid NOT NULL,
	"nonce" text NOT NULL,
	"valid_before" bigint NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "x402_auths_nonce_unique" UNIQUE("nonce"),
	CONSTRAINT "x402_auths_status_chk" CHECK ("x402_auths"."status" in ('open','void','expired','settled'))
);
--> statement-breakpoint
CREATE TABLE "x402_refunds" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"hot_wallet" text NOT NULL,
	"token" text NOT NULL,
	"amount" numeric(78, 0) NOT NULL,
	"nonce" text NOT NULL,
	"valid_before" bigint NOT NULL,
	"signature" text NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "x402_refunds_nonce_unique" UNIQUE("nonce"),
	CONSTRAINT "x402_refunds_amount_pos" CHECK ("x402_refunds"."amount" > 0),
	CONSTRAINT "x402_refunds_status_chk" CHECK ("x402_refunds"."status" in ('open','settled','expired'))
);
--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "hot_wallet" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "x402_max_price" numeric(78, 0) DEFAULT '1000000' NOT NULL;--> statement-breakpoint
ALTER TABLE "payment_requests" ADD COLUMN "x402_pay_to" text;--> statement-breakpoint
ALTER TABLE "payment_requests" ADD COLUMN "x402_url" text;--> statement-breakpoint
ALTER TABLE "payment_requests" ADD COLUMN "x402_refund_id" uuid;--> statement-breakpoint
ALTER TABLE "x402_auths" ADD CONSTRAINT "x402_auths_payment_id_payment_requests_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payment_requests"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "x402_refunds" ADD CONSTRAINT "x402_refunds_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "x402_auths_payment_idx" ON "x402_auths" USING btree ("payment_id");--> statement-breakpoint
ALTER TABLE "payment_requests" ADD CONSTRAINT "payment_requests_x402_refund_id_x402_refunds_id_fk" FOREIGN KEY ("x402_refund_id") REFERENCES "public"."x402_refunds"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_hot_wallet_unique" UNIQUE("hot_wallet");--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_x402_max_price_nonneg" CHECK ("agents"."x402_max_price" >= 0);--> statement-breakpoint
ALTER TABLE "payment_requests" ADD CONSTRAINT "payment_requests_x402_chk" CHECK (("payment_requests"."x402_pay_to" is null) = ("payment_requests"."x402_url" is null));