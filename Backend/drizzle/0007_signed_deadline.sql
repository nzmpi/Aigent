ALTER TABLE "payment_requests" ADD COLUMN "signed_deadline" bigint;--> statement-breakpoint
-- Payments already signed: the deadline is word 6 of the calldata, the same in every fee bump. Its last 8 bytes hold it.
UPDATE "payment_requests" p SET "signed_deadline" = ('x' || substr(t."data", 379, 16))::bit(64)::bigint FROM "relayer_txs" t WHERE t."payment_id" = p."id";
