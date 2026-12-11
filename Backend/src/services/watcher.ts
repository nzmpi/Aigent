import { and, eq, sql } from "drizzle-orm";
import {
    decodeFunctionData,
    parseAbi,
    type GetLogsReturnType,
    type PublicClient,
} from "viem";
import {
    accountPolicies,
    accountRecipients,
    accounts,
    agents,
    chainCursors,
    paymentRequests,
    reservations,
} from "../db/schema.js";
import type { Database } from "./intake.js";
import { postFunding, postPayment, postWithdrawal } from "./ledger.js";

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
const PAY_FNS = parseAbi([
    "struct PaymentIntent { address account; address token; address recipient; uint256 amount; bytes32 requestId; uint256 deadline; }",
    "function pay(PaymentIntent intent, bytes sessionSig)",
    "function payWithApproval(PaymentIntent intent, bytes ownerSig)",
]);
const ETH = "0x0000000000000000000000000000000000000000";
const CURSOR = "watcher";

export interface WatchOpts {
    usdc: string;
    factory: string;
    confirmations: number;
    fromBlock: bigint; // first block when no cursor is stored
}

type Payment = typeof paymentRequests.$inferSelect;

// One transition = one DB transaction. Lock order as intake: account row, then request row.
const withPayment = (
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
 * policy/recipient mirror, confirm payments and fail reverted ones, then the cursor moves. The unconfirmed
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

    const known = new Map(
        (
            await db
                .select({ id: accounts.id, address: accounts.address })
                .from(accounts)
        ).map((a) => [a.address, a.id]),
    );

    if (safe > cursor) {
        // shortcut: one getLogs for the whole range, fine on anvil; chunk it for a long catch-up on a real RPC.
        const logs = await client.getLogs({
            events: EVENTS,
            fromBlock: cursor + 1n,
            toBlock: safe,
        });
        for (const l of logs) await applyFinal(db, l, known, usdc, factory);
        await failReverted(db, client, known, cursor + 1n, safe);
        await db
            .insert(chainCursors)
            .values({ name: CURSOR, block: safe })
            .onConflictDoUpdate({
                target: chainCursors.name,
                set: { block: safe, updatedAt: sql`now()` },
            });
    }

    // Tail: Paid seen -> included; an included payment no longer in the tail was reorged out -> submitted.
    const seen = new Set<string>();
    if (head > safe) {
        const logs = await client.getLogs({
            events: PAID,
            fromBlock: safe < 0n ? 0n : safe + 1n,
            toBlock: head,
        });
        for (const l of logs) {
            const accountId = known.get(l.address.toLowerCase());
            if (!accountId || l.removed) continue;
            const requestId = l.args.requestId!.toLowerCase();
            seen.add(accountId + requestId);
            await withPayment(db, accountId, requestId, async (tx, p) => {
                if (p?.state === "submitted")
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

async function applyFinal(
    db: Database,
    l: EventLog,
    known: Map<string, string>,
    usdc: string,
    factory: string,
) {
    const addr = l.address.toLowerCase();
    const sourceKey = `${l.transactionHash!.toLowerCase()}:${l.logIndex}`;
    const lc = (a: string) => a.toLowerCase();

    if (l.eventName === "AccountCreated") {
        if (addr !== factory) return;
        const a = l.args as Required<typeof l.args>;
        const [agent] = await db
            .select({ id: agents.id })
            .from(agents)
            .where(eq(agents.agentId, lc(a.agentId)));
        // Accounts of agents we don't run are not ours to track.
        if (!agent) return;
        const [row] = await db
            .insert(accounts)
            .values({
                agentId: agent.id,
                owner: lc(a.owner),
                nonce: a.nonce.toString(),
                address: lc(a.account),
            })
            .onConflictDoNothing()
            .returning({ id: accounts.id, address: accounts.address });
        if (row) known.set(row.address, row.id);
        return;
    }

    if (l.eventName === "Transfer") {
        const to = l.args.to && known.get(lc(l.args.to));
        // Outflows are Paid / Withdrawn: counting their Transfer too would double-post.
        if (addr === usdc && to && l.args.value !== undefined)
            await postFunding(db, {
                sourceKey,
                accountId: to,
                token: usdc,
                amount: l.args.value,
            });
        return;
    }

    const accountId = known.get(addr);
    if (!accountId) return;
    switch (l.eventName) {
        case "Received":
            await postFunding(db, {
                sourceKey,
                accountId,
                token: ETH,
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
                // Not ours (e.g. a session key used outside the backend): reconciliation reports the drift.
                if (!p)
                    return console.error(
                        `watcher: Paid ${sourceKey} matches no payment request`,
                    );
                if (p.state === "submitted" || p.state === "included")
                    await setPayment(tx, p.id, { state: "confirmed" });
                else if (p.state !== "confirmed")
                    console.error(
                        `watcher: Paid ${sourceKey} for payment ${p.id} in state ${p.state}`,
                    );
                // The ledger follows the chain whatever the request state says.
                // shortcut: top-ups (D6) also post as payments, until hot wallets are known (key store); then use postHotWalletTopUp.
                await postPayment(tx, {
                    sourceKey: "payment:" + p.id,
                    paymentId: p.id,
                    accountId,
                    token: lc(a.token),
                    amount: a.amount,
                });
            });
            return;
        }
    }
}

// A reverted pay/payWithApproval of a submitted payment: failed, reservation released (D9).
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
            const t = await client.getTransaction({ hash: r.transactionHash });
            let requestId: string;
            try {
                const d = decodeFunctionData({ abi: PAY_FNS, data: t.input });
                requestId = d.args[0].requestId.toLowerCase();
            } catch {
                continue; // an owner call or junk, not a payment
            }
            await withPayment(db, accountId, requestId, async (tx, p) => {
                if (p?.state !== "submitted") return;
                if (p.windowIndex !== null)
                    await tx
                        .update(reservations)
                        .set({
                            reserved: sql`${reservations.reserved} - ${p.amount}`,
                            updatedAt: sql`now()`,
                        })
                        .where(
                            and(
                                eq(reservations.accountId, accountId),
                                eq(reservations.token, p.token),
                                eq(reservations.windowIndex, p.windowIndex),
                            ),
                        );
                await setPayment(tx, p.id, {
                    state: "failed",
                    reason: `reverted onchain: ${r.transactionHash}`,
                    windowIndex: null,
                });
            });
        }
    }
}

// Background loop, one pass at a time.
export function startWatcher(
    db: Database,
    client: PublicClient,
    o: WatchOpts,
    intervalMs: number,
    log: { error: (...a: unknown[]) => void },
) {
    let running = false;
    const tick = async () => {
        if (running) return;
        running = true;
        try {
            await watchOnce(db, client, o);
        } catch (e) {
            log.error(e);
        } finally {
            running = false;
        }
    };
    setInterval(() => void tick(), intervalMs).unref();
    void tick();
}
