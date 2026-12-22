// Owner refund of an agent's leftover x402 top-ups (M7): top-ups that reached the hot wallet but were never paid
// to a server (refused re-quote, server gone). Run only from the local script (approval-settings), never by an
// agent or an endpoint.
//
// Gas: the hot wallet holds no ETH. It signs an EIP-3009 transfer of the leftover to the account, and the
// executor sends it from a relayer (job x402_refund), so the relayer nonce is assigned in the executor's claim
// transaction like every other relayer tx, and tendRelayers resends or bumps it. The relayer pool already pays the
// gas of every pay(); this is one more tx of the same kind.
//
// Booking: the watcher books the confirmed Transfer hot wallet -> account (hot_wallet_refund). The payments it
// covers get x402_refund_id, so pay_http never finishes them; if the refund expires unused, the x402 sweep clears
// it and they can be finished or refunded again.
import { randomBytes } from "node:crypto";
import { and, asc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { erc20Abi, type Address, type PublicClient } from "viem";
import {
    accounts,
    agents,
    jobs,
    paymentRequests,
    x402Auths,
    x402Refunds,
} from "../db/schema.js";
import { authTypedData } from "../x402.js";
import type { Database } from "./intake.js";
import { loadAccount } from "./keystore.js";
import { authUsed, sweepX402 } from "./x402Final.js";

export const X402_REFUND = "x402_refund";

export interface RefundOpts {
    usdc: string;
    chainId: number;
    // Life of the signed refund; the executor resends it until then.
    validSeconds?: number;
    pw?: string;
}

export type RefundResult = {
    account: string;
    amount: bigint;
    // Left in the hot wallet: payments with an authorization that may still be settled.
    kept: bigint;
    refundId?: string;
};

export async function refundHotWallet(
    db: Database,
    client: PublicClient,
    o: RefundOpts,
    agentId: string, // agents.id
): Promise<RefundResult[]> {
    const usdc = o.usdc.toLowerCase();
    const [agent] = await db
        .select({ hot: agents.hotWallet })
        .from(agents)
        .where(eq(agents.id, agentId));
    if (!agent?.hot) throw new Error("refund: the agent has no hot wallet");
    const hot = agent.hot;
    // Settles and refunds that became final are booked first.
    await sweepX402(db, client);
    const now = (await client.getBlock()).timestamp;
    const out: RefundResult[] = [];
    for (const a of await db
        .select()
        .from(accounts)
        .where(eq(accounts.agentId, agentId))) {
        const r = await db.transaction(async (tx) => {
            // Same lock order as pay_http and the sweep: payment rows, then their authorizations. All of the agent's
            // accounts: they share this wallet.
            const ps = await tx
                .select()
                .from(paymentRequests)
                .where(
                    and(
                        eq(paymentRequests.agentId, agentId),
                        eq(paymentRequests.token, usdc),
                        eq(paymentRequests.recipient, hot),
                        eq(paymentRequests.state, "confirmed"),
                        isNotNull(paymentRequests.x402PayTo),
                        isNull(paymentRequests.x402RefundId),
                    ),
                )
                .orderBy(asc(paymentRequests.id))
                .for("update");
            // Nonces and balance are read at one block: an open item whose nonce is used there has already left the
            // balance, one still unused has not.
            const block = await client.getBlockNumber({ cacheTime: 0 });
            const left = (nonce: string) =>
                authUsed(client, usdc, hot, nonce, block);
            let amount = 0n;
            let kept = 0n;
            // What the wallet holds for the agent's other accounts: it must stay there.
            let others = 0n;
            const take: string[] = [];
            for (const p of ps) {
                const auths = await tx
                    .select({ s: x402Auths.status, nonce: x402Auths.nonce })
                    .from(x402Auths)
                    .where(eq(x402Auths.paymentId, p.id));
                if (auths.some((x) => x.s === "settled")) continue; // paid to the server
                // Open (at most one): may be settled until it is final. Never refunded meanwhile.
                const open = auths.find((x) => x.s === "open");
                if (open && (await left(open.nonce))) continue;
                if (p.accountId !== a.id) others += BigInt(p.amount);
                else if (open) kept += BigInt(p.amount);
                else {
                    amount += BigInt(p.amount);
                    take.push(p.id);
                }
            }
            if (amount === 0n) return { account: a.address, amount, kept };
            // Refunds still open keep their amount too; the chain must hold all of it.
            let pending = 0n;
            for (const r of await tx
                .select({
                    nonce: x402Refunds.nonce,
                    amount: x402Refunds.amount,
                })
                .from(x402Refunds)
                .where(
                    and(
                        eq(x402Refunds.hotWallet, hot),
                        eq(x402Refunds.status, "open"),
                    ),
                ))
                if (!(await left(r.nonce))) pending += BigInt(r.amount);
            const bal = await client.readContract({
                address: usdc as Address,
                abi: erc20Abi,
                functionName: "balanceOf",
                args: [hot as Address],
                blockNumber: block,
            });
            if (bal < amount + kept + others + pending)
                throw new Error(
                    `refund: hot wallet ${hot} holds ${bal}, less than the leftovers it should hold; check reconcile`,
                );
            const nonce = `0x${randomBytes(32).toString("hex")}`;
            const validBefore = now + BigInt(o.validSeconds ?? 3600);
            const signer = await loadAccount(db, hot, "hot_wallet", o.pw);
            const signature = await signer.signTypedData(
                authTypedData(o.chainId, usdc, {
                    from: hot,
                    to: a.address,
                    value: amount.toString(),
                    validAfter: "0",
                    validBefore: validBefore.toString(),
                    nonce,
                }),
            );
            const [row] = await tx
                .insert(x402Refunds)
                .values({
                    accountId: a.id,
                    hotWallet: hot,
                    token: usdc,
                    amount: amount.toString(),
                    nonce,
                    validBefore,
                    signature,
                    status: "open",
                })
                .returning({ id: x402Refunds.id });
            for (const id of take)
                await tx
                    .update(paymentRequests)
                    .set({ x402RefundId: row.id, updatedAt: sql`now()` })
                    .where(eq(paymentRequests.id, id));
            await tx
                .insert(jobs)
                .values({ type: X402_REFUND, payload: { refundId: row.id } });
            return { account: a.address, amount, kept, refundId: row.id };
        });
        out.push(r);
    }
    return out;
}
