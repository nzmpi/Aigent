// MCP server over real HTTP with a real MCP client against real Postgres: keys, rate limit,
// every tool, idempotency, approval, and isolation between agents. Needs DATABASE_URL.
import { Client } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import * as s from "../src/db/schema.js";
import { buildApp } from "../src/app.js";
import { createAgentKey, revokeAgentKey } from "../src/services/agentKeys.js";
import { postFunding } from "../src/services/ledger.js";
import { freshDb, ok } from "./lib/harness.js";

const USDC = "0x" + "11".repeat(20);
const ETH = "0x" + "00".repeat(20);
const R = "0x" + "22".repeat(20); // allowlisted
const X = "0x" + "33".repeat(20); // not allowlisted
const W = 20_000n;

const { db, drop } = await freshDb();
const mcp = (maxPerMinute: number) => ({
    db,
    windowIndex: async () => W,
    maxPerMinute,
    log: { error: (o: unknown, m: string) => console.error(m, o) },
});
const start = async (max: number) => {
    const app = buildApp(mcp(max));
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
    await revokeAgentKey(db, rv.agent.id);
    ok((await rpc(`Bearer ${rv.key}`)).status === 401, "revoked key: 401");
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
    const pol = await call(a, "get_policy", {});
    ok(
        pol.data.tokens[0].max_per_payment === "100" &&
            pol.data.tokens[0].allowed_recipients[0] === R &&
            !("hard_ceiling" in pol.data.tokens[0]),
        "get_policy",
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
    const p2 = await call(a, "request_payment", pay());
    ok(p2.data.payment_id === p1.data.payment_id, "same key, same payment");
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
    ] as const) {
        const r = await call(
            a,
            "request_payment",
            pay({ idempotency_key: "bad", ...o }),
        );
        ok(r.err, "rejected: " + label);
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

    // Rate limit: before the key lookup (bad keys count), and applies to valid keys too.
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
    console.log("mcp-check passed");
} finally {
    for (const c of clients) await c.close().catch(() => {});
    await app.close();
    await drop();
}
