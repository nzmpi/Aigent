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
import { runAgent, SYSTEM_PROMPT, type McpLike } from "./lib/agentLoop.js";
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
    windowIndex: async () => 20_000n,
    maxPerMinute: 10_000,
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
