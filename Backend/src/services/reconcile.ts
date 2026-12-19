import { and, eq, isNotNull, sql } from "drizzle-orm";
import { erc20Abi, type Address, type PublicClient } from "viem";
import {
    accounts,
    agents,
    chainCursors,
    ledgerEntries,
    paymentRequests,
    x402Auths,
} from "../db/schema.js";
import type { Database } from "./intake.js";
import { ETH_ZERO } from "../tokens.js";
import { accountBalance } from "./ledger.js";
import { CURSOR } from "./watcher.js";

export interface Drift {
    accountId: string;
    address: string;
    token: string;
    ledger: bigint;
    chain: bigint;
    diff: bigint; // chain - ledger
    block: bigint;
}

/**
 * One pass (I5). Compares at the watcher's cursor block, not head - CONFIRMATIONS: the ledger holds exactly
 * the events up to the cursor, so only that block gives a like-for-like comparison. If the watcher lags,
 * head - CONFIRMATIONS is ahead of the ledger and every recent payment would look like drift. The cursor is
 * the confirmed block by construction (it only moves to head - CONFIRMATIONS). Call it only between complete
 * watcher passes (startWatcher does): mid-pass the ledger holds events past the cursor and would show false
 * drift. No cursor yet: nothing to compare. Needs a node that serves state at past blocks (anvil does).
 */
export async function reconcileOnce(
    db: Database,
    client: PublicClient,
    usdc: string,
    log: { error: (...a: unknown[]) => void } = console,
): Promise<Drift[]> {
    const [cur] = await db
        .select()
        .from(chainCursors)
        .where(eq(chainCursors.name, CURSOR));
    const block = cur?.block;
    if (block === undefined) return [];
    const drift: Drift[] = [];
    for (const a of await db.select().from(accounts)) {
        const address = a.address as Address;
        const chain: [string, bigint][] = [
            [
                usdc.toLowerCase(),
                await client.readContract({
                    address: usdc as Address,
                    abi: erc20Abi,
                    functionName: "balanceOf",
                    args: [address],
                    blockNumber: block,
                }),
            ],
            [
                ETH_ZERO,
                await client.getBalance({ address, blockNumber: block }),
            ],
        ];
        for (const [token, onchain] of chain) {
            const ledger = await accountBalance(db, a.id, token);
            if (ledger !== onchain)
                drift.push({
                    accountId: a.id,
                    address: a.address,
                    token,
                    ledger,
                    chain: onchain,
                    diff: onchain - ledger,
                    block,
                });
        }
    }
    // Hot wallets (M7), per agent over all its accounts. A settle is booked only once final (x402Final.ts): until
    // then the chain may be lower than the ledger by at most the open authorizations' amounts, never higher.
    const U = usdc.toLowerCase();
    for (const ag of await db
        .select({ id: agents.id, hot: agents.hotWallet })
        .from(agents)
        .where(isNotNull(agents.hotWallet))) {
        const [{ v }] = await db
            .select({
                v: sql<string>`coalesce(sum(case when ${ledgerEntries.direction} = 'debit' then ${ledgerEntries.amount} else -${ledgerEntries.amount} end), 0)`,
            })
            .from(ledgerEntries)
            .innerJoin(accounts, eq(accounts.id, ledgerEntries.accountId))
            .where(
                and(
                    eq(ledgerEntries.accountType, "hot_wallet"),
                    eq(ledgerEntries.token, U),
                    eq(accounts.agentId, ag.id),
                ),
            );
        const [{ open }] = await db
            .select({
                open: sql<string>`coalesce(sum(${paymentRequests.amount}), 0)`,
            })
            .from(x402Auths)
            .innerJoin(
                paymentRequests,
                eq(paymentRequests.id, x402Auths.paymentId),
            )
            .where(
                and(
                    eq(x402Auths.status, "open"),
                    eq(paymentRequests.agentId, ag.id),
                ),
            );
        const ledger = BigInt(v);
        const onchain = await client.readContract({
            address: usdc as Address,
            abi: erc20Abi,
            functionName: "balanceOf",
            args: [ag.hot as Address],
            blockNumber: block,
        });
        if (onchain > ledger || ledger - onchain > BigInt(open))
            drift.push({
                accountId: "hot_wallet:" + ag.id,
                address: ag.hot!,
                token: U,
                ledger,
                chain: onchain,
                diff: onchain - ledger,
                block,
            });
    }
    for (const d of drift)
        log.error(
            `reconcile: DRIFT account=${d.accountId} (${d.address}) token=${d.token} ledger=${d.ledger} chain=${d.chain} diff=${d.diff} block=${d.block}`,
        );
    return drift;
}
