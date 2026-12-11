CREATE TABLE "relayer_txs" (
	"relayer" text NOT NULL,
	"nonce" bigint NOT NULL,
	"payment_id" uuid,
	"to" text NOT NULL,
	"data" text NOT NULL,
	"gas" bigint NOT NULL,
	"max_fee_per_gas" numeric(78, 0) NOT NULL,
	"max_priority_fee_per_gas" numeric(78, 0) NOT NULL,
	"hashes" text[] NOT NULL,
	"sent_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "relayer_txs_relayer_nonce_pk" PRIMARY KEY("relayer","nonce"),
	CONSTRAINT "relayer_txs_payment_id_unique" UNIQUE("payment_id")
);
--> statement-breakpoint
CREATE TABLE "relayers" (
	"address" text PRIMARY KEY NOT NULL,
	"next_nonce" bigint NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "relayer_txs" ADD CONSTRAINT "relayer_txs_payment_id_payment_requests_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payment_requests"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "relayer_txs_hashes_idx" ON "relayer_txs" USING gin ("hashes");