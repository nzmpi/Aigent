// Final state of x402 authorizations and refunds (M7), decided only at the watcher's confirmed block and only once
// that block's timestamp is at or past valid_before: the token refuses the authorization in every later block, and
// the confirmed block's state is final as far as the watcher assumes (no reorg deeper than CONFIRMATIONS). A settle
// seen only at the head, or before valid_before, is never booked: a reorg could still remove it.
import { and, eq, inArray, lte, sql } from "drizzle-orm";
import type { Address, PublicClient } from "viem";
import {
    chainCursors,
    paymentRequests,
    x402Auths,
    x402Refunds,
} from "../db/schema.js";
import { USDC_3009_ABI } from "../x402.js";
import type { Database } from "./intake.js";
import { postLedger } from "./ledger.js";
import { CURSOR } from "./watcher.js";

export type At = { block: bigint; ts: bigint };
type Auth = typeof x402Auths.$inferSelect;
type Payment = typeof paymentRequests.$inferSelect;

/** The watcher's cursor block and its timestamp, or null before the first pass. */
export async function confirmedAt(
    db: Database,
    client: PublicClient,
): Promise<At | null> {
    const [c] = await db
        .select()
        .from(chainCursors)
        .where(eq(chainCursors.name, CURSOR));
    if (!c) return null;
    const b = await client.getBlock({ blockNumber: c.block });
    return { block: c.block, ts: b.timestamp };
}

export const authUsed = (
    client: PublicClient,
    usdc: string,
    from: string,
    nonce: string,
    blockNumber?: bigint,
) =>
    client.readContract({
        address: usdc as Address,
        abi: USDC_3009_ABI,
        functionName: "authorizationState",
        args: [from as Address, nonce as `0x${string}`],
        blockNumber,
    });

// Ledger (D8): the hot wallet paid the server. Once per nonce.
const bookSettle = (tx: Database, p: Payment, nonce: string) =>
    postLedger(tx, {
        type: "x402_settle",
        sourceKey: "x402:" + nonce,
        referenceType: "payment_request",
        referenceId: p.id,
        lines: [
            {
                account: "hot_wallet",
                accountId: p.accountId,
                token: p.token,
                direction: "credit",
                amount: BigInt(p.amount),
            },
            {
                account: "external",
                token: p.token,
                direction: "debit",
                amount: BigInt(p.amount),
            },
        ],
    });

/**
 * An open authorization of payment `p` (whose row the caller holds locked): settled (and booked) or expired once
 * final at `at`, else still open.
 */
export async function resolveAuth(
    tx: Database,
    client: PublicClient,
    p: Payment,
    a: Auth,
    at: At | null,
): Promise<Auth["status"]> {
    if (a.status !== "open" || !at || a.validBefore > at.ts) return a.status;
    const used = await authUsed(
        client,
        p.token,
        p.recipient,
        a.nonce,
        at.block,
    );
    const status = used ? "settled" : "expired";
    await tx
        .update(x402Auths)
        .set({ status, updatedAt: sql`now()` })
        .where(eq(x402Auths.id, a.id));
    if (used) await bookSettle(tx, p, a.nonce);
    return status;
}

/**
 * Watcher pass: finalizes open authorizations (books late settles) and open refunds whose valid_before the
 * confirmed block has reached. A refund that expired unused gives its payments back to pay_http.
 */
export async function sweepX402(db: Database, client: PublicClient) {
    const at = await confirmedAt(db, client);
    if (!at) return;
    const auths = await db
        .select({ id: x402Auths.id, paymentId: x402Auths.paymentId })
        .from(x402Auths)
        .where(
            and(
                eq(x402Auths.status, "open"),
                lte(x402Auths.validBefore, at.ts),
            ),
        );
    for (const { id, paymentId } of auths)
        await db.transaction(async (tx) => {
            // Same lock order as pay_http: the payment row, then its authorizations.
            const [p] = await tx
                .select()
                .from(paymentRequests)
                .where(eq(paymentRequests.id, paymentId))
                .for("update");
            const [a] = await tx
                .select()
                .from(x402Auths)
                .where(eq(x402Auths.id, id));
            await resolveAuth(tx, client, p, a, at);
        });
    const refunds = await db
        .select()
        .from(x402Refunds)
        .where(
            and(
                eq(x402Refunds.status, "open"),
                lte(x402Refunds.validBefore, at.ts),
            ),
        );
    for (const r of refunds) {
        const used = await authUsed(
            client,
            r.token,
            r.hotWallet,
            r.nonce,
            at.block,
        );
        await db.transaction(async (tx) => {
            const ps = await tx
                .select({ id: paymentRequests.id })
                .from(paymentRequests)
                .where(eq(paymentRequests.x402RefundId, r.id))
                .orderBy(paymentRequests.id)
                .for("update");
            await tx
                .update(x402Refunds)
                .set({
                    status: used ? "settled" : "expired",
                    updatedAt: sql`now()`,
                })
                .where(eq(x402Refunds.id, r.id));
            if (!used && ps.length)
                await tx
                    .update(paymentRequests)
                    .set({ x402RefundId: null, updatedAt: sql`now()` })
                    .where(
                        inArray(
                            paymentRequests.id,
                            ps.map((x) => x.id),
                        ),
                    );
        });
    }
}
