import { and, eq, isNotNull, isNull, lt, sql } from "drizzle-orm";
import {
    ContractFunctionZeroDataError,
    erc20Abi,
    parseAbi,
    type Address,
    type GetLogsReturnType,
    type PublicClient,
} from "viem";
import {
    accountPolicies,
    accountRecipients,
    accounts,
    agents,
    chainCursors,
    keyStore,
    paymentRequests,
    relayerTxs,
} from "../db/schema.js";
import { errLog } from "../errors.js";
import { ETH_ZERO } from "../tokens.js";
import { release, type Database } from "./intake.js";
import { reconcileOnce } from "./reconcile.js";
import { sweepX402 } from "./x402Final.js";
import {
    postFunding,
    postHotWalletRefund,
    postHotWalletTopUp,
    postPayment,
    postWithdrawal,
} from "./ledger.js";

const EVENTS = parseAbi([
    "event AccountCreated(address indexed owner, bytes32 indexed agentId, uint256 nonce, address account)",
    "event Transfer(address indexed from, address indexed to, uint256 value)",
    "event Paid(bytes32 indexed requestId, address indexed token, address indexed recipient, uint256 amount, bool approved)",
    "event PolicySet(address indexed token, bool allowed, uint128 maxPerPayment, uint128 maxPerWindow)",
    "event RecipientSet(address indexed token, address indexed recipient, bool allowed)",
    "event Received(address indexed from, uint256 amount)",
    "event Withdrawn(address indexed token, address indexed to, uint256 amount)",
]);
const PAID = EVENTS.filter((e) => e.name === "Paid");
const CREATED = EVENTS.find((e) => e.name === "AccountCreated")!;
const TRANSFER = EVENTS.find((e) => e.name === "Transfer")!;
export const CURSOR = "watcher";
// Most blocks one pass finalizes: after downtime the cursor catches up in chunks, and an RPC error repeats one chunk.
export const MAX_PASS_BLOCKS = 2000n;

interface Ctx {
    db: Database;
    client: PublicClient;
    known: Map<string, string>; // account address -> accounts.id
    born: Map<string, bigint>; // account address -> deploy block, when the watcher saw it
    usdc: string;
    factory: string;
}

export interface WatchOpts {
    usdc: string;
    factory: string;
    confirmations: number;
    fromBlock: bigint; // first block when no cursor is stored
}

type Payment = typeof paymentRequests.$inferSelect;

// Does this Paid event pay exactly what the request asked for?
const pays = (
    a: { token?: string; recipient?: string; amount?: bigint },
    p: Payment,
) =>
    a.token?.toLowerCase() === p.token &&
    a.recipient?.toLowerCase() === p.recipient &&
    a.amount === BigInt(p.amount);

// One transition = one DB transaction. Lock order as intake: account row, then request row.
export const withPayment = (
    db: Database,
    accountId: string,
    requestId: string,
    fn: (tx: Database, p: Payment | undefined) => Promise<unknown>,
) =>
    db.transaction(async (tx) => {
        await tx
            .select({ id: accounts.id })
            .from(accounts)
            .where(eq(accounts.id, accountId))
            .for("no key update");
        const [p] = await tx
            .select()
            .from(paymentRequests)
            .where(
                and(
                    eq(paymentRequests.accountId, accountId),
                    eq(paymentRequests.requestId, requestId),
                ),
            )
            .for("update");
        await fn(tx, p);
    });

const setPayment = (
    tx: Database,
    id: string,
    set: Partial<typeof paymentRequests.$inferInsert>,
) =>
    tx
        .update(paymentRequests)
        .set({ ...set, updatedAt: sql`now()` })
        .where(eq(paymentRequests.id, id));

/**
 * One pass. Blocks up to `head - confirmations` are final: their events post to the ledger, update the
 * policy/recipient mirror, confirm payments and fail those past their signed deadline, then the cursor moves. The unconfirmed
 * tail (the reorg overlap) is re-read every pass and only moves payments submitted <-> included (D9).
 * Every effect is idempotent, so a crash before the cursor save just replays.
 */
export async function watchOnce(
    db: Database,
    client: PublicClient,
    o: WatchOpts,
) {
    const usdc = o.usdc.toLowerCase();
    const factory = o.factory.toLowerCase();
    const head = await client.getBlockNumber({ cacheTime: 0 });
    const safe = head - BigInt(o.confirmations);
    const [cur] = await db
        .select()
        .from(chainCursors)
        .where(eq(chainCursors.name, CURSOR));
    const cursor = cur ? cur.block : o.fromBlock - 1n;

    const rows = await db
        .select({
            id: accounts.id,
            address: accounts.address,
            deployBlock: accounts.deployBlock,
        })
        .from(accounts);
    const known = new Map(rows.map((a) => [a.address, a.id]));
    const born = new Map(
        rows.flatMap((a) =>
            a.deployBlock === null ? [] : [[a.address, a.deployBlock] as const],
        ),
    );

    const c: Ctx = { db, client, known, born, usdc, factory };
    if (cursor >= o.fromBlock) await backfill(c, o.fromBlock, cursor);

    const to =
        safe < cursor + MAX_PASS_BLOCKS ? safe : cursor + MAX_PASS_BLOCKS;
    if (to > cursor) {
        // shortcut: one getLogs per pass (up to MAX_PASS_BLOCKS) with no address filter: every matching event of every
        // contract comes back. Fine on anvil; on a shared chain it hits RPC response limits. Then split it:
        // Transfer with address usdc + args.to = known accounts, AccountCreated with address
        // factory, account events with address = known accounts.
        const logs = await client.getLogs({
            events: EVENTS,
            fromBlock: cursor + 1n,
            toBlock: to,
        });
        for (const l of logs) await applyFinal(c, l);
        await failReverted(db, client, known, cursor + 1n, to);
        await failLapsed(db, client, to);
        await db
            .insert(chainCursors)
            .values({ name: CURSOR, block: to })
            .onConflictDoUpdate({
                target: chainCursors.name,
                set: { block: to, updatedAt: sql`now()` },
            });
        // x402 (M7): late settles and refunds, final at the new cursor.
        await sweepX402(db, client);
    }

    // shortcut: the tail getLogs (to+1 .. head) is not capped while the watcher catches up. Fine on anvil; a shared RPC
    // would refuse it. Cap it like the pass above before running on a shared RPC.
    // Tail (everything past the new cursor): Paid seen -> included; an included payment no longer in the tail was
    // reorged out -> submitted.
    const seen = new Set<string>();
    if (head > to) {
        const logs = await client.getLogs({
            events: PAID,
            fromBlock: to < 0n ? 0n : to + 1n,
            toBlock: head,
        });
        for (const l of logs) {
            const accountId = known.get(l.address.toLowerCase());
            if (!accountId || l.removed) continue;
            const requestId = l.args.requestId!.toLowerCase();
            await withPayment(db, accountId, requestId, async (tx, p) => {
                if (!p || !pays(l.args, p)) return;
                seen.add(accountId + requestId);
                if (p.state === "submitted")
                    await setPayment(tx, p.id, { state: "included" });
            });
        }
    }
    const included = await db
        .select({
            accountId: paymentRequests.accountId,
            requestId: paymentRequests.requestId,
        })
        .from(paymentRequests)
        .where(eq(paymentRequests.state, "included"));
    for (const p of included)
        if (!seen.has(p.accountId + p.requestId))
            await withPayment(db, p.accountId, p.requestId, async (tx, r) => {
                if (r?.state === "included")
                    await setPayment(tx, r.id, { state: "submitted" });
            });
}

type EventLog = GetLogsReturnType<undefined, typeof EVENTS>[number];

// An agent row added after its AccountCreated was passed: mirror its accounts now and replay their events.
// shortcut: re-reads [fromBlock, cursor] each pass while some agent has no account; fine on anvil.
async function backfill(c: Ctx, fromBlock: bigint, cursor: bigint) {
    const lonely = await c.db
        .select({ agentId: agents.agentId, owner: agents.owner })
        .from(agents)
        .leftJoin(accounts, eq(accounts.agentId, agents.id))
        .where(and(isNull(accounts.id), isNotNull(agents.owner)));
    if (!lonely.length) return;
    const created = (await c.client.getLogs({
        address: c.factory as Address,
        event: CREATED,
        args: {
            agentId: lonely.map((a) => a.agentId as `0x${string}`),
            owner: lonely.map((a) => a.owner as Address),
        },
        fromBlock,
        toBlock: cursor,
    })) as EventLog[];
    if (!created.length) return;
    // One transaction: an account saved without its events would never be lonely again, so they would stay missing.
    await c.db.transaction(async (db) => {
        const t = { ...c, db };
        for (const l of created) await applyFinal(t, l);
        // The new accounts' events plus USDC Transfers; the rest is already applied and replays as a no-op.
        const logs = await c.client.getLogs({
            address: [
                ...created.map((l) => (l.args as { account: Address }).account),
                c.usdc as Address,
            ],
            events: EVENTS,
            fromBlock: created[0].blockNumber!,
            toBlock: cursor,
        });
        for (const l of logs) await applyFinal(t, l);
    });
}

// CREATE2 (D15): funds can reach the address before deploy, with no event we track. Book the balance
// before the deploy block, plus USDC Transfers earlier in that block (the address was unknown then).
async function bookPreDeploy(
    c: Ctx,
    l: EventLog,
    accountId: string,
    account: Address,
) {
    const key = `${l.transactionHash!.toLowerCase()}:${l.logIndex}`;
    const blockNumber = l.blockNumber! - 1n;
    const usdcBal = await c.client
        .readContract({
            address: c.usdc as Address,
            abi: erc20Abi,
            functionName: "balanceOf",
            args: [account],
            blockNumber,
        })
        .catch((e) => {
            if (e instanceof ContractFunctionZeroDataError) return 0n; // USDC not deployed yet
            throw e;
        });
    const ethBal = await c.client.getBalance({ address: account, blockNumber });
    const fund = (sourceKey: string, token: string, amount: bigint) =>
        postFunding(c.db, { sourceKey, accountId, token, amount });
    await fund(key + ":usdc", c.usdc, usdcBal);
    await fund(key + ":eth", ETH_ZERO, ethBal);
    // shortcut: ETH sent to the address earlier in the deploy block emits nothing and is not booked; reconciliation shows it.
    const early = await c.client.getLogs({
        address: c.usdc as Address,
        event: TRANSFER,
        args: { to: account },
        fromBlock: l.blockNumber!,
        toBlock: l.blockNumber!,
    });
    for (const t of early)
        if (t.logIndex! < l.logIndex! && t.args.value !== undefined)
            await fund(
                `${t.transactionHash!.toLowerCase()}:${t.logIndex}`,
                c.usdc,
                t.args.value,
            );
}

async function applyFinal(c: Ctx, l: EventLog) {
    const { db, known, usdc, factory } = c;
    const addr = l.address.toLowerCase();
    const sourceKey = `${l.transactionHash!.toLowerCase()}:${l.logIndex}`;
    const lc = (a: string) => a.toLowerCase();

    if (l.eventName === "AccountCreated") {
        if (addr !== factory) return;
        const a = l.args as Required<typeof l.args>;
        const [agent] = await db
            .select({ id: agents.id, owner: agents.owner })
            .from(agents)
            .where(eq(agents.agentId, lc(a.agentId)));
        // Accounts of agents we don't run are not ours to track.
        if (!agent) return;
        // deploy is permissionless (D19): anyone can use our agentId with an owner of their own.
        if (agent.owner !== lc(a.owner))
            return console.error(
                `watcher: AccountCreated ${sourceKey} ignored: owner ${lc(a.owner)} is not the registered owner of agent ${agent.id}`,
            );
        const [row] = await db
            .insert(accounts)
            .values({
                agentId: agent.id,
                owner: lc(a.owner),
                nonce: a.nonce.toString(),
                address: lc(a.account),
                deployBlock: l.blockNumber,
            })
            .onConflictDoUpdate({
                target: accounts.address,
                set: {
                    deployBlock: sql`coalesce(${accounts.deployBlock}, excluded.deploy_block)`,
                },
            })
            .returning({ id: accounts.id, deployBlock: accounts.deployBlock });
        known.set(lc(a.account), row.id);
        c.born.set(lc(a.account), row.deployBlock!);
        await bookPreDeploy(c, l, row.id, a.account);
        return;
    }

    if (l.eventName === "Transfer") {
        const to = l.args.to && known.get(lc(l.args.to));
        // Before the deploy block: already in the AccountCreated balance snapshot.
        const at = l.args.to && c.born.get(lc(l.args.to));
        if (at !== undefined && l.blockNumber! < at) return;
        // Outflows are Paid / Withdrawn: counting their Transfer too would double-post.
        if (addr === usdc && to && l.args.value !== undefined) {
            // From an agent hot wallet: a refund of leftover x402 top-ups (M7), not owner funding.
            const [hot] = l.args.from
                ? await db
                      .select({ a: keyStore.address })
                      .from(keyStore)
                      .where(
                          and(
                              eq(keyStore.address, lc(l.args.from)),
                              eq(keyStore.kind, "hot_wallet"),
                          ),
                      )
                : [];
            await (hot ? postHotWalletRefund : postFunding)(db, {
                sourceKey,
                accountId: to,
                token: usdc,
                amount: l.args.value,
            });
        }
        return;
    }

    const accountId = known.get(addr);
    if (!accountId) return;
    switch (l.eventName) {
        case "Received":
            await postFunding(db, {
                sourceKey,
                accountId,
                token: ETH_ZERO,
                amount: l.args.amount!,
            });
            return;
        case "Withdrawn":
            await postWithdrawal(db, {
                sourceKey,
                accountId,
                token: lc(l.args.token!),
                amount: l.args.amount!,
            });
            return;
        case "PolicySet": {
            const a = l.args as Required<typeof l.args>;
            const set = {
                allowed: a.allowed,
                maxPerPayment: a.maxPerPayment.toString(),
                maxPerWindow: a.maxPerWindow.toString(),
            };
            // hard_ceiling is off-chain only: never in the update set.
            await db
                .insert(accountPolicies)
                .values({ accountId, token: lc(a.token), ...set })
                .onConflictDoUpdate({
                    target: [accountPolicies.accountId, accountPolicies.token],
                    set: { ...set, updatedAt: sql`now()` },
                });
            return;
        }
        case "RecipientSet": {
            const a = l.args as Required<typeof l.args>;
            const key = {
                accountId,
                token: lc(a.token),
                recipient: lc(a.recipient),
            };
            if (a.allowed)
                await db
                    .insert(accountRecipients)
                    .values(key)
                    .onConflictDoNothing();
            else
                await db
                    .delete(accountRecipients)
                    .where(
                        and(
                            eq(accountRecipients.accountId, accountId),
                            eq(accountRecipients.token, key.token),
                            eq(accountRecipients.recipient, key.recipient),
                        ),
                    );
            return;
        }
        case "Paid": {
            const a = l.args as Required<typeof l.args>;
            await withPayment(db, accountId, lc(a.requestId), async (tx, p) => {
                // A pay() to an agent hot wallet is a top-up (D6, D22).
                const [hot] = await tx
                    .select({ address: keyStore.address })
                    .from(keyStore)
                    .where(
                        and(
                            eq(keyStore.address, lc(a.recipient)),
                            eq(keyStore.kind, "hot_wallet"),
                        ),
                    );
                const post = hot ? postHotWalletTopUp : postPayment;
                const m = { accountId, token: lc(a.token), amount: a.amount };
                // Not ours (e.g. a session key used outside the backend): still booked, the chain moved the funds.
                if (!p) {
                    console.error(
                        `watcher: Paid ${sourceKey} matches no payment request`,
                    );
                    return post(tx, { ...m, sourceKey });
                }
                // Any state: a signature can be sent by anyone (D19), so the chain has the last word. But only if it
                // paid what the request says.
                const same = pays(a, p);
                if (same && p.state !== "confirmed")
                    await setPayment(tx, p.id, {
                        state: "confirmed",
                        reason: null,
                    });
                if (
                    !same ||
                    !["submitted", "included", "confirmed"].includes(p.state)
                )
                    console.error(
                        `watcher: Paid ${sourceKey} for payment ${p.id} in state ${p.state}${same ? "" : ", but token, recipient or amount differ: state not changed"}`,
                    );
                // The ledger follows the chain whatever the request state says.
                await post(tx, {
                    ...m,
                    sourceKey: "payment:" + p.id,
                    paymentId: p.id,
                });
            });
            return;
        }
    }
}

// A reverted tx of a submitted payment, pay() or payWithApproval: only the reason is set. The revert left the
// signature public and unused, so anyone can still pay with it until its deadline. Calling it failed would invite
// a second request for the same payment, and releasing the reservation would hide a late Paid from the window cap.
// failLapsed does both later.
async function failReverted(
    db: Database,
    client: PublicClient,
    known: Map<string, string>,
    from: bigint,
    to: bigint,
) {
    const [any] = await db
        .select({ id: paymentRequests.id })
        .from(paymentRequests)
        .where(eq(paymentRequests.state, "submitted"))
        .limit(1);
    if (!any) return;
    for (let b = from; b <= to; b++) {
        const receipts = await client.getBlockReceipts({ blockNumber: b });
        for (const r of receipts) {
            const accountId = r.to && known.get(r.to.toLowerCase());
            if (r.status !== "reverted" || !accountId) continue;
            // pay/payWithApproval are permissionless (D19): a stranger's reverted call with our requestId
            // proves nothing. Only a revert of a hash the executor signed for the payment (any fee bump) fails it.
            const [ours] = await db
                .select({ requestId: paymentRequests.requestId })
                .from(relayerTxs)
                .innerJoin(
                    paymentRequests,
                    eq(paymentRequests.id, relayerTxs.paymentId),
                )
                .where(
                    and(
                        sql`${relayerTxs.hashes} @> array[${r.transactionHash.toLowerCase()}]::text[]`,
                        eq(paymentRequests.accountId, accountId),
                    ),
                );
            if (!ours) continue;
            await withPayment(db, accountId, ours.requestId, async (tx, p) => {
                if (p?.state !== "submitted") return;
                await setPayment(tx, p.id, {
                    reason: `reverted onchain: ${r.transactionHash}`,
                });
            });
        }
    }
}

// Submitted payments with no Paid up to `safe` (the new cursor), once that block is past their signed deadline: they can never pay
// now, so they fail and release their reservation (D9). In SQL a missing deadline is never past.
async function failLapsed(db: Database, client: PublicClient, safe: bigint) {
    const { timestamp } = await client.getBlock({ blockNumber: safe });
    const rows = await db
        .select()
        .from(paymentRequests)
        .where(
            and(
                eq(paymentRequests.state, "submitted"),
                lt(paymentRequests.signedDeadline, timestamp),
            ),
        );
    for (const r of rows)
        await withPayment(db, r.accountId, r.requestId, async (tx, p) => {
            if (p?.state === "submitted")
                await failPayment(
                    tx,
                    p,
                    p.reason ?? "not mined before the signed deadline",
                );
        });
}

// -> failed, reservation released (D9). Call under withPayment's locks.
export async function failPayment(tx: Database, p: Payment, reason: string) {
    if (p.windowIndex !== null) await release(tx, p, p.windowIndex);
    await setPayment(tx, p.id, { state: "failed", reason, windowIndex: null });
}

// Background loop, one pass at a time.
export function startWatcher(
    db: Database,
    client: PublicClient,
    o: WatchOpts,
    intervalMs: number,
    log: { error: (...a: unknown[]) => void },
    reconcileMs = 0, // reconcile (I5) after a successful pass, at most this often; 0 = never
) {
    let running = false;
    let lastReconcile = Date.now();
    const tick = async () => {
        if (running) return;
        running = true;
        try {
            await watchOnce(db, client, o);
            if (reconcileMs && Date.now() - lastReconcile >= reconcileMs) {
                lastReconcile = Date.now();
                await reconcileOnce(db, client, o.usdc, log);
            }
        } catch (e) {
            log.error(`watcher: pass failed: ${errLog(e)}`);
        } finally {
            running = false;
        }
    };
    setInterval(() => void tick(), intervalMs).unref();
    void tick();
}
