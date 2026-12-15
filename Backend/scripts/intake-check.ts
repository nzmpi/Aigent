// Intake on real Postgres: rules end to end, window cap and idempotency under concurrency.
import { and, eq } from "drizzle-orm";
import * as s from "../src/db/schema.js";
import {
    intakePayment as intake,
    type Database,
    type PaymentInput,
} from "../src/services/intake.js";
import { freshDb, ok, rejects } from "./lib/harness.js";

const ETH = "0x0000000000000000000000000000000000000000";
const USDC = "0x" + "11".repeat(20);
const R = "0x" + "22".repeat(20); // allowlisted
const X = "0x" + "33".repeat(20); // not allowlisted
const W = 20_000n; // windowIndex
const intakePayment = (d: Database, i: PaymentInput, w: bigint) =>
    intake(d, i, w * 86_400n);

const { db, drop } = await freshDb();
try {
    const [agent] = await db
        .insert(s.agents)
        .values({ agentId: "0x" + "ab".repeat(32), name: "a1" })
        .returning();
    const mkAccount = async (nonce: number) => {
        const [a] = await db
            .insert(s.accounts)
            .values({
                agentId: agent.id,
                owner: "0x" + "99".repeat(20),
                nonce: String(nonce),
                address: "0x" + String(nonce).repeat(40).slice(0, 40),
            })
            .returning();
        for (const token of [USDC, ETH]) {
            await db.insert(s.accountPolicies).values({
                accountId: a.id,
                token,
                allowed: true,
                maxPerPayment: "100",
                maxPerWindow: "250",
                hardCeiling: "1000",
            });
            await db
                .insert(s.accountRecipients)
                .values({ accountId: a.id, token, recipient: R });
        }
        return a;
    };
    const a1 = await mkAccount(1);
    const a2 = await mkAccount(2);

    let n = 0;
    const req = (o: Partial<PaymentInput> = {}): PaymentInput => ({
        agentId: agent.id,
        accountId: a1.id,
        idempotencyKey: "k" + ++n,
        token: USDC,
        recipient: R,
        amount: 10n,
        purpose: "test",
        ...o,
    });
    const reserved = async (accountId: string, token: string, w = W) => {
        const [r] = await db
            .select()
            .from(s.reservations)
            .where(
                and(
                    eq(s.reservations.accountId, accountId),
                    eq(s.reservations.token, token),
                    eq(s.reservations.windowIndex, w),
                ),
            );
        return BigInt(r?.reserved ?? 0);
    };

    // Rules end to end (account a2, so a1's window stays clean for the race).
    const q = await intakePayment(
        db,
        req({ accountId: a2.id, amount: 100n }),
        W,
    );
    ok(q.state === "queued" && q.windowIndex === W, "within caps: queued");
    ok(
        q.requestId.length === 66 && q.requestHash.length === 64,
        "requestId and hash stored",
    );
    ok((await reserved(a2.id, USDC)) === 100n, "reserved 100");
    const rp = await intakePayment(
        db,
        {
            ...req({ accountId: a2.id, amount: 100n }),
            idempotencyKey: q.idempotencyKey,
        },
        W,
    );
    ok(rp.id === q.id && rp.state === "queued", "same key + body: replay");
    ok((await reserved(a2.id, USDC)) === 100n, "replay reserves nothing");
    await rejects(
        intakePayment(
            db,
            {
                ...req({ accountId: a2.id, amount: 99n }),
                idempotencyKey: q.idempotencyKey,
            },
            W,
        ),
        "same key + other body: 409",
        "idempotency_conflict",
    );
    const states = async (o: Partial<PaymentInput>) => {
        const r = await intakePayment(db, req({ accountId: a2.id, ...o }), W);
        return `${r.state}:${r.reason}`;
    };
    ok(
        (await states({ token: "0x" + "44".repeat(20) })) ===
            "rejected:token_not_allowed",
        "unknown token: rejected",
    );
    ok(
        (await states({ amount: 1001n, recipient: X })) ===
            "rejected:over_hard_ceiling",
        "over hard ceiling: rejected",
    );
    ok(
        (await states({ recipient: X })) ===
            "awaiting_approval:recipient_not_allowlisted",
        "not allowlisted: awaiting_approval",
    );
    ok(
        (await states({ recipient: R.toUpperCase().replace("0X", "0x") })) ===
            "queued:null",
        "address case ignored",
    );
    ok(
        (await states({ amount: 101n })) ===
            "awaiting_approval:over_payment_cap",
        "over per-payment cap: awaiting_approval",
    );
    ok(
        (await states({ amount: 99n })) === "queued:null" &&
            (await states({ amount: 42n })) ===
                "awaiting_approval:over_window_cap",
        "over window cap: awaiting_approval",
    );
    ok((await reserved(a2.id, USDC)) === 209n, "reserved 209 of 250");
    ok(
        (
            await intakePayment(
                db,
                req({ accountId: a2.id, amount: 98n }),
                W + 1n,
            )
        ).state === "queued",
        "next window: queued",
    );
    ok(
        (await states({ token: ETH, amount: 100n })) === "queued:null" &&
            (await reserved(a2.id, ETH)) === 100n,
        "ETH has its own window",
    );
    await rejects(
        intakePayment(db, req({ accountId: a2.id, recipient: ETH }), W),
        "zero recipient: 400",
    );
    await rejects(
        intakePayment(db, req({ amount: 0n }), W),
        "zero amount: 400",
    );
    await rejects(
        intakePayment(
            db,
            req({ agentId: "00000000-0000-0000-0000-000000000000" }),
            W,
        ),
        "account of another agent: 404",
    );
    const inDb = await db
        .select()
        .from(s.paymentRequests)
        .where(eq(s.paymentRequests.state, "received"));
    ok(inDb.length === 0, "no request left in received");

    // Crash after step 2: the row stays `received` with no reservation. A replay finishes it.
    const crashed = req({ accountId: a2.id, amount: 30n });
    const first = await intakePayment(db, crashed, W + 3n);
    await db
        .update(s.paymentRequests)
        .set({ state: "received", reason: null, windowIndex: null })
        .where(eq(s.paymentRequests.id, first.id));
    await db
        .delete(s.reservations)
        .where(eq(s.reservations.windowIndex, W + 3n));
    const resumed = await intakePayment(db, crashed, W + 3n);
    ok(
        resumed.id === first.id &&
            resumed.state === "queued" &&
            resumed.windowIndex === W + 3n,
        "replay finishes a request left in received",
    );
    ok(
        (await reserved(a2.id, USDC, W + 3n)) === 30n,
        "replay of received takes the reservation",
    );

    // Race 1: 60 concurrent distinct requests of 10 vs cap 250 on a1, each to its own recipient (D29 repeat rule).
    const to = (j: number) =>
        "0x" + (0x5000 + j).toString(16).padStart(40, "0");
    await db.insert(s.accountRecipients).values(
        Array.from({ length: 60 }, (_, j) => ({
            accountId: a1.id,
            token: USDC,
            recipient: to(j),
        })),
    );
    const race = await Promise.all(
        Array.from({ length: 60 }, (_, j) =>
            intakePayment(db, req({ recipient: to(j) }), W),
        ),
    );
    const queued = race.filter((r) => r.state === "queued").length;
    ok(queued === 25, `race: exactly 25 of 60 queued (got ${queued})`);
    ok(
        race.every(
            (r) =>
                r.state === "queued" ||
                (r.state === "awaiting_approval" &&
                    r.reason === "over_window_cap"),
        ),
        "race: the rest await approval for the window cap",
    );
    ok((await reserved(a1.id, USDC)) === 250n, "race: reserved == cap");

    // Race 2: same key + same body, 30 at once, on a fresh window.
    const same = req({ amount: 11n });
    const twins = await Promise.all(
        Array.from({ length: 30 }, () => intakePayment(db, same, W + 5n)),
    );
    ok(
        new Set(twins.map((r) => r.id)).size === 1 &&
            twins.every((r) => r.state === "queued"),
        "idempotency race: one request, all callers see queued",
    );
    ok(
        (await reserved(a1.id, USDC, W + 5n)) === 11n,
        "idempotency race: reserved once",
    );

    // Race 3: same key, different bodies: exactly one wins, the rest get 409.
    const key = "conflict-key";
    const mixed = await Promise.allSettled(
        Array.from({ length: 20 }, (_, j) =>
            intakePayment(
                db,
                req({ idempotencyKey: key, amount: BigInt(j + 1) }),
                W + 6n,
            ),
        ),
    );
    const won = mixed.filter((r) => r.status === "fulfilled");
    ok(
        won.length === 1 &&
            mixed.every(
                (r) =>
                    r.status === "fulfilled" ||
                    (r.reason as { status?: number }).status === 409,
            ),
        "conflict race: one winner, 19 x 409",
    );
} finally {
    await drop();
}
