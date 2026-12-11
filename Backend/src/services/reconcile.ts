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
 * the confirmed block by construction (it only moves to head - CONFIRMATIONS). If the cursor moves during
 * the pass, ledger and chain were read at different points: the pass is skipped and the next one retries.
 * No cursor yet: nothing to compare. Needs a node that serves state at past blocks (anvil does).
 */
export async function reconcileOnce(
    db: Database,
    client: PublicClient,
    usdc: string,
    log: { error: (...a: unknown[]) => void } = console,
): Promise<Drift[]> {
    const cursor = async () =>
        (
            await db
                .select()
                .from(chainCursors)
                .where(eq(chainCursors.name, CURSOR))
        )[0]?.block;
    const block = await cursor();
    if (block === undefined) return [];
    const drift: Drift[] = [];
    for (const a of await db.select().from(accounts)) {
        // Mirrored after the cursor was read, or deployed after it: not comparable at this block.
        if (a.deployBlock !== null && a.deployBlock > block) continue;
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
    if ((await cursor()) !== block) return [];
    for (const d of drift)
        log.error(
            `reconcile: DRIFT account=${d.accountId} (${d.address}) token=${d.token} ledger=${d.ledger} chain=${d.chain} diff=${d.diff} block=${d.block}`,
        );
    return drift;
}

// Background loop, one pass at a time.
export function startReconciler(
    db: Database,
    client: PublicClient,
    usdc: string,
    intervalMs: number,
    log: { error: (...a: unknown[]) => void },
) {
    let running = false;
    const tick = async () => {
        if (running) return;
        running = true;
        try {
            await reconcileOnce(db, client, usdc, log);
        } catch (e) {
            log.error(e);
        } finally {
            running = false;
        }
    };
    setInterval(() => void tick(), intervalMs).unref();
}
