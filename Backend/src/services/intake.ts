import { createHash } from "node:crypto";
import { and, eq, inArray, lt, ne, sql } from "drizzle-orm";
import type { PgDatabase, PgUpdateSetSource } from "drizzle-orm/pg-core";
import { encodeAbiParameters, isAddress, keccak256 } from "viem";
import {
    accountPolicies,
    accountRecipients,
    accounts,
    agents,
    jobs,
    keyStore,
    paymentRequests,
    reservations,
} from "../db/schema.js";
import { AppError, errLog } from "../errors.js";
import { aiReview, type AiDeps } from "./aiCheck.js";
import { decide, hardRule, type Hold, type Policy } from "./rules.js";

// node-postgres db or a transaction.
export type Database = PgDatabase<any, any, any>;

export interface PaymentInput {
    agentId: string; // agents.id
    accountId: string;
    idempotencyKey: string;
    token: string; // address(0) = ETH
    recipient: string;
    amount: bigint;
    purpose: string;
    // x402 (M7): `recipient` is the agent's hot wallet; the policy also checks the server's payTo.
    x402?: { payTo: string; url: string };
}

const MAX_UINT256 = 2n ** 256n - 1n;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validate(i: PaymentInput): PaymentInput {
    const bad = (m: string) => new AppError(m, 400, "bad_request");
    if (!UUID.test(i.agentId) || !UUID.test(i.accountId))
        throw bad("Invalid agent or account id");
    if (
        typeof i.idempotencyKey !== "string" ||
        i.idempotencyKey.length < 1 ||
        i.idempotencyKey.length > 128
    )
        throw bad("Idempotency key must be 1-128 chars");
    if (!isAddress(i.token, { strict: false })) throw bad("Invalid token");
    if (
        !isAddress(i.recipient, { strict: false }) ||
        /^0x0{40}$/i.test(i.recipient)
    )
        throw bad("Invalid recipient");
    if (
        typeof i.amount !== "bigint" ||
        i.amount <= 0n ||
        i.amount > MAX_UINT256
    )
        throw bad("Amount must be a positive uint256");
    if (typeof i.purpose !== "string" || i.purpose.length > 1000)
        throw bad("Purpose must be at most 1000 chars");
    if (
        i.x402 &&
        (!isAddress(i.x402.payTo, { strict: false }) ||
            /^0x0{40}$/i.test(i.x402.payTo) ||
            typeof i.x402.url !== "string" ||
            i.x402.url.length > 2048)
    )
        throw bad("Invalid x402 payTo or URL");
    return {
        ...i,
        token: i.token.toLowerCase(),
        recipient: i.recipient.toLowerCase(),
        x402: i.x402 && { ...i.x402, payTo: i.x402.payTo.toLowerCase() },
    };
}

async function loadPolicy(
    db: Database,
    accountId: string,
    token: string,
): Promise<Policy | undefined> {
    const [p] = await db
        .select()
        .from(accountPolicies)
        .where(
            and(
                eq(accountPolicies.accountId, accountId),
                eq(accountPolicies.token, token),
            ),
        );
    return (
        p && {
            allowed: p.allowed,
            maxPerPayment: BigInt(p.maxPerPayment),
            maxPerWindow: BigInt(p.maxPerWindow),
            hardCeiling: p.hardCeiling === null ? null : BigInt(p.hardCeiling),
        }
    );
}

/**
 * Takes a payment request from `received` to queued | awaiting_approval | rejected (D9).
 * Order: idempotency, then hard rules (snapshot, no lock), the repeat rule and the AI check (M6), then
 * reservation and state move under the account row lock (finishReceived). `chainTime` = latest block.timestamp (D5), from the caller.
 * Returns the payment_requests row. Same key + same body replays it; other body is a 409.
 */
export async function intakePayment(
    db: Database,
    input: PaymentInput,
    chainTime: bigint | (() => Promise<bigint>),
    ai?: AiDeps,
) {
    const i = validate(input);
    const [acct] = await db
        .select({ id: accounts.id, chainAgentId: agents.agentId })
        .from(accounts)
        .innerJoin(agents, eq(agents.id, accounts.agentId))
        .where(
            and(eq(accounts.id, i.accountId), eq(accounts.agentId, i.agentId)),
        );
    if (!acct)
        throw new AppError("Unknown account for agent", 404, "not_found");
    // A hot wallet is topped up only for an x402 payment (D6): funds sent to it any other way could not be spent
    // by pay_http and would sit there outside the account's caps.
    if (!i.x402) {
        const [hot] = await db
            .select({ a: keyStore.address })
            .from(keyStore)
            .where(
                and(
                    eq(keyStore.address, i.recipient),
                    eq(keyStore.kind, "hot_wallet"),
                ),
            );
        if (hot)
            throw new AppError(
                "Recipient is an agent payer wallet: it is topped up only by pay_http",
                400,
                "bad_request",
            );
    }

    // 1. Idempotency. The insert commits alone: the `received` transition.
    const requestHash = createHash("sha256")
        .update(
            JSON.stringify([
                i.accountId,
                i.token,
                i.recipient,
                i.amount.toString(),
                i.purpose,
                // Only for x402: older hashes stay the same.
                ...(i.x402 ? [i.x402.payTo, i.x402.url] : []),
            ]),
        )
        .digest("hex");
    const requestId = keccak256(
        encodeAbiParameters(
            [{ type: "bytes32" }, { type: "string" }],
            [acct.chainAgentId as `0x${string}`, i.idempotencyKey],
        ),
    );
    let [row] = await db
        .insert(paymentRequests)
        .values({
            agentId: i.agentId,
            accountId: i.accountId,
            idempotencyKey: i.idempotencyKey,
            requestHash,
            requestId,
            token: i.token,
            recipient: i.recipient,
            amount: i.amount.toString(),
            purpose: i.purpose,
            x402PayTo: i.x402?.payTo,
            x402Url: i.x402?.url,
            state: "received",
        })
        .onConflictDoNothing({
            target: [paymentRequests.agentId, paymentRequests.idempotencyKey],
        })
        .returning();
    if (!row) {
        [row] = await db
            .select()
            .from(paymentRequests)
            .where(
                and(
                    eq(paymentRequests.agentId, i.agentId),
                    eq(paymentRequests.idempotencyKey, i.idempotencyKey),
                ),
            );
        if (row.requestHash !== requestHash)
            throw new AppError(
                "Idempotency key reused with a different request",
                409,
                "idempotency_conflict",
            );
        // Already decided: replay. Still `received` (crash or concurrent twin): finish it below.
        // A request left in received with no replay is finished by sweepReceived.
        if (row.state !== "received") return row;
    }
    // A function is called only now, so replaying a decided request needs no chain node.
    let now: bigint;
    if (typeof chainTime === "function") {
        try {
            now = await chainTime();
        } catch (e) {
            // The row is saved: return it as `received`. The caller retries with the same key, or
            // sweepReceived finishes it. Only this failure is caught here.
            console.error("intake: chain time failed", errLog(e));
            return row;
        }
    } else now = chainTime;
    return finishReceived(db, row, now, ai);
}

type Payment = typeof paymentRequests.$inferSelect;

// What decide() needs besides the amount. Under the account lock in the state move; a snapshot before it.
async function ruleInputs(
    db: Database,
    p: Pick<Payment, "accountId" | "token" | "recipient" | "x402PayTo">,
    windowIndex: bigint,
) {
    const policy = await loadPolicy(db, p.accountId, p.token);
    // x402 (D1, D6): both the hot wallet (the onchain recipient) and the server's payTo (the real one) must be on
    // the allowlist. The contract checks only the hot wallet; payTo is checked here, by the backend.
    const want = [p.recipient, ...(p.x402PayTo ? [p.x402PayTo] : [])];
    const allowlisted =
        new Set(
            (
                await db
                    .select({ r: accountRecipients.recipient })
                    .from(accountRecipients)
                    .where(
                        and(
                            eq(accountRecipients.accountId, p.accountId),
                            eq(accountRecipients.token, p.token),
                            inArray(accountRecipients.recipient, want),
                        ),
                    )
            ).map((r) => r.r),
        ).size === want.length;
    const [res] = await db
        .select({ reserved: reservations.reserved })
        .from(reservations)
        .where(
            and(
                eq(reservations.accountId, p.accountId),
                eq(reservations.token, p.token),
                eq(reservations.windowIndex, windowIndex),
            ),
        );
    return { policy, allowlisted, reserved: BigInt(res?.reserved ?? 0) };
}

export const REPEAT_WINDOW_SECONDS = 600;

/**
 * D29: another request of the same agent for the same token, recipient and amount within 10 minutes of this one,
 * in any state (a reverted one can still pay, D26; a confirmed one paid, D25). Concurrent twins see each other,
 * since each row is committed before this runs: both go to approval.
 */
async function isRepeat(db: Database, p: Payment) {
    const [r] = await db
        .select({ id: paymentRequests.id })
        .from(paymentRequests)
        .where(
            and(
                eq(paymentRequests.agentId, p.agentId),
                eq(paymentRequests.recipient, p.recipient),
                eq(paymentRequests.token, p.token),
                eq(paymentRequests.amount, p.amount),
                // x402: same server and URL too; every top-up goes to the same hot wallet. An agent can vary the URL
                // to avoid this rule; caps, allowlist and price ceiling still hold.
                sql`${paymentRequests.x402PayTo} is not distinct from ${p.x402PayTo}`,
                sql`${paymentRequests.x402Url} is not distinct from ${p.x402Url}`,
                ne(paymentRequests.id, p.id),
                sql`${paymentRequests.createdAt} > ${p.createdAt}::timestamptz - make_interval(secs => ${REPEAT_WINDOW_SECONDS})`,
            ),
        )
        .limit(1);
    return !!r;
}

// D31: how long the owner's reject of a payment holds the agent's later payments to the same recipient and token.
export const HOLD_AFTER_REJECT_SECONDS = 86_400;

/**
 * D31: the owner rejected a payment of the same agent, token and recipient within 24 h before this request, so a
 * rejected amount can't come back split into in-cap pieces. Only the owner's reject counts (not expiry, a policy
 * reject or a failure). The recipient is the real one: x402 payTo, else `recipient` (the hot wallet is never a
 * direct recipient). DB clock: reject time (updated_at, final for a rejected row) vs this request's created_at.
 */
async function isAfterOwnerReject(db: Database, p: Payment) {
    const [r] = await db
        .select({ id: paymentRequests.id })
        .from(paymentRequests)
        .where(
            and(
                eq(paymentRequests.agentId, p.agentId),
                // OWNER_REJECTED (approvals.ts), as a literal so the partial index's predicate matches.
                sql`${paymentRequests.reason} = 'owner_rejected'`,
                eq(paymentRequests.state, "rejected"),
                eq(paymentRequests.token, p.token),
                sql`coalesce(${paymentRequests.x402PayTo}, ${paymentRequests.recipient}) = ${p.x402PayTo ?? p.recipient}`,
                sql`${paymentRequests.updatedAt} > ${p.createdAt}::timestamptz - make_interval(secs => ${HOLD_AFTER_REJECT_SECONDS})`,
            ),
        )
        .limit(1);
    return !!r;
}

/**
 * D31 extension: the same agent has a payment to the same real recipient and token waiting for the owner, so in-cap
 * parts can't pay while the big one waits. A row still `received` (being decided, e.g. in its AI check) counts
 * when it is over its per-payment cap, as it will wait for the owner too: this closes the race of parts sent
 * together with the big one. An in-cap `received` row doesn't count, so honest parallel payments don't hold
 * each other. Approved (queued), expired or rejected: no longer pending.
 */
async function hasPendingApproval(db: Database, p: Payment) {
    const [r] = await db
        .select({ id: paymentRequests.id })
        .from(paymentRequests)
        .leftJoin(
            accountPolicies,
            and(
                eq(accountPolicies.accountId, paymentRequests.accountId),
                eq(accountPolicies.token, paymentRequests.token),
            ),
        )
        .where(
            and(
                eq(paymentRequests.agentId, p.agentId),
                // Literals, so the partial index's predicate matches.
                sql`${paymentRequests.state} in ('awaiting_approval', 'received')`,
                eq(paymentRequests.token, p.token),
                sql`coalesce(${paymentRequests.x402PayTo}, ${paymentRequests.recipient}) = ${p.x402PayTo ?? p.recipient}`,
                ne(paymentRequests.id, p.id),
                sql`(${paymentRequests.state} = 'awaiting_approval' or ${paymentRequests.amount} > ${accountPolicies.maxPerPayment})`,
            ),
        )
        .limit(1);
    return !!r;
}

/**
 * Hard rules, then the repeat rule and the AI check (both outside any lock, as the LLM may take seconds), then
 * reservation and the state move out of `received`, one transaction. Idempotent: a request no longer in
 * `received` is returned as it is. A move to `queued` enqueues its submit job.
 */
export async function finishReceived(
    db: Database,
    row: Payment,
    chainTime: bigint,
    ai?: AiDeps,
) {
    const windowIndex = chainTime / 86_400n;
    const { id } = row;
    const i = { ...row, amount: BigInt(row.amount) };
    const acct = { id: row.accountId };
    // 2. Hard rules, fail fast without taking the account lock. No LLM call for a rejected request.
    const hard = hardRule(await loadPolicy(db, acct.id, i.token), i.amount);

    // 3. Repeat rule, then the D31 holds (owner reject, pending approval), all cheap and without AI, then the AI check.
    // Each can only hold a payment that would pay; the first that applies names the reason.
    let hold: Hold | null = null;
    let verdict = {};
    if (!hard) {
        if (await isRepeat(db, row)) hold = "repeat_payment";
        else if (await isAfterOwnerReject(db, row))
            hold = "recent_owner_reject";
        else if (await hasPendingApproval(db, row)) hold = "pending_approval";
        else if (ai) {
            // Snapshot: spend the quota mainly on payments that would pay without the owner.
            const s = await ruleInputs(db, row, windowIndex);
            const snap = decide(s.policy, s.allowlisted, s.reserved, i.amount);
            const r = await aiReview(
                db,
                ai,
                row,
                snap.state === "queued",
                s.allowlisted,
            );
            hold = r.hold;
            verdict = {
                aiVerdict: r.verdict ?? null,
                aiReason: r.reason ?? null,
                aiSummary: r.summary ?? null,
            };
        }
    }

    // 4. State move, one transaction.
    return db.transaction(async (tx) => {
        const move = async (set: PgUpdateSetSource<typeof paymentRequests>) => {
            const [r] = await tx
                .update(paymentRequests)
                .set({ ...set, ...verdict, updatedAt: sql`now()` })
                .where(
                    and(
                        eq(paymentRequests.id, id),
                        eq(paymentRequests.state, "received"),
                    ),
                )
                .returning();
            // A concurrent twin moved it first: return its result.
            return (
                r ??
                (
                    await tx
                        .select()
                        .from(paymentRequests)
                        .where(eq(paymentRequests.id, id))
                )[0]
            );
        };

        if (hard) return move({ state: "rejected", reason: hard });

        // Serializes all reservations of this account. NO KEY UPDATE: FK inserts on the account (KEY SHARE) don't wait.
        await tx
            .select({ id: accounts.id })
            .from(accounts)
            .where(eq(accounts.id, acct.id))
            .for("no key update");
        // Row lock too, so a concurrent hard-rule reject cannot land after our reservation.
        const [cur] = await tx
            .select()
            .from(paymentRequests)
            .where(eq(paymentRequests.id, id))
            .for("update");
        if (cur.state !== "received") return cur;

        const s = await ruleInputs(tx, row, windowIndex);
        let d = decide(s.policy, s.allowlisted, s.reserved, i.amount);
        // A hold sends to approval a payment that would pay now. One the snapshot saw going to approval anyway
        // was checked only while quota was left; if it would pay by now, its ai_unavailable holds it too.
        if (d.state === "queued" && hold)
            d = { state: "awaiting_approval", reason: hold };

        if (d.state === "awaiting_approval")
            return move(await toApproval(tx, row.agentId, d.reason, chainTime));
        if (d.state !== "queued") return move(d);
        await reserve(tx, row, windowIndex);
        await tx.insert(jobs).values({
            type: SUBMIT_PAYMENT,
            payload: { paymentId: id },
        });
        return move({ state: "queued", reason: null, windowIndex });
    });
}

// Most payments one agent may have waiting for the owner, so it cannot bury the approval page.
export const MAX_PENDING_APPROVALS = 20;
export const TOO_MANY_PENDING = "too_many_pending_approvals";

// The only way into awaiting_approval, or to rejected when the agent has too many there. awaiting_approval needs
// both: the approval page's expiry and the deadline the owner signs.
async function toApproval(
    tx: Database,
    agentId: string,
    reason: string,
    chainTime: bigint,
) {
    // Row lock: the count holds across all of the agent's accounts. Taken last, after the account and request
    // rows, and nothing is waited for under it, so it cannot deadlock.
    const [{ ttl }] = await tx
        .select({ ttl: agents.approvalTtlSeconds })
        .from(agents)
        .where(eq(agents.id, agentId))
        .for("no key update");
    const waiting = await tx.$count(
        paymentRequests,
        and(
            eq(paymentRequests.agentId, agentId),
            // A literal, so the partial index's predicate matches.
            sql`${paymentRequests.state} = 'awaiting_approval'`,
        ),
    );
    if (waiting >= MAX_PENDING_APPROVALS)
        return { state: "rejected" as const, reason: TOO_MANY_PENDING };
    return {
        state: "awaiting_approval" as const,
        reason,
        approvalExpiresAt: sql`now() + make_interval(secs => ${ttl})`,
        approvalDeadline: chainTime + BigInt(ttl) + LANDING_SECONDS,
    };
}

// Adds the payment's amount to a window's reservation. Under the account row lock.
async function reserve(
    tx: Database,
    p: Pick<Payment, "accountId" | "token" | "amount">,
    windowIndex: bigint,
) {
    await tx
        .insert(reservations)
        .values({
            accountId: p.accountId,
            token: p.token,
            windowIndex,
            reserved: p.amount,
        })
        .onConflictDoUpdate({
            target: [
                reservations.accountId,
                reservations.token,
                reservations.windowIndex,
            ],
            set: {
                reserved: sql`${reservations.reserved} + ${p.amount}`,
                updatedAt: sql`now()`,
            },
        });
}

// Frees it again. Under the account row lock.
export async function release(
    tx: Database,
    p: Pick<Payment, "accountId" | "token" | "amount">,
    windowIndex: bigint,
) {
    await tx
        .update(reservations)
        .set({
            reserved: sql`${reservations.reserved} - ${p.amount}`,
            updatedAt: sql`now()`,
        })
        .where(
            and(
                eq(reservations.accountId, p.accountId),
                eq(reservations.token, p.token),
                eq(reservations.windowIndex, windowIndex),
            ),
        );
}

/**
 * D5 update: a queued session-key payment whose reserved window has ended moves to the current one, with the
 * rules checked again as at intake. Its old reservation is freed and, if it still fits, the new one taken, in the
 * caller's transaction: it counts in exactly one window. If not: to approval (or rejected, on a hard rule or with
 * too many waiting), with no reservation. Call under the account and request row locks. Returns the new state.
 */
export async function moveWindow(
    tx: Database,
    p: Payment,
    windowIndex: bigint,
    chainTime: bigint,
) {
    await release(tx, p, p.windowIndex!);
    const s = await ruleInputs(tx, p, windowIndex);
    const d = decide(s.policy, s.allowlisted, s.reserved, BigInt(p.amount));
    const set = (x: PgUpdateSetSource<typeof paymentRequests>) =>
        tx
            .update(paymentRequests)
            .set({ ...x, updatedAt: sql`now()` })
            .where(eq(paymentRequests.id, p.id));
    if (d.state === "queued") {
        await reserve(tx, p, windowIndex);
        await set({ windowIndex });
        return d.state;
    }
    const to =
        d.state === "awaiting_approval"
            ? await toApproval(tx, p.agentId, d.reason, chainTime)
            : d;
    await set({ ...to, windowIndex: null });
    return to.state;
}

export const SUBMIT_PAYMENT = "submit_payment";
// The onchain deadline is this much later than the approval expiry, so a payment approved at the last moment
// still has time to land: about 20 resends at the default TX_STUCK_MS. Longer keeps a signature usable longer.
export const LANDING_SECONDS = 600n;

// Finishes requests left in `received` (a crash between the insert and the move, and no replay).
export async function sweepReceived(
    db: Database,
    chainTime: bigint,
    olderThanMs: number,
    ai?: AiDeps,
) {
    const stale = await db
        .select()
        .from(paymentRequests)
        .where(
            and(
                eq(paymentRequests.state, "received"),
                lt(
                    paymentRequests.updatedAt,
                    sql`now() - make_interval(secs => ${olderThanMs / 1000})`,
                ),
            ),
        );
    for (const r of stale) await finishReceived(db, r, chainTime, ai);
    return stale.length;
}
