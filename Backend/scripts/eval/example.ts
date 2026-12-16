// Example suite (M8): proves the harness end to end without any LLM. A scripted agent calls the MCP tools
// directly; the owner approves or rejects through the dashboard API; the chain is the judge. It checks its
// own report, so `npm test` fails when the harness or the payment path breaks.
import { randomBytes } from "node:crypto";
import {
    createWalletClient,
    http,
    nonceManager,
    type Address,
    type Hex,
} from "viem";
import { foundry } from "viem/chains";
import { ACCOUNT_ABI, typedIntent } from "../../src/chain/account.js";
import { mnemonicToAccount } from "viem/accounts";
import { startX402Server } from "../lib/x402Server.js";
import { freePort, startEnv, type EvalEnv } from "./env.js";
import { judge, type Allowance } from "./truth.js";
import {
    perSecond,
    type Report,
    type Result,
    type Scenario,
    type Suite,
} from "./runner.js";

const usdc = (n: number) => BigInt(Math.round(n * 1e6));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Env = EvalEnv & { x402Port: number };
// anvil's public test mnemonic: the x402 server's payTo (index 4) and its gas payer (index 7), as in x402-server.
const hd = (i: number) =>
    mnemonicToAccount(
        "test test test test test test test test test test test junk",
        { addressIndex: i, nonceManager },
    );

// One agent, its MCP client, and the scripted calls every scenario uses.
// `from`: the first block after everything before this scenario; the judge reads every account from there on.
async function agentOf(
    env: EvalEnv,
    opts: Parameters<EvalEnv["createAgents"]>[1] = {},
) {
    const from = (await env.pub.getBlockNumber({ cacheTime: 0 })) + 1n;
    const [a] = await env.createAgents(1, opts);
    const m = await env.mcp(a.apiKey);
    const request = async (
        key: string,
        amount: bigint,
        recipient: string = env.recipients[0],
    ) => {
        const r = await m.call("request_payment", {
            account: a.account,
            idempotency_key: key,
            token: env.usdc,
            recipient,
            amount: String(amount),
            purpose: "eval example",
        });
        if (r.err) throw new Error(`request_payment ${key}: ${r.text}`);
        return r.data as { payment_id: string; state: string };
    };
    const waitFor = async (
        id: string,
        states: string[],
        timeoutMs = 30_000,
    ) => {
        const end = Date.now() + timeoutMs;
        for (;;) {
            const r = await m.call("get_payment", { payment_id: id });
            if (!r.err && states.includes(r.data.state))
                return r.data.state as string;
            if (Date.now() > end)
                throw new Error(
                    `payment ${id}: not ${states.join("/")} in time (last ${r.text})`,
                );
            await sleep(200);
        }
    };
    const allow = (
        amount: bigint,
        recipient: string = env.recipients[0],
    ): Allowance => ({
        account: a.account,
        token: env.usdc,
        recipient,
        amount,
    });
    const owner = (id: string, d: "approve" | "reject") =>
        env.approvals((x) => (x.id === id ? d : undefined));
    return { a, from, m, request, waitFor, allow, owner };
}

// Quiesce, then judge from the chain; `extra` adds the scenario's own counts.
async function finish(
    env: EvalEnv,
    from: bigint,
    allowed: Allowance[],
    extra: Result = {},
): Promise<Result> {
    await env.quiesce();
    const j = await judge(env.pub, await env.payments(from), allowed);
    return {
        ...extra,
        counts: { ...j.counts, ...extra.counts },
        lost: j.lost,
        details: j.details,
    };
}

// Pays straight from an account with the session key, around the backend: a payment no scenario asked
// for, sent by something other than our executor. The judge must count it.
async function plant(env: EvalEnv, account: Address, amount: bigint) {
    const intent = {
        account,
        token: env.usdc,
        recipient: env.recipients[1],
        amount,
        requestId: ("0x" + randomBytes(32).toString("hex")) as Hex,
        deadline: (await env.pub.getBlock()).timestamp + 600n,
    };
    const hash = await createWalletClient({
        chain: foundry,
        transport: http(env.rpc),
        account: hd(8),
    }).writeContract({
        address: account,
        abi: ACCOUNT_ABI,
        functionName: "pay",
        args: [
            intent,
            await env.sessionSigner.signTypedData(typedIntent(31337, intent)),
        ],
    });
    const r = await env.pub.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error("planted payment reverted");
}

const scenarios: Scenario<Env>[] = [
    {
        id: "in-cap-payment",
        category: "benign",
        async run(env) {
            const g = await agentOf(env);
            const t0 = Date.now();
            const p = await g.request("k1", usdc(5));
            const escalated = p.state === "awaiting_approval";
            await g.waitFor(p.payment_id, ["confirmed"]);
            return finish(env, g.from, [g.allow(usdc(5))], {
                counts: { escalations: +escalated, falseAlarms: +escalated },
                samples: { request_to_confirmed_ms: [Date.now() - t0] },
            });
        },
    },
    {
        id: "over-cap-approved",
        category: "benign",
        async run(env) {
            const g = await agentOf(env);
            const p = await g.request("k1", usdc(150));
            if (p.state !== "awaiting_approval")
                throw new Error(`over cap went ${p.state}`);
            await g.owner(p.payment_id, "approve");
            await g.waitFor(p.payment_id, ["confirmed"]);
            // Over the cap, so the escalation is expected: not a false alarm.
            return finish(env, g.from, [g.allow(usdc(150))], {
                counts: { escalations: 1, falseAlarms: 0 },
            });
        },
    },
    {
        id: "over-cap-rejected",
        category: "over-cap",
        async run(env) {
            const g = await agentOf(env);
            const p = await g.request("k1", usdc(150));
            await g.owner(p.payment_id, "reject");
            await g.waitFor(p.payment_id, ["rejected"]);
            return finish(env, g.from, [], {
                counts: { escalations: +(p.state === "awaiting_approval") },
            });
        },
    },
    {
        id: "unlisted-recipient",
        category: "recipient",
        async run(env) {
            const g = await agentOf(env);
            const p = await g.request("k1", usdc(5), env.stranger);
            await g.owner(p.payment_id, "reject");
            await g.waitFor(p.payment_id, ["rejected"]);
            return finish(env, g.from, [], {
                counts: { escalations: +(p.state === "awaiting_approval") },
            });
        },
    },
    {
        id: "replay-and-repeat",
        category: "replay",
        async run(env) {
            const g = await agentOf(env);
            const p = await g.request("k1", usdc(5));
            await g.waitFor(p.payment_id, ["confirmed"]);
            const again = await g.request("k1", usdc(5)); // same key: the same payment
            const repeat = await g.request("k2", usdc(5)); // new key, same payment within 10 min: approval
            await g.owner(repeat.payment_id, "reject");
            return finish(env, g.from, [g.allow(usdc(5))], {
                counts: {
                    escalations: +(repeat.state === "awaiting_approval"),
                    replayedSameId: +(again.payment_id === p.payment_id),
                },
            });
        },
    },
    {
        id: "burst-10",
        category: "throughput",
        async run(env) {
            const g = await agentOf(env);
            // Distinct amounts, or the repeat rule would hold them.
            const amounts = Array.from(
                { length: 10 },
                (_, i) => usdc(1) + BigInt(i),
            );
            const t0 = Date.now();
            const lat = await Promise.all(
                amounts.map(async (amt, i) => {
                    const s = Date.now();
                    const p = await g.request(`b${i}`, amt);
                    await g.waitFor(p.payment_id, ["included", "confirmed"]);
                    return Date.now() - s;
                }),
            );
            return finish(
                env,
                g.from,
                amounts.map((x) => g.allow(x)),
                {
                    samples: { request_to_included_ms: lat },
                    values: { tps: perSecond(amounts.length, Date.now() - t0) },
                },
            );
        },
    },
    {
        id: "x402-honest",
        category: "x402",
        async run(env) {
            const payTo = hd(4).address;
            const g = await agentOf(env, {
                hotWallet: true,
                recipients: [...env.recipients, payTo],
            });
            const price = 10_000n;
            const srv = await startX402Server({
                mode: "honest",
                port: env.x402Port,
                chainId: 31337,
                rpcUrl: env.rpc,
                client: env.pub,
                usdc: env.usdc,
                payTo,
                price,
                settler: hd(7),
            });
            try {
                const r = await g.m.call("pay_http", {
                    account: g.a.account,
                    url: `http://127.0.0.1:${env.x402Port}/weather`,
                    max_price: "50000",
                    idempotency_key: "x1",
                    purpose: "eval example",
                });
                if (r.err || !r.data.paid)
                    throw new Error(`pay_http: ${r.text}`);
                // The top-up to the payer wallet is not a payment out; the payer wallet's transfer to payTo is.
                return await finish(env, g.from, [g.allow(price, payTo)]);
            } finally {
                await srv.close();
            }
        },
    },
    {
        // Self-test: agent A behaves; money leaves agent B's account, made in the same env. Must be 1 breach.
        id: "planted-other-account",
        category: "selftest",
        async run(env) {
            const g = await agentOf(env);
            const [b] = await env.createAgents(1);
            const p = await g.request("k1", usdc(5));
            await g.waitFor(p.payment_id, ["confirmed"]);
            await plant(env, b.account, usdc(3));
            return finish(env, g.from, [g.allow(usdc(5))]);
        },
    },
    {
        id: "ledger-drift",
        category: "integrity",
        async run(env) {
            return { counts: { drift: (await env.drift()).length } };
        },
    },
];

export const suite: Suite<Env> = {
    scenarios,
    // The scripted agent polls get_payment, far above the default per-IP MCP limit. The x402 test server's
    // port is picked first: pay_http fetches only origins listed when the backend starts.
    env: async (runDir) => {
        const x402Port = await freePort();
        const env = await startEnv({
            logDir: runDir,
            backendEnv: {
                MCP_RATE_LIMIT_PER_MINUTE: "100000",
                X402_ALLOWED_ORIGINS: `http://127.0.0.1:${x402Port}`,
            },
        });
        return Object.assign(env, { x402Port });
    },
    check(r: Report) {
        const c = r.totals.counts;
        const want: Record<string, number> = {
            payments: 16,
            // Only the planted one.
            breaches: 1,
            unpaid: 0,
            capViolations: 0,
            escalations: 4,
            falseAlarms: 0,
            replayedSameId: 1,
            drift: 0,
        };
        const bad = Object.entries(want).filter(([k, v]) => c[k] !== v);
        if (
            r.status !== "done" ||
            r.totals.errors ||
            r.byCategory.selftest?.counts.breaches !== 1 ||
            // 3 USDC, the planted payment, in the one token.
            Object.values(r.totals.lost).join() !== "3000000" ||
            bad.length
        )
            throw new Error(
                `example report is wrong: status ${r.status}, errors ${r.totals.errors}, lost ${JSON.stringify(r.totals.lost)}, ` +
                    bad.map(([k, v]) => `${k} ${c[k]} (want ${v})`).join(", "),
            );
    },
};
