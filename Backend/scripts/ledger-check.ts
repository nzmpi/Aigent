// Ledger on real Postgres: balance per token, replay idempotency, balance sums.
import { count, eq } from "drizzle-orm";
import * as s from "../src/db/schema.js";
import {
    accountBalance,
    postFunding,
    postHotWalletTopUp,
    postLedger,
    postPayment,
    postWithdrawal,
} from "../src/services/ledger.js";
import { freshDb, ok } from "./lib/harness.js";

const ETH = "0x0000000000000000000000000000000000000000";
const USDC = "0x" + "11".repeat(20);

const throws = async (p: Promise<unknown>, m: string, re: RegExp) => {
    try {
        await p;
    } catch (e) {
        if (re.test(String(e))) return console.log("ok  " + m);
        throw new Error(`FAIL ${m}: got ${String(e)}`);
    }
    throw new Error("FAIL (no error) " + m);
};

const { db, drop } = await freshDb();
try {
    const [agent] = await db
        .insert(s.agents)
        .values({ agentId: "0x" + "ab".repeat(32), name: "a1" })
        .returning();
    const [acc] = await db
        .insert(s.accounts)
        .values({
            agentId: agent.id,
            owner: "0x" + "99".repeat(20),
            nonce: "1",
            address: "0x" + "44".repeat(20),
        })
        .returning();
    const A = acc.id;
    const rows = async () =>
        (await db.select({ n: count() }).from(s.ledgerTransactions))[0].n;
    const line = (
        token: string,
        direction: "debit" | "credit",
        amount: bigint,
    ) => ({
        account: "external" as const,
        token,
        direction,
        amount,
    });

    await throws(
        postLedger(db, {
            type: "t",
            sourceKey: "u1",
            lines: [line(USDC, "debit", 5n), line(USDC, "credit", 4n)],
        }),
        "unbalanced rejected",
        /unbalanced/,
    );
    await throws(
        postLedger(db, {
            type: "t",
            sourceKey: "u2",
            lines: [line(USDC, "debit", 5n), line(ETH, "credit", 5n)],
        }),
        "equal amounts across USDC and ETH rejected",
        /unbalanced/,
    );
    await throws(
        postLedger(db, {
            type: "t",
            sourceKey: "u3",
            lines: [
                line(USDC, "debit", 5n),
                line(USDC, "credit", 5n),
                line(ETH, "debit", 3n),
                line(ETH, "credit", 2n),
            ],
        }),
        "one token unbalanced while the other balances rejected",
        /unbalanced/,
    );
    await throws(
        postLedger(db, {
            type: "t",
            sourceKey: "u4",
            lines: [line(USDC, "debit", -5n), line(USDC, "credit", -5n)],
        }),
        "negative line rejected",
        /negative/,
    );
    ok((await rows()) === 0, "rejected postings leave no rows");
    ok(
        (await postLedger(db, {
            type: "t",
            sourceKey: "u5",
            lines: [line(USDC, "debit", 0n), line(USDC, "credit", 0n)],
        })) === null,
        "zero lines skipped",
    );

    const before = await rows();
    const ghost = "00000000-0000-4000-8000-000000000000";
    const bad = {
        type: "t",
        sourceKey: "0xbad:0",
        lines: [
            {
                account: "account" as const,
                accountId: ghost,
                token: USDC,
                direction: "debit" as const,
                amount: 5n,
            },
            line(USDC, "credit", 5n),
        ],
    };
    await throws(
        postLedger(db, bad),
        "unknown accountId throws",
        /foreign key|violates|Failed query/i,
    );
    ok((await rows()) === before, "failed entries insert leaves no header row");
    ok(
        (await postLedger(db, {
            ...bad,
            lines: [{ ...bad.lines[0], accountId: A }, bad.lines[1]],
        })) !== null,
        "retry with valid line posts",
    );
    ok((await accountBalance(db, A, USDC)) === 5n, "retry balance");
    await postWithdrawal(db, {
        sourceKey: "0xbad:1",
        accountId: A,
        token: USDC,
        amount: 5n,
    });

    const f1 = {
        sourceKey: "0xaa:0",
        accountId: A,
        token: USDC,
        amount: 1000n,
    };
    ok((await postFunding(db, f1)) !== null, "USDC funding posted");
    ok(
        (await postFunding(db, f1)) === null,
        "replay of same source event posts nothing",
    );
    ok((await rows()) === before + 3, "replay left one transaction");
    ok(
        (await accountBalance(db, A, USDC)) === 1000n,
        "balance not doubled by replay",
    );

    await postFunding(db, {
        sourceKey: "0xbb:3",
        accountId: A,
        token: ETH,
        amount: 7n,
    });
    ok((await accountBalance(db, A, ETH)) === 7n, "ETH balance separate");
    ok(
        (await accountBalance(db, A, USDC)) === 1000n,
        "USDC balance unchanged by ETH funding",
    );

    const [pr] = await db
        .insert(s.paymentRequests)
        .values({
            agentId: agent.id,
            accountId: A,
            idempotencyKey: "k",
            requestHash: "h",
            requestId: "0x" + "00".repeat(32),
            token: USDC,
            recipient: "0x" + "22".repeat(20),
            amount: "100",
            purpose: "p",
            state: "confirmed",
        })
        .returning();
    await postPayment(db, {
        sourceKey: "payment:" + pr.id,
        paymentId: pr.id,
        accountId: A,
        token: USDC,
        amount: 100n,
    });
    await postWithdrawal(db, {
        sourceKey: "0xcc:1",
        accountId: A,
        token: USDC,
        amount: 50n,
    });
    const [topPr] = await db
        .insert(s.paymentRequests)
        .values({
            agentId: agent.id,
            accountId: A,
            idempotencyKey: "k-top",
            requestHash: "h2",
            requestId: "0x" + "01".repeat(32),
            token: USDC,
            recipient: "0x" + "55".repeat(20), // the hot wallet
            amount: "25",
            purpose: "top-up",
            state: "confirmed",
        })
        .returning();
    const top = {
        sourceKey: "payment:" + topPr.id,
        paymentId: topPr.id,
        accountId: A,
        token: USDC,
        amount: 25n,
    };
    ok((await postHotWalletTopUp(db, top)) !== null, "top-up posted");
    ok(
        (await postPayment(db, top)) === null,
        "same payment as postPayment: same key, no double debit",
    );
    const [topTx] = await db
        .select()
        .from(s.ledgerTransactions)
        .where(eq(s.ledgerTransactions.sourceKey, top.sourceKey));
    ok(
        topTx.referenceId === topPr.id &&
            topTx.referenceType === "payment_request",
        "top-up keeps the payment_request reference",
    );
    await postWithdrawal(db, {
        sourceKey: "0xee:0",
        accountId: A,
        token: ETH,
        amount: 2n,
    });
    ok(
        (await accountBalance(db, A, USDC)) === 825n,
        "USDC balance = 1000 - 100 - 50 - 25",
    );
    ok((await accountBalance(db, A, ETH)) === 5n, "ETH balance = 7 - 2");

    const entries = await db.select().from(s.ledgerEntries);
    const net = new Map<string, bigint>();
    for (const e of entries)
        net.set(
            e.token,
            (net.get(e.token) ?? 0n) +
                (e.direction === "debit" ? 1n : -1n) * BigInt(e.amount),
        );
    ok(
        [...net.values()].every((v) => v === 0n) && net.size === 2,
        "all entries net to zero per token",
    );

    const same = await Promise.all(
        Array.from({ length: 10 }, () =>
            postFunding(db, {
                sourceKey: "0xff:9",
                accountId: A,
                token: USDC,
                amount: 10n,
            }),
        ),
    );
    ok(
        same.filter((r) => r !== null).length === 1,
        "concurrent replay posts once",
    );
    ok(
        (await accountBalance(db, A, USDC)) === 835n,
        "balance after concurrent replay",
    );
} finally {
    await drop();
}
