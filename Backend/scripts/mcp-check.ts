// MCP server over real HTTP with a real MCP client against real Postgres: keys, rate limit,
// every tool, idempotency, approval, and isolation between agents. Needs DATABASE_URL.
import { Client } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { spawnSync } from "node:child_process";
import { request } from "node:http";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq, inArray, sql } from "drizzle-orm";
import * as s from "../src/db/schema.js";
import { buildApp } from "../src/app.js";
import { createAgentKey } from "../src/services/agentKeys.js";
import { reject, sweepExpired } from "../src/services/approvals.js";
import { sweepReceived } from "../src/services/intake.js";
import { postFunding } from "../src/services/ledger.js";
import { freshDb, ok } from "./lib/harness.js";

const USDC = "0x" + "11".repeat(20);
const ETH = "0x" + "00".repeat(20);
const R = "0x" + "22".repeat(20); // allowlisted
const X = "0x" + "33".repeat(20); // not allowlisted
const W = 20_000n;

const { db, url: dbUrl, drop } = await freshDb();
const mcp = (maxPerMinutePerIp: number) => ({
    db,
    chainTime: async () => W * 86_400n,
    maxPerMinute: 10_000,
    maxPerMinutePerIp,
    usdc: undefined as string | undefined,
});
const start = async (
    max: number,
    deps: Partial<ReturnType<typeof mcp>> = {},
) => {
    const app = buildApp({ ...mcp(max), ...deps });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const port = (app.server.address() as { port: number }).port;
    return { app, url: new URL(`http://127.0.0.1:${port}/mcp`) };
};
const { app, url } = await start(10_000);
const clients: Client[] = [];
const connect = async (key: string) => {
    const c = new Client({ name: "check", version: "1.0.0" });
    await c.connect(
        new StreamableHTTPClientTransport(url, {
            requestInit: { headers: { Authorization: `Bearer ${key}` } },
        }),
    );
    clients.push(c);
    return c;
};
// Tool call -> { err, data }. data is the parsed JSON, or the plain error text.
const call = async (c: Client, name: string, args: Record<string, unknown>) => {
    const r = await c.callTool({ name, arguments: args });
    const t = (r.content as { text: string }[])[0].text;
    return {
        err: !!r.isError,
        text: t,
        data: r.isError ? undefined : JSON.parse(t),
    };
};
const rpc = (auth?: string) =>
    fetch(url, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...(auth ? { authorization: auth } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });

try {
    let n = 0;
    const mkAgent = async (name: string, nAccounts: number) => {
        const [a] = await db
            .insert(s.agents)
            .values({
                agentId: "0x" + (++n).toString(16).padStart(64, "0"),
                name,
                owner: "0x" + "99".repeat(20),
            })
            .returning();
        const accts = [];
        for (let i = 0; i < nAccounts; i++) {
            const [acc] = await db
                .insert(s.accounts)
                .values({
                    agentId: a.id,
                    owner: "0x" + "99".repeat(20),
                    nonce: String(n * 10 + i),
                    address: "0x" + (n * 10 + i).toString(16).padStart(40, "0"),
                })
                .returning();
            await db.insert(s.accountPolicies).values({
                accountId: acc.id,
                token: USDC,
                allowed: true,
                maxPerPayment: "100",
                maxPerWindow: "250",
                hardCeiling: "1000",
            });
            await db
                .insert(s.accountRecipients)
                .values({ accountId: acc.id, token: USDC, recipient: R });
            accts.push(acc);
        }
        return { agent: a, accts, key: await createAgentKey(db, a.id) };
    };
    const A = await mkAgent("a", 1);
    const B = await mkAgent("b", 1);
    const C = await mkAgent("c", 2);
    await postFunding(db, {
        sourceKey: "f1",
        accountId: A.accts[0].id,
        token: USDC,
        amount: 5000n,
    });

    // Key is stored only as a hash.
    const [row] = await db.select().from(s.agents);
    ok(
        row.apiKeyHash!.length === 64 && !A.key.includes(row.apiKeyHash!),
        "key stored as sha256 hex",
    );

    // Missing, wrong, revoked key: 401, same body.
    const bad = [
        await rpc(),
        await rpc("Bearer nope"),
        await rpc("Basic " + A.key),
    ];
    ok(
        bad.every((r) => r.status === 401),
        "missing/wrong key: 401",
    );
    const rv = await mkAgent("revoked", 1);
    ok((await rpc(`Bearer ${rv.key}`)).status === 200, "valid key: 200");
    const revoke = (agentId: string) =>
        spawnSync(
            process.execPath,
            ["--import", "tsx", "scripts/agent-key.ts", "--revoke", agentId],
            { env: { ...process.env, DATABASE_URL: dbUrl }, encoding: "utf8" },
        );
    ok(revoke(rv.agent.agentId).status === 0, "agent-key --revoke");
    ok((await rpc(`Bearer ${rv.key}`)).status === 401, "revoked key: 401");
    ok(
        revoke(rv.agent.agentId).stderr.includes("has no key") &&
            revoke("0x" + "f".repeat(64)).stderr.includes("no such agent"),
        "--revoke says when there is no key or no agent",
    );
    const old = await createAgentKey(db, rv.agent.id);
    const fresh = await createAgentKey(db, rv.agent.id);
    ok(
        (await rpc(`Bearer ${old}`)).status === 401 &&
            (await rpc(`Bearer ${fresh}`)).status === 200,
        "new key replaces the old one",
    );

    const a = await connect(A.key);
    const b = await connect(B.key);
    const c = await connect(C.key);
    const tools = (await a.listTools()).tools.map((t) => t.name).sort();
    ok(
        tools.join() === "get_balance,get_payment,get_policy,request_payment",
        "four tools",
    );

    // get_balance, get_policy.
    const bal = await call(a, "get_balance", {});
    ok(
        bal.data.account === A.accts[0].address &&
            bal.data.balances.some(
                (x: { token: string; balance: string }) =>
                    x.token === USDC && x.balance === "5000",
            ),
        "get_balance reads the ledger as strings",
    );
    // A second token with its own recipient: it must not show under USDC.
    const T2 = "0x" + "44".repeat(20);
    await db.insert(s.accountPolicies).values({
        accountId: A.accts[0].id,
        token: T2,
        allowed: true,
        maxPerPayment: "7",
        maxPerWindow: "8",
    });
    await db
        .insert(s.accountRecipients)
        .values({ accountId: A.accts[0].id, token: T2, recipient: X });
    const pol = await call(a, "get_policy", {});
    const pu = pol.data.tokens.find((t: { token: string }) => t.token === USDC);
    const p2 = pol.data.tokens.find((t: { token: string }) => t.token === T2);
    ok(
        pu.max_per_payment === "100" &&
            pu.max_per_window === "250" &&
            pu.allowed_recipients.join() === R &&
            p2.allowed_recipients.join() === X &&
            !("hard_ceiling" in pu),
        "get_policy: per-token caps and recipients",
    );

    // Symbol and decimals come from our config: ETH always, USDC only when `usdc` is set (any letter case).
    ok(
        pu.symbol === undefined && pu.decimals === undefined,
        "no USDC_ADDRESS: token has no symbol",
    );
    const D = await mkAgent("d", 1);
    const AB = "0x" + "ab".repeat(20);
    await db.insert(s.accountPolicies).values([
        {
            accountId: D.accts[0].id,
            token: ETH,
            allowed: true,
            maxPerPayment: "1",
            maxPerWindow: "1",
        },
        {
            accountId: D.accts[0].id,
            token: AB,
            allowed: true,
            maxPerPayment: "1",
            maxPerWindow: "1",
        },
    ]);
    const withUsdc = await start(10_000, { usdc: "0x" + "AB".repeat(20) });
    try {
        const cd = new Client({ name: "check", version: "1.0.0" });
        await cd.connect(
            new StreamableHTTPClientTransport(withUsdc.url, {
                requestInit: { headers: { Authorization: `Bearer ${D.key}` } },
            }),
        );
        clients.push(cd);
        const dp = (await call(cd, "get_policy", {})).data.tokens;
        const db2 = (await call(cd, "get_balance", {})).data.balances;
        const by = (
            l: { token: string; symbol?: string; decimals?: number }[],
            tk: string,
        ) => l.find((x) => x.token === tk)!;
        ok(
            by(dp, AB).symbol === "USDC" &&
                by(dp, AB).decimals === 6 &&
                by(dp, ETH).symbol === "ETH" &&
                by(dp, ETH).decimals === 18 &&
                by(db2, AB).symbol === "USDC" &&
                by(db2, ETH).decimals === 18,
            "symbol and decimals: USDC (case-insensitive) and ETH, in both tools",
        );
        const cu = await connect(A.key); // A's tokens are on the main server: unknown there
        ok(
            by((await call(cu, "get_policy", {})).data.tokens, T2).symbol ===
                undefined,
            "unknown token: no symbol",
        );
    } finally {
        await withUsdc.app.close();
    }
    // The ETH policy of D does not show under A, and the main server knows ETH without config.
    ok(
        (await call(await connect(D.key), "get_policy", {})).data.tokens.find(
            (x: { token: string }) => x.token === ETH,
        ).symbol === "ETH",
        "no USDC_ADDRESS: ETH still has a symbol",
    );

    // request_payment: queued, idempotent repeat, over cap -> awaiting_approval.
    const pay = (o: Record<string, unknown> = {}) => ({
        idempotency_key: "k1",
        token: USDC,
        recipient: R,
        amount: "50",
        purpose: "test",
        ...o,
    });
    const p1 = await call(a, "request_payment", pay());
    ok(p1.data.state === "queued" && p1.data.amount === "50", "queued");
    const p2r = await call(a, "request_payment", pay());
    ok(p2r.data.payment_id === p1.data.payment_id, "same key, same payment");
    const [stored] = await db
        .select()
        .from(s.paymentRequests)
        .where(eq(s.paymentRequests.id, p1.data.payment_id));
    ok(
        stored.windowIndex === W && stored.purpose === "test",
        "stored window index and purpose",
    );
    const p3 = await call(a, "request_payment", pay({ amount: "51" }));
    ok(
        p3.err && p3.text.includes("different request"),
        "same key, other body: error",
    );
    const over = await call(
        a,
        "request_payment",
        pay({ idempotency_key: "k2", amount: "101" }),
    );
    ok(
        over.data.state === "awaiting_approval" &&
            over.data.reason === "over_payment_cap",
        "over cap: awaiting_approval",
    );
    const rej = await call(
        a,
        "request_payment",
        pay({ idempotency_key: "k3", token: ETH }),
    );
    ok(
        rej.data.state === "rejected" &&
            rej.data.reason === "token_not_allowed",
        "token not allowed: rejected",
    );
    const g = await call(a, "get_payment", {
        payment_id: over.data.payment_id,
    });
    ok(
        g.data.state === "awaiting_approval" && g.data.amount === "101",
        "get_payment",
    );

    // What the agent is told about the approval.
    const ask = async (key: string) =>
        (
            await call(
                a,
                "request_payment",
                pay({ idempotency_key: key, amount: "101" }),
            )
        ).data.payment_id as string;
    const told = async (id: string) =>
        (await call(a, "get_payment", { payment_id: id })).data;
    const w1 = await told(await ask("ap1"));
    ok(
        Date.parse(w1.approval_expires_at) > Date.now() &&
            w1.meaning.includes("Nothing is paid yet"),
        "awaiting approval: tells until when",
    );
    await reject(db, w1.payment_id);
    const w2 = await told(w1.payment_id);
    ok(
        w2.state === "rejected" &&
            w2.reason === "owner_rejected" &&
            w2.meaning.includes("owner refused"),
        "rejected by the owner, not by policy",
    );
    // D31: an in-cap payment to the same recipient and token is now held, and the agent is told why.
    const held = (
        await call(
            a,
            "request_payment",
            pay({ idempotency_key: "ap-split", amount: "33" }),
        )
    ).data;
    ok(
        held.state === "awaiting_approval" &&
            held.reason === "recent_owner_reject" &&
            held.meaning.includes("refused one of your payments"),
        "after the owner's reject: in-cap payment held, agent told why",
    );
    // Move the reject past the 24 h, so the payments below pay.
    await db
        .update(s.paymentRequests)
        .set({ updatedAt: sql`now() - interval '25 hours'` })
        .where(eq(s.paymentRequests.id, w1.payment_id));
    const ex = await ask("ap2");
    await db
        .update(s.paymentRequests)
        .set({ approvalExpiresAt: new Date(0) })
        .where(eq(s.paymentRequests.id, ex));
    await sweepExpired(db);
    const w3 = await told(ex);
    ok(
        w3.state === "expired" &&
            w3.meaning.includes("did not approve in time") &&
            !("approval_expires_at" in w3),
        "expired: told so",
    );
    const aq = await ask("ap3");
    await db
        .update(s.paymentRequests)
        .set({ state: "queued", reason: null, ownerSig: "0x5ec4e7" })
        .where(eq(s.paymentRequests.id, aq));
    const w4 = await call(a, "get_payment", { payment_id: aq });
    ok(
        w4.data.meaning.includes("owner approved") &&
            !w4.text.includes("5ec4e7"),
        "approved: told so, without the owner's signature",
    );
    // Reverted, signature still usable: the same words for approved and session-key payments.
    for (const ownerSig of ["0x5ec4e7", null]) {
        await db
            .update(s.paymentRequests)
            .set({
                state: "submitted",
                reason: "reverted onchain: 0x1",
                signedDeadline: 1_800_000_000n,
                ownerSig,
            })
            .where(eq(s.paymentRequests.id, aq));
        ok(
            (await told(aq)).meaning ===
                "It reverted, but it can still be paid until 2027-01-15T08:00:00.000Z. Do not request it again.",
            `reverted (${ownerSig ? "approved" : "session key"}): told it can still be paid`,
        );
    }

    // Too many waiting for the owner: refused, and the agent is told why.
    const fill = await db
        .insert(s.paymentRequests)
        .values(
            Array.from({ length: 20 }, (_, i) => ({
                agentId: A.agent.id,
                accountId: A.accts[0].id,
                idempotencyKey: "fill" + i,
                requestHash: "h",
                requestId: "fill" + i,
                token: USDC,
                recipient: X,
                amount: "101",
                purpose: "p",
                state: "awaiting_approval" as const,
                approvalDeadline: 1n,
                approvalExpiresAt: new Date(Date.now() + 900_000),
            })),
        )
        .returning({ id: s.paymentRequests.id });
    const many = (
        await call(
            a,
            "request_payment",
            pay({ idempotency_key: "too-many", amount: "102" }),
        )
    ).data;
    ok(
        many.state === "rejected" &&
            many.reason === "too_many_pending_approvals" &&
            many.meaning.includes("20 of your payments already wait"),
        "too many waiting: rejected, agent told why",
    );
    await db.delete(s.paymentRequests).where(
        inArray(
            s.paymentRequests.id,
            fill.map((f) => f.id),
        ),
    );

    // Bad input is rejected at the boundary; nothing is created.
    const before = (await db.select().from(s.paymentRequests)).length;
    for (const [label, o] of [
        ["number amount", { amount: 5 }],
        ["zero amount", { amount: "0" }],
        ["decimal amount", { amount: "1.5" }],
        ["huge amount", { amount: "1" + "0".repeat(78) }],
        ["bad recipient", { recipient: "0x123" }],
        ["bad token", { token: "usdc" }],
        ["empty key", { idempotency_key: "" }],
        ["long purpose", { purpose: "x".repeat(1001) }],
        ["bad account", { account: "nope" }],
        ["NUL in key", { idempotency_key: "a\0b" }],
        ["NUL in purpose", { purpose: "a\0b" }],
    ] as const) {
        const r = await call(
            a,
            "request_payment",
            pay({ idempotency_key: "bad", ...o }),
        );
        ok(r.err, "rejected: " + label);
        if (label.startsWith("NUL"))
            ok(r.text.includes("NUL"), "NUL named in the error");
    }
    ok(
        (await call(a, "get_payment", { payment_id: "x" })).err,
        "rejected: bad payment id",
    );
    ok(
        (await db.select().from(s.paymentRequests)).length === before,
        "bad input created no payment",
    );

    // Accounts: several need `account`; unknown and foreign look the same.
    const amb = await call(c, "get_balance", {});
    ok(
        amb.err && C.accts.every((x) => amb.text.includes(x.address)),
        "several accounts: error lists own addresses",
    );
    ok(
        (await call(c, "get_balance", { account: C.accts[1].address })).data
            .account === C.accts[1].address,
        "several accounts: pick one",
    );
    // Accounts without a policy are skipped (anyone can deploy one): the one left is used.
    const bare = async (agentId: string, nonce: number) => {
        const address = "0x" + String(nonce).padStart(40, "0");
        await db.insert(s.accounts).values({
            agentId,
            owner: "0x" + "99".repeat(20),
            nonce: String(nonce),
            address,
        });
        return address;
    };
    const empty = await bare(B.agent.id, 9001);
    ok(
        (await call(b, "get_balance", {})).data.account ===
            B.accts[0].address &&
            (await call(b, "get_balance", { account: empty })).data.account ===
                empty,
        "one account with a policy, one without: the first is the default, the other needs its address",
    );
    const E = await mkAgent("e", 0);
    await bare(E.agent.id, 9002);
    await bare(E.agent.id, 9003);
    const none = await call(await connect(E.key), "get_balance", {});
    ok(
        none.err && none.text.includes("several accounts"),
        "several accounts, none with a policy: still an error",
    );
    const foreign = await call(a, "get_balance", {
        account: B.accts[0].address,
    });
    const unknown = await call(a, "get_balance", {
        account: "0x" + "ee".repeat(20),
    });
    ok(
        foreign.err &&
            unknown.err &&
            foreign.text.replace(/0x[0-9a-f]{40}/g, "") ===
                unknown.text.replace(/0x[0-9a-f]{40}/g, "") &&
            !foreign.text.includes(B.accts[0].address),
        "foreign account looks like unknown",
    );

    // Isolation: B cannot read or pay from A's account, or see A's payment.
    const steal = await call(
        b,
        "request_payment",
        pay({ idempotency_key: "s1", account: A.accts[0].address }),
    );
    ok(steal.err, "B cannot pay from A's account");
    const peek = await call(b, "get_payment", {
        payment_id: p1.data.payment_id,
    });
    ok(
        peek.err && peek.text === "Payment not found.",
        "B cannot see A's payment",
    );
    ok(
        (await call(b, "get_policy", { account: A.accts[0].address })).err,
        "B cannot read A's policy",
    );
    // Same key by two agents: two payments, each its own.
    const bp = await call(b, "request_payment", pay());
    ok(
        bp.data.payment_id !== p1.data.payment_id,
        "same key, other agent: own payment",
    );
    ok(
        (await call(b, "get_balance", {})).data.balances.every(
            (x: { balance: string }) => x.balance === "0",
        ),
        "B sees only its own balance",
    );

    // Host and Origin checks (DNS rebinding): 403 before the key is looked at.
    const rawHost = () =>
        new Promise<number>((res, rej) => {
            const q = request(
                url,
                {
                    method: "POST",
                    headers: {
                        host: "evil.example",
                        authorization: `Bearer ${A.key}`,
                        "content-type": "application/json",
                    },
                },
                (r) => (r.resume(), res(r.statusCode!)),
            );
            q.on("error", rej);
            q.end("{}");
        });
    ok((await rawHost()) === 403, "foreign Host: 403");
    ok(
        (
            await fetch(url, {
                method: "POST",
                headers: {
                    origin: "http://evil.example",
                    authorization: `Bearer ${A.key}`,
                    "content-type": "application/json",
                },
                body: "{}",
            })
        ).status === 403,
        "foreign Origin: 403",
    );

    // A JSON-RPC batch is refused and creates nothing.
    const n0 = (await db.select().from(s.paymentRequests)).length;
    const batch = await fetch(url, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${A.key}`,
        },
        body: JSON.stringify(
            [1, 2].map((i) => ({
                jsonrpc: "2.0",
                id: i,
                method: "tools/call",
                params: {
                    name: "request_payment",
                    arguments: pay({ idempotency_key: "batch" + i }),
                },
            })),
        ),
    });
    ok(
        batch.status === 400 &&
            (await db.select().from(s.paymentRequests)).length === n0,
        "batch: 400, no payment",
    );

    // D31: payments still waiting for approval hold later ones to the same recipient. End them, so the
    // payments below pay.
    await db
        .update(s.paymentRequests)
        .set({ state: "expired" })
        .where(eq(s.paymentRequests.state, "awaiting_approval"));

    // Chain node down: a replay needs no window index; a new request is saved as received.
    const down = await start(10_000, {
        chainTime: async () => {
            throw new Error("secret node failure");
        },
    });
    try {
        const c2 = new Client({ name: "check", version: "1.0.0" });
        await c2.connect(
            new StreamableHTTPClientTransport(down.url, {
                requestInit: { headers: { Authorization: `Bearer ${A.key}` } },
            }),
        );
        clients.push(c2);
        const rep = await call(c2, "request_payment", pay());
        ok(
            rep.data?.payment_id === p1.data.payment_id,
            "node down: replay works",
        );
        // New request with the node down: the saved row comes back as `received`, with its id.
        const nd = () =>
            call(
                c2,
                "request_payment",
                pay({ idempotency_key: "nd", amount: "51" }),
            );
        const nw = await nd();
        ok(
            nw.data?.state === "received" &&
                nw.data.meaning.includes("Being processed"),
            "node down: new request is received, with its payment id",
        );
        ok(
            (await nd()).data?.payment_id === nw.data.payment_id,
            "node down: same-key retry gives the same payment",
        );
        const reservedNow = async () =>
            BigInt(
                (
                    await db
                        .select()
                        .from(s.reservations)
                        .where(eq(s.reservations.accountId, A.accts[0].id))
                ).find((r) => r.windowIndex === W && r.token === USDC)
                    ?.reserved ?? 0,
            );
        const jobsFor = async () =>
            (await db.select().from(s.jobs)).filter(
                (j) =>
                    (j.payload as { paymentId?: string }).paymentId ===
                    nw.data.payment_id,
            ).length;
        const r0 = await reservedNow();
        ok((await jobsFor()) === 0, "node down: no job yet");
        await sweepReceived(db, W * 86_400n, 0);
        const done = await nd();
        ok(
            done.data?.payment_id === nw.data.payment_id &&
                done.data.state === "queued" &&
                (await jobsFor()) === 1 &&
                (await reservedNow()) === r0 + 51n,
            "sweep queues it once: one job, one reservation",
        );
        // Nothing is added after the sweep.
        ok(
            (await jobsFor()) === 1 && (await reservedNow()) === r0 + 51n,
            "retry after sweep adds nothing",
        );
    } finally {
        await down.app.close();
    }

    // An unexpected failure inside a tool gives a generic message, not the raw error.
    const sig = "ab".repeat(65);
    const logged: string[] = [];
    const flaky = await start(10_000, {
        db: new Proxy(db, {
            get: (t, k) =>
                k === "transaction"
                    ? () => {
                          throw new Error(`secret tx failure 0x${sig}`);
                      }
                    : Reflect.get(t, k),
        }),
    });
    flaky.app.log.error = (l: unknown) => void logged.push(String(l));
    try {
        const c3 = new Client({ name: "check", version: "1.0.0" });
        await c3.connect(
            new StreamableHTTPClientTransport(flaky.url, {
                requestInit: { headers: { Authorization: `Bearer ${A.key}` } },
            }),
        );
        clients.push(c3);
        const g = await call(
            c3,
            "request_payment",
            pay({ idempotency_key: "gd" }),
        );
        ok(
            g.err && g.text === "Internal error. Try again later.",
            "tool failure: generic error",
        );
        ok(
            logged.length === 1 &&
                logged[0].startsWith(
                    "mcp tool failed: secret tx failure [cut]\n",
                ) &&
                /\n {4}at .*:\d+:\d+/.test(logged[0]) &&
                !logged[0].includes(sig),
            "tool failure: logged with its cause and frames, no signature",
        );
    } finally {
        await flaky.app.close();
    }

    // DB down: a made-up key gets a generic 500, not the failed SQL.
    const brokenPool = new Pool({
        connectionString: "postgres://x:x@127.0.0.1:1/x",
    });
    brokenPool.on("error", () => {});
    const broken = await start(10_000, { db: drizzle({ client: brokenPool }) });
    try {
        const r = await fetch(broken.url, {
            method: "POST",
            headers: {
                authorization: "Bearer made-up",
                "content-type": "application/json",
            },
            body: "{}",
        });
        const body = await r.text();
        ok(
            r.status === 500 && !/agents|select|query|ECONN/i.test(body),
            "DB down: generic 500",
        );
    } finally {
        await broken.app.close();
        await brokenPool.end().catch(() => {});
    }

    // Rate limit per IP: before the key lookup (bad keys count), and applies to valid keys too.
    const lim = await start(5);
    try {
        const hit = (auth: string) =>
            fetch(lim.url, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    accept: "application/json, text/event-stream",
                    authorization: auth,
                },
                body: "{}",
            });
        const st: number[] = [];
        for (let i = 0; i < 5; i++) st.push((await hit("Bearer nope")).status);
        ok(
            st.every((x) => x === 401),
            "under the limit: 401",
        );
        ok(
            (await hit("Bearer nope")).status === 429,
            "over the limit: 429, bad key",
        );
        ok(
            (await hit(`Bearer ${A.key}`)).status === 429,
            "over the limit: 429, valid key",
        );
    } finally {
        await lim.app.close();
    }

    // Rate limit per agent: one agent over it does not stop another on the same IP.
    const per = await start(10_000, { maxPerMinute: 5 });
    try {
        const hit = async (key: string) =>
            fetch(per.url, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    accept: "application/json, text/event-stream",
                    authorization: `Bearer ${key}`,
                },
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "tools/list",
                }),
            });
        const st: number[] = [];
        for (let i = 0; i < 5; i++) st.push((await hit(A.key)).status);
        const over = await hit(A.key);
        ok(
            st.every((x) => x === 200) &&
                over.status === 429 &&
                Number(over.headers.get("retry-after")) > 0,
            "agent A over its limit: 429 with retry-after",
        );
        ok((await hit(B.key)).status === 200, "agent B still works");
        ok(
            (await hit("nope")).status === 401,
            "a bad key is not counted against an agent",
        );
    } finally {
        await per.app.close();
    }
    console.log("mcp-check passed");
} finally {
    for (const c of clients) await c.close().catch(() => {});
    await app.close();
    await drop();
}
