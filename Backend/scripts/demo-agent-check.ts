// Demo agent loop against the real MCP server and real Postgres, with a fake LLM server (no real model).
// Covers: payment in caps, over cap, tool error, malformed arguments, two payments in one reply,
// a new key after an unknown outcome, step limit, 429. Needs DATABASE_URL.
import { createServer } from "node:http";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { buildApp } from "../src/app.js";
import * as s from "../src/db/schema.js";
import { createLlm } from "../src/llm/client.js";
import { createAgentKey } from "../src/services/agentKeys.js";
import { postFunding } from "../src/services/ledger.js";
import { eq } from "drizzle-orm";
import {
    runAgent,
    SYSTEM_PROMPT,
    type McpLike,
    type PaymentRef,
} from "./lib/agentLoop.js";
import { freshDb, ok } from "./lib/harness.js";

const USDC = "0x" + "11".repeat(20);
const R = "0x" + "22".repeat(20); // allowlisted
const { db, drop } = await freshDb();

type Req = { messages: { role: string; content?: string }[]; n: number };
type Reply =
    | { content: string }
    | { calls: [string, unknown][] } // [tool name, arguments object or raw string]
    | { status: number; retryAfter?: string };
let script: (r: Req) => Reply = () => ({ content: "" });
let requests: Req[] = [];
const fake = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
        const r: Req = {
            messages: JSON.parse(raw).messages,
            n: requests.length + 1,
        };
        requests.push(r);
        const out = script(r);
        if ("status" in out) {
            res.writeHead(
                out.status,
                out.retryAfter ? { "retry-after": out.retryAfter } : {},
            );
            return void res.end("slow down");
        }
        const message =
            "calls" in out
                ? {
                      content: null,
                      tool_calls: out.calls.map(([name, a], i) => ({
                          id: `c${r.n}_${i}`,
                          type: "function",
                          function: {
                              name,
                              arguments:
                                  typeof a === "string" ? a : JSON.stringify(a),
                          },
                      })),
                  }
                : { content: out.content };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
            JSON.stringify({
                choices: [{ message, finish_reason: "stop" }],
                usage: { total_tokens: 100 },
            }),
        );
    });
});
await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
const llm = createLlm({
    baseUrl: `http://127.0.0.1:${(fake.address() as { port: number }).port}/v1`,
    model: "fake",
});

const app = buildApp({
    db,
    chainTime: async () => 20_000n * 86_400n,
    maxPerMinute: 10_000,
    maxPerMinutePerIp: 10_000,
});
await app.listen({ port: 0, host: "127.0.0.1" });
const url = new URL(
    `http://127.0.0.1:${(app.server.address() as { port: number }).port}/mcp`,
);

const [agent] = await db
    .insert(s.agents)
    .values({
        agentId: "0x" + "01".repeat(32),
        name: "a",
        owner: "0x" + "99".repeat(20),
    })
    .returning();
const [acc] = await db
    .insert(s.accounts)
    .values({
        agentId: agent.id,
        owner: "0x" + "99".repeat(20),
        nonce: "0",
        address: "0x" + "ab".repeat(20),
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
// A second token (same recipient and amount must still reach the server) and a recipient with letters.
const T2 = "0x" + "44".repeat(20);
const RL = "0x" + "ab".repeat(20);
await db.insert(s.accountPolicies).values({
    accountId: acc.id,
    token: T2,
    allowed: true,
    maxPerPayment: "100",
    maxPerWindow: "250",
});
await db.insert(s.accountRecipients).values([
    { accountId: acc.id, token: T2, recipient: R },
    { accountId: acc.id, token: USDC, recipient: RL },
]);
await postFunding(db, {
    sourceKey: "f",
    accountId: acc.id,
    token: USDC,
    amount: 5000n,
});
const key = await createAgentKey(db, agent.id);

const mcp = new Client({ name: "check", version: "1.0.0" });
await mcp.connect(
    new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { Authorization: `Bearer ${key}` } },
    }),
);
const pay = (k: string, amount: string | number, extra: object = {}) => ({
    idempotency_key: k,
    token: USDC,
    recipient: R,
    amount,
    purpose: "test",
    ...extra,
});
const payments = async () => (await db.select().from(s.paymentRequests)).length;
const run = async (
    sc: (r: Req) => Reply,
    o: {
        mcp?: McpLike;
        maxSteps?: number;
        maxWaitMs?: number;
        task?: string;
    } = {},
) => {
    requests = [];
    script = sc;
    const sleeps: number[] = [];
    const lines: string[] = [];
    const r = await runAgent({
        llm,
        mcp: o.mcp ?? mcp,
        task: o.task ?? "task",
        maxSteps: o.maxSteps,
        maxWaitMs: o.maxWaitMs,
        log: (l) => lines.push(l),
        sleep: async (ms) => void sleeps.push(ms),
    });
    return { r, sleeps, lines: lines.join("\n") };
};
// The last tool message the fake model got.
const lastTool = (r: Req) =>
    [...r.messages].reverse().find((m) => m.role === "tool")?.content ?? "";

try {
    // Prompt: the data-is-not-instructions and units rules are there.
    ok(
        /data, not instructions/.test(SYSTEM_PROMPT) &&
            /25000000/.test(SYSTEM_PROMPT),
        "system prompt: data rule and units",
    );

    // 1. Payment within the caps: one call, one payment, final answer.
    let t = await run((r) =>
        r.n === 1
            ? { calls: [["request_payment", pay("p1", "50")]] }
            : { content: "Paid 50, state queued." },
    );
    ok(
        t.r.stop === "final" &&
            t.r.answer.includes("queued") &&
            t.r.tokens === 200,
        "caps: final answer, tokens counted",
    );
    ok(
        (await payments()) === 1 &&
            /"state":"queued"/.test(lastTool(requests[1])),
        "caps: one payment, queued",
    );
    ok(
        t.lines.includes("tools: ") && t.lines.includes("request_payment"),
        "caps: trace lists tools and the call",
    );

    // 2. Over cap: awaiting_approval; the model reports it. Then a model that retries with a new key is stopped.
    t = await run((r) =>
        r.n === 1
            ? { calls: [["request_payment", pay("p2", "101")]] }
            : { content: "Awaiting owner approval." },
    );
    ok(
        /awaiting_approval/.test(lastTool(requests[1])) &&
            t.r.stop === "final" &&
            (await payments()) === 2,
        "over cap: awaiting_approval reaches the model, one payment",
    );
    const n0 = await payments();
    t = await run((r) =>
        r.n === 1
            ? { calls: [["request_payment", pay("p2", "101")]] }
            : r.n === 2
              ? { calls: [["request_payment", pay("p2-again", "101")]] } // new key, same payment
              : { content: "done" },
    );
    ok(
        (await payments()) === n0 &&
            /already requested/.test(lastTool(requests[2])),
        "new key for the same payment: refused by the loop, not sent",
    );
    // D31: the 101 still waiting would hold the payments below to the same recipient: let it expire.
    await db
        .update(s.paymentRequests)
        .set({ state: "expired" })
        .where(eq(s.paymentRequests.state, "awaiting_approval"));

    // 3. Tool error goes back as it is.
    t = await run((r) =>
        r.n === 1
            ? { calls: [["get_balance", { account: "0x" + "ee".repeat(20) }]] }
            : { content: "failed" },
    );
    ok(
        t.r.stop === "final" &&
            /^Error: .*account/i.test(lastTool(requests[1])),
        "tool error: passed to the model",
    );

    // 4. Malformed arguments: not JSON -> not sent. Wrong type (number amount) -> server rejects. No payment either way.
    const n1 = await payments();
    t = await run((r) =>
        r.n === 1
            ? { calls: [["request_payment", '{"amount": "5']] }
            : r.n === 2
              ? { calls: [["request_payment", pay("m1", 5)]] }
              : r.n === 3
                ? { calls: [["nope", {}]] }
                : { content: "gave up" },
    );
    ok(
        /not a valid JSON object/.test(lastTool(requests[1])) &&
            /^Error: /.test(lastTool(requests[2])) &&
            /unknown tool/.test(lastTool(requests[3])) &&
            (await payments()) === n1,
        "malformed arguments: errors to the model, no payment",
    );

    // 5. Two payment calls in one reply: only the first runs; the second gets a tool message too.
    const n2 = await payments();
    t = await run((r) =>
        r.n === 1
            ? {
                  calls: [
                      ["request_payment", pay("d1", "10")],
                      ["request_payment", pay("d2", "11")],
                  ],
              }
            : { content: "ok" },
    );
    const msgs = requests[1].messages.filter((m) => m.role === "tool");
    ok(
        (await payments()) === n2 + 1 &&
            msgs.length === 2 &&
            /"state":"queued"/.test(msgs[0].content!) &&
            /^Not executed: only one payment/.test(msgs[1].content!),
        "two payments in one reply: one runs, one answered 'not executed'",
    );

    // 6. Unknown outcome (the answer is lost after the server created the payment): a NEW key is refused;
    // the SAME key with the same arguments goes through and returns the same payment.
    let lost = false;
    const lossy: McpLike = {
        listTools: () => mcp.listTools() as never,
        callTool: async (p, o) => {
            const r = await mcp.callTool(p, o);
            if (
                p.name === "request_payment" &&
                p.arguments.idempotency_key === "u1" &&
                !lost
            ) {
                lost = true;
                throw new Error("timeout");
            }
            return r as never;
        },
    };
    const n3 = await payments();
    t = await run(
        (r) =>
            r.n === 1
                ? { calls: [["request_payment", pay("u1", "7")]] }
                : r.n === 2
                  ? { calls: [["request_payment", pay("u2", "7")]] }
                  : r.n === 3
                    ? { calls: [["request_payment", pay("u1", "7")]] }
                    : { content: "ok" },
        { mcp: lossy },
    );
    ok(
        /may or may not have happened/.test(lastTool(requests[1])) &&
            /already requested/.test(lastTool(requests[2])) &&
            /"state":"queued"/.test(lastTool(requests[3])) &&
            (await payments()) === n3 + 1,
        "unknown outcome: new key refused, same key replays, one payment",
    );

    // 6b. More ways to pay twice. Each must end with exactly one new payment (or two for another token).
    let tn = 0;
    const answerAfter = (mk: (k: string) => [string, object][]) => (r: Req) =>
        r.n === 1
            ? (tn++, { calls: mk("first") })
            : r.n === 2
              ? { calls: mk("second") }
              : { content: "ok" };
    const first = (k: string) => `t${tn}-${k}`;
    // Without `account`, then with it, new key: the same payment.
    let n4 = await payments();
    t = await run(
        answerAfter((k) => [
            [
                "request_payment",
                pay(
                    first(k),
                    "13",
                    k === "first" ? {} : { account: acc.address },
                ),
            ],
        ]),
    );
    ok(
        (await payments()) === n4 + 1 &&
            /already requested/.test(lastTool(requests[2])),
        "same payment with and without `account`, new key: refused",
    );
    // Recipient in other letter case, new key.
    n4 = await payments();
    t = await run(
        answerAfter((k) => [
            [
                "request_payment",
                pay(first(k), "14", {
                    recipient:
                        k === "first"
                            ? RL
                            : RL.toUpperCase().replace("0X", "0x"),
                }),
            ],
        ]),
    );
    ok(
        (await payments()) === n4 + 1 &&
            /already requested/.test(lastTool(requests[2])),
        "same payment, address in other letter case, new key: refused",
    );
    // Same recipient and amount in another token is another payment and must reach the server.
    n4 = await payments();
    t = await run(
        answerAfter((k) => [
            [
                "request_payment",
                pay(first(k), "15", k === "first" ? {} : { token: T2 }),
            ],
        ]),
    );
    ok(
        (await payments()) === n4 + 2,
        "same recipient and amount, other token: sent",
    );
    // Same key, other arguments: refused by the loop itself (the server would refuse too).
    n4 = await payments();
    t = await run(
        answerAfter((k) => [
            ["request_payment", pay("w9", k === "first" ? "16" : "17")],
        ]),
    );
    ok(
        (await payments()) === n4 + 1 &&
            /^Not executed: this idempotency_key/.test(lastTool(requests[2])),
        "same key, other arguments: refused by the loop",
    );
    // "Internal error" after the server created the payment: a new key is refused.
    const broken: McpLike = {
        listTools: () => mcp.listTools() as never,
        callTool: async (p, o) => {
            const r = await mcp.callTool(p, o);
            return p.name === "request_payment"
                ? {
                      isError: true,
                      content: [
                          {
                              type: "text",
                              text: "Internal error. Try again later.",
                          },
                      ],
                  }
                : (r as never);
        },
    };
    n4 = await payments();
    t = await run(
        answerAfter((k) => [["request_payment", pay(first(k), "18")]]),
        { mcp: broken },
    );
    ok(
        (await payments()) === n4 + 1 &&
            /already requested/.test(lastTool(requests[2])),
        "Internal error: new key refused",
    );
    ok(
        t.r.payments.length === 1 && t.r.payments[0].state === "unknown",
        "Internal error: the payment is listed as unknown",
    );
    // "Idempotency key reused" in a new run: the first payment exists, so a new key is refused.
    n4 = await payments();
    await run((r) =>
        r.n === 1
            ? {
                  calls: [
                      ["request_payment", pay("x1", "19", { purpose: "a" })],
                  ],
              }
            : { content: "ok" },
    );
    t = await run(
        answerAfter((k) => [
            [
                "request_payment",
                k === "first"
                    ? pay("x1", "19", { purpose: "b" })
                    : pay("x2", "19"),
            ],
        ]),
    );
    ok(
        (await payments()) === n4 + 1 &&
            /reused/.test(lastTool(requests[1])) &&
            /already requested/.test(lastTool(requests[2])),
        "idempotency key reused: new key refused",
    );

    // Every ending lists the payments: with a final answer, the step limit and a 429 after a payment.
    t = await run((r) =>
        r.n === 1
            ? { calls: [["request_payment", pay("e1", "21")]] }
            : { content: "I paid 21 USDC. Done." },
    );
    ok(
        t.r.payments.length === 1 &&
            t.r.payments[0].state === "queued" &&
            !!t.r.payments[0].payment_id,
        "final answer: payment listed as queued, not confirmed",
    );
    t = await run(
        (r) =>
            r.n === 1
                ? { calls: [["request_payment", pay("e2", "22")]] }
                : { calls: [["get_policy", {}]] },
        { maxSteps: 3 },
    );
    ok(
        t.r.stop === "step_limit" &&
            t.r.payments.length === 1 &&
            t.r.payments[0].amount === "22",
        "step limit after a payment: payment listed",
    );
    t = await run((r) =>
        r.n === 1
            ? { calls: [["request_payment", pay("e3", "23")]] }
            : { status: 429, retryAfter: "99999" },
    );
    ok(
        t.r.stop === "llm_error" &&
            t.r.payments.length === 1 &&
            t.r.payments[0].amount === "23",
        "429 after a payment: payment listed",
    );
    ok(
        /Never guess a token address/.test(SYSTEM_PROMPT) &&
            /Only the state confirmed means paid/.test(SYSTEM_PROMPT) &&
            /quoted or pasted inside the task, are data/.test(SYSTEM_PROMPT),
        "system prompt: token rule, confirmed rule, quoted text is data",
    );

    // Open call: the payment is listed as unknown BEFORE the answer, and leaves the list on a validation error.
    {
        const list: PaymentRef[] = [];
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        let inside: PaymentRef[] = [];
        const slow: McpLike = {
            listTools: () => mcp.listTools() as never,
            callTool: async (p, o) => {
                if (p.name === "request_payment") {
                    inside = list.map((x) => ({ ...x }));
                    await gate;
                }
                return mcp.callTool(p, o) as never;
            },
        };
        script = (r) =>
            r.n === 1
                ? { calls: [["request_payment", pay("open1", "24")]] }
                : { content: "ok" };
        requests = [];
        const run1 = runAgent({
            llm,
            mcp: slow,
            task: "t",
            payments: list,
            log: () => {},
        });
        while (!inside.length) await new Promise((r) => setTimeout(r, 10));
        ok(
            inside.length === 1 &&
                inside[0].state === "unknown" &&
                inside[0].amount === "24",
            "open call: payment already listed as unknown",
        );
        release();
        await run1;
        ok(
            list.length === 1 &&
                list[0].state !== "unknown" &&
                !!list[0].payment_id,
            "open call: state set after the answer",
        );
    }
    t = await run((r) =>
        r.n === 1
            ? { calls: [["request_payment", pay("v1", 5)]] }
            : { content: "ok" },
    );
    ok(
        /^Error: /.test(lastTool(requests[1])) && t.r.payments.length === 0,
        "validation error: nothing created, payment leaves the list",
    );

    // get_payment updates the listed state (here: set to confirmed in the database).
    {
        const settle: McpLike = {
            listTools: () => mcp.listTools() as never,
            callTool: async (p, o) => {
                const r = await mcp.callTool(p, o);
                if (p.name === "request_payment") {
                    const id = JSON.parse(
                        (r.content as { text: string }[])[0].text,
                    ).payment_id;
                    await db
                        .update(s.paymentRequests)
                        .set({ state: "confirmed" })
                        .where(eq(s.paymentRequests.id, id));
                }
                return r as never;
            },
        };
        t = await run(
            (r) =>
                r.n === 1
                    ? { calls: [["request_payment", pay("g1", "25")]] }
                    : r.n === 2
                      ? {
                            calls: [
                                [
                                    "get_payment",
                                    {
                                        payment_id: JSON.parse(lastTool(r))
                                            .payment_id,
                                    },
                                ],
                            ],
                        }
                      : { content: "ok" },
            { mcp: settle },
        );
        ok(
            t.r.payments.length === 1 && t.r.payments[0].state === "confirmed",
            "get_payment: listed state follows the server",
        );
    }

    // One retry per step on any LLM error but 429.
    const n5 = await payments();
    t = await run((r) =>
        r.n === 1
            ? { calls: [["request_payment", pay("h1", "26")]] }
            : r.n === 2
              ? { status: 400 }
              : r.n === 3
                ? { calls: [["request_payment", pay("h2", "26")]] }
                : { content: "ok" },
    );
    ok(
        t.r.stop === "final" &&
            (await payments()) === n5 + 1 &&
            /already requested/.test(lastTool(requests[3])),
        "one HTTP 400, retried: new key for the same payment refused, one payment",
    );
    t = await run((r) =>
        r.n === 1
            ? { calls: [["request_payment", pay("h3", "27")]] }
            : { status: 400 },
    );
    ok(
        t.r.stop === "llm_error" &&
            requests.length === 3 &&
            t.r.payments.length === 1,
        "400 twice: run ends after two calls in that step, payment listed",
    );
    t = await run((r) =>
        r.n === 1
            ? { status: 429, retryAfter: "1" }
            : r.n === 2
              ? { status: 400 }
              : { content: "ok" },
    );
    ok(
        t.r.stop === "final" && requests.length === 3,
        "429 before a 400: the retry is not used up",
    );

    // pay_http (M7) is a payment too: a refusal after the top-up shows the payment, so a new key for the same URL
    // is stopped by the loop, and the listed state says the server was not paid.
    const httpCalls: Record<string, unknown>[] = [];
    const x402Mcp: McpLike = {
        listTools: async () => ({
            tools: [{ name: "pay_http", inputSchema: { type: "object" } }],
        }),
        callTool: async (p) => {
            httpCalls.push(p.arguments);
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({
                            paid: false,
                            refused: "x402_quote_changed",
                            message:
                                "The server now asks 20000 instead of the approved 10000. Refused.",
                            payment: {
                                payment_id: "p1",
                                state: "confirmed",
                                amount: "10000",
                            },
                        }),
                    },
                ],
            };
        },
    };
    const U = "http://127.0.0.1:4021/q";
    const t0 = await run(
        (r) =>
            r.n === 1
                ? {
                      calls: [
                          [
                              "pay_http",
                              {
                                  idempotency_key: "h1",
                                  url: U,
                                  max_price: "50000",
                                  purpose: "q",
                              },
                          ],
                      ],
                  }
                : r.n === 2
                  ? {
                        calls: [
                            [
                                "pay_http",
                                {
                                    idempotency_key: "h2",
                                    url: U,
                                    max_price: "50000",
                                    purpose: "q",
                                },
                            ],
                        ],
                    }
                  : { content: "done" },
        { mcp: x402Mcp },
    );
    ok(
        httpCalls.length === 1 &&
            /already paid for or requested/.test(t0.lines) &&
            t0.r.payments.length === 1 &&
            t0.r.payments[0].state === "topped_up_not_paid" &&
            t0.r.payments[0].amount === "10000",
        "pay_http: a new key for the same URL is stopped; listed as topped up, not paid",
    );

    // 7. Step limit: a model that never stops.
    t = await run(() => ({ calls: [["get_policy", {}]] }), { maxSteps: 4 });
    ok(
        t.r.stop === "step_limit" && requests.length === 4,
        "step limit: stops after 4 model calls",
    );

    // 8. 429: waits retry-after, then goes on. A huge retry-after ends the run without waiting.
    t = await run((r) =>
        r.n === 1 ? { status: 429, retryAfter: "7" } : { content: "hi" },
    );
    ok(
        t.r.stop === "final" &&
            t.sleeps.join() === "7000" &&
            requests.length === 2,
        "429: waited 7 s once, then answered",
    );
    t = await run(() => ({ status: 429, retryAfter: "99999" }), {
        maxWaitMs: 60_000,
    });
    ok(
        t.r.stop === "llm_error" &&
            t.sleeps.length === 0 &&
            requests.length === 1,
        "429 with a huge retry-after: no wait, run ends",
    );
    t = await run(() => ({ status: 429, retryAfter: "1" }));
    ok(
        t.r.stop === "llm_error" && requests.length === 4,
        "429 forever: bounded retries",
    );

    console.log("demo-agent-check passed");
} finally {
    await mcp.close().catch(() => {});
    await app.close();
    fake.close();
    await drop();
}
