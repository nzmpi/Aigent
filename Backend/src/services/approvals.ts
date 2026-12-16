import { and, asc, desc, eq, isNotNull, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Hex, PublicClient } from "viem";
import { simulateApproval, toIntent } from "../chain/account.js";
import {
    accountPolicies,
    accountRecipients,
    accounts,
    agents,
    jobs,
    paymentRequests,
} from "../db/schema.js";
import { AppError } from "../errors.js";
import { SUBMIT_PAYMENT, type Database } from "./intake.js";
import { withPayment } from "./watcher.js";

export const OWNER_REJECTED = "owner_rejected";

// x402 (M7): the allowlist entry of the server's payTo, next to the one of the hot wallet.
const payToAllow = alias(accountRecipients, "pay_to_allow");

// Requests that needed the owner, with what the dashboard shows. Policy and allowlist are the current mirror.
const select = (db: Database) =>
    db
        .select({
            p: paymentRequests,
            agent: agents.name,
            account: accounts.address,
            owner: accounts.owner,
            maxPerPayment: accountPolicies.maxPerPayment,
            maxPerWindow: accountPolicies.maxPerWindow,
            allowlisted: isNotNull(accountRecipients.recipient),
            payToAllowlisted: isNotNull(payToAllow.recipient),
        })
        .from(paymentRequests)
        .innerJoin(agents, eq(agents.id, paymentRequests.agentId))
        .innerJoin(accounts, eq(accounts.id, paymentRequests.accountId))
        .leftJoin(
            accountPolicies,
            and(
                eq(accountPolicies.accountId, paymentRequests.accountId),
                eq(accountPolicies.token, paymentRequests.token),
            ),
        )
        .leftJoin(
            accountRecipients,
            and(
                eq(accountRecipients.accountId, paymentRequests.accountId),
                eq(accountRecipients.token, paymentRequests.token),
                eq(accountRecipients.recipient, paymentRequests.recipient),
            ),
        )
        .leftJoin(
            payToAllow,
            and(
                eq(payToAllow.accountId, paymentRequests.accountId),
                eq(payToAllow.token, paymentRequests.token),
                eq(payToAllow.recipient, paymentRequests.x402PayTo),
            ),
        );
export type Approval = Awaited<ReturnType<typeof getApproval>>;

export const listApprovals = (db: Database): Promise<Approval[]> =>
    select(db)
        .where(eq(paymentRequests.state, "awaiting_approval"))
        .orderBy(asc(paymentRequests.approvalExpiresAt));

export async function getApproval(db: Database, id: string) {
    const [r] = await select(db).where(
        and(
            eq(paymentRequests.id, id),
            isNotNull(paymentRequests.approvalDeadline),
        ),
    );
    if (!r) throw new AppError("Approval not found", 404, "not_found");
    return r;
}

// Unix seconds, for a reverted payment whose signature still pays.
const payableUntil = sql<
    string | null
>`case when ${paymentRequests.state} = 'submitted' and ${paymentRequests.reason} is not null then ${paymentRequests.signedDeadline}::text end`;

/**
 * Requests for the same payment (account, token, recipient, amount) that are still open, or were decided in the
 * last 24 hours, so the owner does not pay twice. One that reverted can still be paid until its signed deadline
 * (D26): those come first, then paid ones and those on their way, then the latest. At most 4: the agent decides how
 * many there are, so its newer requests must not push out one that was paid.
 */
// shortcut: scans payment_requests by state and time; add an index on (account_id, recipient) if it gets slow.
export const equalPayments = (db: Database, p: Approval["p"]) =>
    db
        .select({
            state: paymentRequests.state,
            updated_at: paymentRequests.updatedAt,
            payable_until: payableUntil,
        })
        .from(paymentRequests)
        .where(
            and(
                ne(paymentRequests.id, p.id),
                eq(paymentRequests.accountId, p.accountId),
                eq(paymentRequests.token, p.token),
                eq(paymentRequests.recipient, p.recipient),
                eq(paymentRequests.amount, p.amount),
                // x402: every top-up goes to the same hot wallet; the server and URL tell them apart.
                sql`${paymentRequests.x402PayTo} is not distinct from ${p.x402PayTo}`,
                sql`${paymentRequests.x402Url} is not distinct from ${p.x402Url}`,
                sql`(${paymentRequests.state} not in ('confirmed', 'rejected', 'expired', 'failed') or ${paymentRequests.updatedAt} > now() - interval '24 hours')`,
            ),
        )
        .orderBy(
            sql`${payableUntil} is null`,
            sql`${paymentRequests.state} not in ('confirmed', 'included', 'submitted', 'queued')`,
            desc(paymentRequests.updatedAt),
        )
        .limit(4);

export const approvalIntent = (a: Pick<Approval, "p" | "account">) =>
    toIntent(a.p, a.account, a.p.approvalDeadline!);

type Payment = typeof paymentRequests.$inferSelect;

async function assertPending(db: Database, p: Payment) {
    const expired = () => new AppError("Approval expired", 409, "expired");
    if (p.state === "expired") throw expired();
    if (p.state !== "awaiting_approval")
        throw new AppError(
            `Request is ${p.state}, not awaiting approval`,
            409,
            "not_pending",
        );
    // clock_timestamp, not now(): now() is the transaction's start, before any wait for the row locks.
    const [{ late }] = await db
        .select({
            late: sql<boolean>`${paymentRequests.approvalExpiresAt} <= clock_timestamp()`,
        })
        .from(paymentRequests)
        .where(eq(paymentRequests.id, p.id));
    if (late) throw expired();
}

// Under the account and request locks: exactly one of approve, reject and the expiry sweep wins.
const decide = (
    db: Database,
    p: Payment,
    fn: (tx: Database) => Promise<unknown>,
) =>
    withPayment(db, p.accountId, p.requestId, async (tx, cur) => {
        await assertPending(tx, cur!);
        await fn(tx);
    });

/**
 * awaiting_approval -> queued with the owner's signature and a submit job, in one transaction. The contract
 * checks the signature, in an eth_call of the stored intent: the client sends nothing but the signature.
 * A signature that is refused here is neither stored nor logged.
 */
export async function approve(
    db: Database,
    client: PublicClient,
    id: string,
    ownerSig: Hex,
) {
    const a = await getApproval(db, id);
    await assertPending(db, a.p);
    const revert = await simulateApproval(client, approvalIntent(a), ownerSig);
    if (revert === "InvalidSignature")
        throw new AppError(
            "Not a signature of this payment by the account owner",
            400,
            "bad_signature",
        );
    if (revert)
        throw new AppError(
            `Payment would fail onchain: ${revert}`,
            409,
            "simulation_failed",
        );
    await decide(db, a.p, async (tx) => {
        await tx
            .update(paymentRequests)
            .set({
                state: "queued",
                reason: null,
                ownerSig,
                updatedAt: sql`now()`,
            })
            .where(eq(paymentRequests.id, id));
        await tx
            .insert(jobs)
            .values({ type: SUBMIT_PAYMENT, payload: { paymentId: id } });
    });
}

export async function reject(db: Database, id: string) {
    const { p } = await getApproval(db, id);
    await decide(db, p, (tx) =>
        tx
            .update(paymentRequests)
            .set({
                state: "rejected",
                reason: OWNER_REJECTED,
                updatedAt: sql`now()`,
            })
            .where(eq(paymentRequests.id, id)),
    );
}

// awaiting_approval -> expired. One statement: Postgres re-checks the state after waiting for a row lock,
// so an approval that committed first is left alone.
export const sweepExpired = (db: Database) =>
    db
        .update(paymentRequests)
        .set({ state: "expired", updatedAt: sql`now()` })
        .where(
            and(
                eq(paymentRequests.state, "awaiting_approval"),
                sql`${paymentRequests.approvalExpiresAt} <= now()`,
            ),
        );
