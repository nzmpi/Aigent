// Intake on real Postgres: rules end to end, window cap and idempotency under concurrency.
import { and, eq, sql } from "drizzle-orm";
import * as s from "../src/db/schema.js";
import {
    intakePayment as intake,
    MAX_PENDING_APPROVALS,
    moveWindow,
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

const tooMany = (r: { state: string; reason: string | null }) =>
    r.state === "rejected" && r.reason === "too_many_pending_approvals";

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
    // While one waits, D31 holds later payments to R: expire them, so the caps are tested alone.
    const expireWaiting = () =>
        db
            .update(s.paymentRequests)
            .set({ state: "expired" })
            .where(eq(s.paymentRequests.state, "awaiting_approval"));
    await expireWaiting();
    ok(
        (await states({ amount: 99n })) === "queued:null" &&
            (await states({ amount: 42n })) ===
                "awaiting_approval:over_window_cap",
        "over window cap: awaiting_approval",
    );
    ok((await reserved(a2.id, USDC)) === 209n, "reserved 209 of 250");
    await expireWaiting();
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
    const [other] = await db
        .insert(s.agents)
        .values({ agentId: "0x" + "cd".repeat(32), name: "other" })
        .returning();
    await rejects(
        intakePayment(db, req({ agentId: other.id }), W),
        "account of another agent: 404",
        "not_found",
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
        race.filter(
            (r) =>
                r.state === "awaiting_approval" &&
                r.reason === "over_window_cap",
        ).length === MAX_PENDING_APPROVALS &&
            race.filter(tooMany).length === 35 - MAX_PENDING_APPROVALS,
        "race: the rest await approval for the window cap, up to 20, then are refused",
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

    // D31 hold after reject: agents b1 (two accounts), b2, with room for many in-cap payments.
    const R2 = "0x" + "55".repeat(20); // allowlisted too
    const R3 = "0x" + "77".repeat(20); // allowlisted too
    const H = "0x" + "66".repeat(20); // b1's x402 hot wallet, allowlisted
    const mkAgent = async (k: string, nonce: number, agentId?: string) => {
        const [ag] = agentId
            ? [{ id: agentId }]
            : await db
                  .insert(s.agents)
                  .values({ agentId: "0x" + k.repeat(32), name: "b" + k })
                  .returning();
        const [ac] = await db
            .insert(s.accounts)
            .values({
                agentId: ag.id,
                owner: "0x" + "99".repeat(20),
                nonce: String(nonce),
                address: "0x" + String(nonce).repeat(40).slice(0, 40),
            })
            .returning();
        for (const token of [USDC, ETH]) {
            await db.insert(s.accountPolicies).values({
                accountId: ac.id,
                token,
                allowed: true,
                maxPerPayment: "100",
                maxPerWindow: "100000",
                hardCeiling: "1000",
            });
            for (const recipient of [R, R2, R3, H])
                await db
                    .insert(s.accountRecipients)
                    .values({ accountId: ac.id, token, recipient });
        }
        return { agentId: ag.id, accountId: ac.id };
    };
    const b1 = await mkAgent("c1", 7);
    const b2 = await mkAgent("c2", 8);
    const b1x = await mkAgent("", 9, b1.agentId); // b1's second account
    let amt = 0n; // a new amount each time, so the repeat rule (D29) never fires here
    const pay = (o: Partial<PaymentInput> = {}) =>
        intakePayment(db, req({ ...b1, amount: 50n + ++amt, ...o }), W);
    // The owner rejects 300 (over the per-payment cap) on the approval page.
    const big = await pay({ amount: 300n });
    ok(big.state === "awaiting_approval", "D31: 300 goes to approval");
    const setRow = (id: string, set: Record<string, unknown>) =>
        db
            .update(s.paymentRequests)
            .set({ ...set, updatedAt: sql`now()` })
            .where(eq(s.paymentRequests.id, id));
    await setRow(big.id, { state: "rejected", reason: "owner_rejected" });
    const part = await pay();
    ok(
        part.state === "awaiting_approval" &&
            part.reason === "recent_owner_reject" &&
            part.windowIndex === null,
        "D31: in-cap part after the owner's reject: approval",
    );
    ok(
        (await pay({ accountId: b1x.accountId })).reason ===
            "recent_owner_reject",
        "D31: another account of the same agent: held",
    );
    ok(
        (await pay({ recipient: R.toUpperCase().replace("0X", "0x") }))
            .reason === "recent_owner_reject",
        "D31: address case ignored",
    );
    ok(
        (await pay({ recipient: R2 })).state === "queued",
        "D31: other recipient pays",
    );
    ok((await pay({ token: ETH })).state === "queued", "D31: other token pays");
    ok(
        (await pay({ ...b2 })).state === "queued",
        "D31: other agent, same recipient and token, pays",
    );
    // x402: the real recipient is payTo, the onchain one the hot wallet.
    const x402 = (payTo: string) =>
        pay({ recipient: H, x402: { payTo, url: "http://x/y" } });
    ok(
        (await x402(R)).reason === "recent_owner_reject",
        "D31: x402 with payTo = rejected recipient: approval",
    );
    ok((await x402(R2)).state === "queued", "D31: x402 to another payTo pays");
    await expireWaiting(); // the held parts above, so only the reject holds
    // After 24 h (DB clock: reject time vs the request's created_at) it pays again.
    await db
        .update(s.paymentRequests)
        .set({ updatedAt: sql`now() - interval '24 hours 1 minute'` })
        .where(eq(s.paymentRequests.id, big.id));
    ok((await pay()).state === "queued", "D31: after 24 h: pays");
    // Only the owner's reject counts: expiry, a policy reject or a failure don't.
    for (const [state, reason] of [
        ["expired", "over_payment_cap"],
        ["rejected", "over_hard_ceiling"],
        ["failed", "reverted onchain: 0x1"],
    ]) {
        const r = await pay({ recipient: R2, amount: 300n });
        await setRow(r.id, { state, reason });
        ok(
            (await pay({ recipient: R2 })).state === "queued",
            `D31: ${state} (${reason}) doesn't hold`,
        );
    }
    // x402 reject holds later direct payments to its payTo.
    const xr = await pay({
        recipient: H,
        amount: 300n,
        x402: { payTo: R2, url: "http://x/z" },
    });
    await setRow(xr.id, { state: "rejected", reason: "owner_rejected" });
    ok(
        (await pay({ recipient: R2 })).reason === "recent_owner_reject",
        "D31: owner's reject of an x402 payment holds direct payments to its payTo",
    );

    // D31 extension: while the big one waits for the owner, varied in-cap parts go to approval too.
    const big3 = await pay({ recipient: R3, amount: 300n });
    const parts = [];
    for (const amount of [100n, 99n, 98n])
        parts.push(await pay({ recipient: R3, amount }));
    ok(
        big3.reason === "over_payment_cap" &&
            parts.every(
                (p) =>
                    p.state === "awaiting_approval" &&
                    p.reason === "pending_approval",
            ),
        "D31 pending: parts of 100, 99, 98 while the big one waits: approval",
    );
    ok(
        (await pay({ recipient: R3, amount: 97n, accountId: b1x.accountId }))
            .reason === "pending_approval",
        "D31 pending: another account of the same agent: held",
    );
    ok(
        (await pay({ recipient: R3, amount: 96n, ...b2 })).state === "queued",
        "D31 pending: another agent pays",
    );
    ok(
        (await pay({ recipient: R3, amount: 95n, token: ETH })).state ===
            "queued",
        "D31 pending: another token pays",
    );
    // The owner approves the big one; the held parts expire.
    await setRow(big3.id, { state: "queued", reason: null });
    await expireWaiting();
    ok(
        (await pay({ recipient: R3, amount: 94n })).state === "queued",
        "D31 pending: once the big one is approved, a part pays",
    );
    const big4 = await pay({ recipient: R3, amount: 301n });
    await setRow(big4.id, { state: "expired" });
    ok(
        (await pay({ recipient: R3, amount: 93n })).state === "queued",
        "D31 pending: once the big one expired, a part pays",
    );
    // Race: a big one still `received` (being decided, e.g. in its AI check) holds parts sent with it.
    const nodeDown = async () => {
        throw new Error("node down");
    };
    const inFlight = await intake(
        db,
        req({ ...b1, recipient: R3, amount: 302n }),
        nodeDown,
    );
    ok(
        inFlight.state === "received" &&
            (await pay({ recipient: R3, amount: 92n })).reason ===
                "pending_approval",
        "D31 pending: big one still being decided: part held",
    );
    await setRow(inFlight.id, { state: "expired" });
    await expireWaiting(); // the held part
    // An in-cap one still being decided doesn't hold: parallel honest payments both pay.
    const smallInFlight = await intake(
        db,
        req({ ...b1, recipient: R3, amount: 91n }),
        nodeDown,
    );
    ok(
        smallInFlight.state === "received" &&
            (await pay({ recipient: R3, amount: 90n })).state === "queued",
        "D31 pending: in-cap payment still being decided: doesn't hold",
    );

    // At most 20 waiting per agent: 30 at once over two accounts, which don't share the account lock.
    await expireWaiting();
    const flood = await Promise.all(
        Array.from({ length: 30 }, (_, j) =>
            pay({
                recipient: R3,
                amount: 400n + BigInt(j),
                ...(j % 2 ? b1x : {}),
            }),
        ),
    );
    const held = flood.filter((r) => r.state === "awaiting_approval");
    ok(
        held.length === MAX_PENDING_APPROVALS &&
            flood.filter(tooMany).length === 10,
        `pending cap: 20 of 30 concurrent requests wait, the rest are refused (${held.length})`,
    );
    const inCap = await pay({ token: ETH, amount: 88n });
    const inCap2 = await pay({ token: ETH, amount: 87n });
    ok(
        inCap.state === "queued" && inCap2.state === "queued",
        "pending cap: in-cap payments still pay",
    );
    ok(
        (await pay({ ...b2, amount: 300n })).state === "awaiting_approval",
        "pending cap: another agent can still ask",
    );
    // A queued payment whose new window is full cannot pass the cap either.
    const noRoom = (maxPerWindow: string) =>
        db
            .update(s.accountPolicies)
            .set({ maxPerWindow })
            .where(
                and(
                    eq(s.accountPolicies.accountId, b1.accountId),
                    eq(s.accountPolicies.token, ETH),
                ),
            );
    await noRoom("1");
    await db.transaction((tx) =>
        moveWindow(tx, inCap, W + 1n, (W + 1n) * 86_400n),
    );
    const [moved] = await db
        .select()
        .from(s.paymentRequests)
        .where(eq(s.paymentRequests.id, inCap.id));
    ok(
        tooMany(moved) && moved.windowIndex === null,
        "pending cap: a payment moved to a full window is refused, no reservation",
    );
    // One expires: one place is free. It is taken in a transaction still open while the other account asks.
    await setRow(held[0].id, { state: "expired" });
    let took: string | undefined;
    let late: ReturnType<typeof pay> | undefined;
    await db.transaction(async (tx) => {
        took = await moveWindow(tx, inCap2, W + 1n, (W + 1n) * 86_400n);
        late = pay({ recipient: R3, amount: 450n, ...b1x });
        await new Promise((r) => setTimeout(r, 500));
    });
    ok(
        took === "awaiting_approval" && tooMany((await late)!),
        "pending cap: a freed place is taken once, also by two accounts at the same time",
    );
    await noRoom("100000");
    await expireWaiting();
    ok(
        (await pay({ recipient: R3, amount: 89n })).state === "queued",
        "pending cap: a refusal is not an owner reject (no 24 h hold)",
    );
} finally {
    await drop();
}
