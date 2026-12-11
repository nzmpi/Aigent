CREATE TABLE "key_store" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"address" text NOT NULL,
	"salt" text NOT NULL,
	"iv" text NOT NULL,
	"auth_tag" text NOT NULL,
	"ciphertext" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "key_store_address_unique" UNIQUE("address"),
	CONSTRAINT "key_store_kind_chk" CHECK ("key_store"."kind" in ('session','relayer','hot_wallet'))
);
--> statement-breakpoint
CREATE INDEX "key_store_kind_idx" ON "key_store" USING btree ("kind");