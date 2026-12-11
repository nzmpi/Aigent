import { eq } from "drizzle-orm";
import { erc20Abi, type Address, type PublicClient } from "viem";
import { accounts, chainCursors } from "../db/schema.js";
import type { Database } from "./intake.js";
import { accountBalance } from "./ledger.js";
import { CURSOR } from "./watcher.js";

const ETH = "0x0000000000000000000000000000000000000000";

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
            [ETH, await client.getBalance({ address, blockNumber: block })],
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
    for (const d of drift)
        log.error(
            `reconcile: DRIFT account=${d.accountId} (${d.address}) token=${d.token} ledger=${d.ledger} chain=${d.chain} diff=${d.diff} block=${d.block}`,
        );
    return drift;
}
