import { and, eq, sql } from "drizzle-orm";
import { ledgerEntries, ledgerTransactions } from "../db/schema.js";
import type { Database } from "./intake.js";

// Ported from NAR postLedger. Balance is enforced per token (asset): USDC and ETH never net against each other.
// "account" = funds held in an AgentAccount (balance = debits - credits).
// "external" = owner, recipient or the chain outside our accounts. "hot_wallet" = D6 payer EOA.
export interface LedgerLine {
    account: "account" | "external" | "hot_wallet";
    accountId?: string; // accounts.id, set for "account" (and the hot wallet's owning account)
    token: string; // address(0) = ETH
    direction: "debit" | "credit";
    amount: bigint;
}

// Double-entry: per token, debits must equal credits. Zero lines are skipped.
// Returns the transaction id, or null if nothing was posted (all-zero lines, or a replayed sourceKey).
export async function postLedger(
    tx: Database,
    t: {
        type: string;
        sourceKey: string;
        referenceType?: string;
        referenceId?: string;
        lines: LedgerLine[];
    },
): Promise<string | null> {
    const lines = t.lines.filter((l) => l.amount !== 0n);
    if (lines.some((l) => l.amount < 0n))
        throw new Error("ledger: negative line");
    const net = new Map<string, bigint>();
    for (const l of lines)
        net.set(
            l.token,
            (net.get(l.token) ?? 0n) +
                (l.direction === "debit" ? l.amount : -l.amount),
        );
    if ([...net.values()].some((v) => v !== 0n))
        throw new Error("ledger: unbalanced transaction");
    if (lines.length === 0) return null;

    // Replay: the unique sourceKey makes this insert a no-op, so no entries are added twice.
    // One DB transaction (a savepoint inside a caller's): a failed entries insert must not leave the sourceKey taken.
    return tx.transaction(async (db) => {
        const [row] = await db
            .insert(ledgerTransactions)
            .values({
                type: t.type,
                sourceKey: t.sourceKey,
                referenceType: t.referenceType ?? null,
                referenceId: t.referenceId ?? null,
            })
            .onConflictDoNothing({ target: ledgerTransactions.sourceKey })
            .returning({ id: ledgerTransactions.id });
        if (!row) return null;

        await db.insert(ledgerEntries).values(
            lines.map((l) => ({
                transactionId: row.id,
                accountType: l.account,
                accountId: l.accountId ?? null,
                token: l.token,
                direction: l.direction,
                amount: l.amount.toString(),
            })),
        );
        return row.id;
    });
}

export interface Move {
    sourceKey: string; // "<txHash>:<logIndex>" for chain events, "payment:<id>" otherwise
    accountId: string;
    token: string;
    amount: bigint;
}

// Account funds move to or from `other`; each is one balanced entry pair in one token.
const move = (
    tx: Database,
    type: string,
    m: Move,
    into: boolean,
    other: LedgerLine["account"],
    ref?: { referenceType: string; referenceId: string },
) =>
    postLedger(tx, {
        type,
        sourceKey: m.sourceKey,
        ...ref,
        lines: [
            {
                account: "account",
                accountId: m.accountId,
                token: m.token,
                direction: into ? "debit" : "credit",
                amount: m.amount,
            },
            {
                account: other,
                accountId: other === "hot_wallet" ? m.accountId : undefined,
                token: m.token,
                direction: into ? "credit" : "debit",
                amount: m.amount,
            },
        ],
    });

// Owner funding: USDC Transfer into the account, or ETH Received (D21).
export const postFunding = (tx: Database, m: Move) =>
    move(tx, "funding", m, true, "external");

// Payment: account -> recipient. Reference is the payment request; none for a Paid we did not request.
export const postPayment = (tx: Database, m: Move & { paymentId?: string }) =>
    move(
        tx,
        "payment",
        m,
        false,
        "external",
        m.paymentId
            ? { referenceType: "payment_request", referenceId: m.paymentId }
            : undefined,
    );

export const postWithdrawal = (tx: Database, m: Move) =>
    move(tx, "withdrawal", m, false, "external");

// Hot-wallet top-up (D6): a pay() from the account to the agent's hot wallet. sourceKey: "payment:<id>", same as postPayment.
export const postHotWalletTopUp = (
    tx: Database,
    m: Move & { paymentId?: string },
) =>
    move(
        tx,
        "hot_wallet_topup",
        m,
        false,
        "hot_wallet",
        m.paymentId
            ? { referenceType: "payment_request", referenceId: m.paymentId }
            : undefined,
    );

// Hot-wallet refund (M7): a USDC Transfer from an agent's hot wallet back into an account.
export const postHotWalletRefund = (tx: Database, m: Move) =>
    move(tx, "hot_wallet_refund", m, true, "hot_wallet");

// Balance is always a sum of entries, never a stored counter.
export async function accountBalance(
    tx: Database,
    accountId: string,
    token: string,
): Promise<bigint> {
    const [r] = await tx
        .select({
            v: sql<string>`coalesce(sum(case when ${ledgerEntries.direction} = 'debit' then ${ledgerEntries.amount} else -${ledgerEntries.amount} end), 0)`,
        })
        .from(ledgerEntries)
        .where(
            and(
                eq(ledgerEntries.accountType, "account"),
                eq(ledgerEntries.accountId, accountId),
                eq(ledgerEntries.token, token),
            ),
        );
    return BigInt(r.v);
}
