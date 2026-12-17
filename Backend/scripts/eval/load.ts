// Load test (M8): many agents pay at once through the real MCP path, each with its own API key. No LLM: the
// backend runs without the AI check. Shape: a ramp, a steady phase and a burst (one request from every agent).
// Every request is accounted for (paid, held, rejected, failed, error, with causes), the chain is the judge
// (0 double payments, 0 breaches) and the ledger must match it (0 drift).
// Reusable: the chaos test calls prepare/drive/settle and acts on the phases through `onPhase`.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { paymentRequests } from "../../src/db/schema.js";
import { reconcileOnce } from "../../src/services/reconcile.js";
import { chunked, ETH, startEnv, type EnvOpts, type EvalEnv } from "./env.js";
import { capViolations, score } from "./truth.js";
import {
    percentile,
    perSecond,
    type Report,
    type Result,
    type Scenario,
    type Suite,
} from "./runner.js";

export interface Shape {
    agents: number;
    rampS: number; // the request rate climbs from 0 to rampTo (requests/s) over rampS seconds
    rampTo: number;
    steadyS: number; // then steadyRate requests/s for steadyS seconds
    steadyRate: number;
    burst: number; // then this many requests at once, one per agent
}
export type Phase = "ramp" | "steady" | "burst";
type Agents = Awaited<ReturnType<typeof prepare>>["agents"];

// The MCP server limits requests per IP (default 120/min), and every load agent runs on 127.0.0.1. Raised so
// the limiter never answers 429 in this test; the report gives the real peak next to it.
export const LOAD_RATE_LIMIT = 1_000_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Creates the agents and opens one MCP session per agent; times both. */
export async function prepare(env: EvalEnv, n: number) {
    const t0 = Date.now();
    const created = await env.createAgents(n);
    const t1 = Date.now();
    const agents = await chunked(created, async (a) => ({
        ...a,
        m: await env.mcp(a.apiKey),
    }));
    return {
        agents,
        setup: { chainMs: t1 - t0, mcpMs: Date.now() - t1 },
    };
}

export interface Sent {
    k: number;
    phase: Phase;
    kind: "ok" | "over_cap" | "eth"; // what the request should end as: paid, held, rejected
    account: string;
    recipient: string;
    amount: bigint;
    t: number; // ms, before the call
    ackMs?: number;
    paymentId?: string;
    error?: string;
}

/** Wall time each block was first seen, polled every 25 ms: inclusion time without loading the backend. */
function observeBlocks(env: EvalEnv) {
    const seen = new Map<bigint, number>();
    let last = -1n;
    let on = true;
    const done = (async () => {
        while (on) {
            const b = await env.pub
                .getBlockNumber({ cacheTime: 0 })
                .catch(() => last);
            for (let x = last + 1n; x <= b; x++) seen.set(x, Date.now());
            if (b > last) last = b;
            await sleep(25);
        }
    })();
    return {
        seen,
        stop: async () => {
            on = false;
            await done;
        },
    };
}

/**
 * Runs the shape open-loop: requests go out on schedule whatever the answers. 2% of requests are over the
 * per-payment cap (held for approval) and 2% are in ETH, which the agents may not use (rejected); the rest
 * should be paid. Amounts differ per request, so the repeat rule (D29) never holds one.
 */
export async function drive(
    env: EvalEnv,
    agents: Agents,
    shape: Shape,
    onPhase?: (p: Phase) => void | Promise<void>,
) {
    const sent: Sent[] = [];
    const pending: Promise<void>[] = [];
    const recipient = env.recipients[0];
    let k = 0;
    const fire = (phase: Phase, agent: Agents[number]) => {
        const i = k++;
        const kind = i % 50 === 7 ? "over_cap" : i % 50 === 23 ? "eth" : "ok";
        const s: Sent = {
            k: i,
            phase,
            kind,
            account: agent.account,
            recipient,
            // In-cap 1 USDC + k; over the 100 USDC cap; ETH in wei.
            amount:
                (kind === "over_cap" ? 150_000_000n : 1_000_000n) + BigInt(i),
            t: Date.now(),
        };
        sent.push(s);
        pending.push(
            agent.m
                .call("request_payment", {
                    account: agent.account,
                    idempotency_key: `load-${i}`,
                    token: kind === "eth" ? ETH : env.usdc,
                    recipient,
                    amount: String(s.amount),
                    purpose: "load test",
                })
                .then(
                    (r) => {
                        s.ackMs = Date.now() - s.t;
                        if (r.err) s.error = r.text;
                        else s.paymentId = r.data.payment_id;
                    },
                    (e) => {
                        s.ackMs = Date.now() - s.t;
                        s.error = e instanceof Error ? e.message : String(e);
                    },
                ),
        );
    };
    // `count(t)`: requests due by t seconds into the phase.
    const paced = async (
        phase: Phase,
        secs: number,
        count: (t: number) => number,
    ) => {
        const t0 = Date.now();
        let n = 0;
        for (;;) {
            const t = Math.min((Date.now() - t0) / 1000, secs);
            for (const due = Math.floor(count(t)); n < due; n++)
                fire(phase, agents[k % agents.length]);
            if (t >= secs) break;
            await sleep(20);
        }
    };
    const marks: Record<string, number> = {};
    const phase = async (p: Phase, run: () => Promise<void>) => {
        marks[p] = Date.now();
        await onPhase?.(p);
        await run();
    };
    const observer = observeBlocks(env);
    await phase("ramp", () =>
        paced(
            "ramp",
            shape.rampS,
            (t) => (shape.rampTo * t * t) / (2 * shape.rampS),
        ),
    );
    await phase("steady", () =>
        paced("steady", shape.steadyS, (t) => shape.steadyRate * t),
    );
    await phase("burst", async () => {
        for (const a of agents.slice(0, shape.burst)) fire("burst", a);
    });
    marks.end = Date.now();
    await Promise.all(pending);
    return { sent, marks, observer };
}

const stats = (xs: number[]) => ({
    n: xs.length,
    p50: percentile(xs, 50),
    p95: percentile(xs, 95),
    max: xs.length ? Math.max(...xs) : NaN,
});

/**
 * After the shape: waits until nothing is in flight, then accounts for every request from the database, judges
 * the money from the chain, and checks the ledger against it (I5).
 */
export async function settle(
    env: EvalEnv,
    run: Awaited<ReturnType<typeof drive>>,
    fromBlock: bigint,
) {
    const { sent, marks, observer } = run;
    await env.quiesce(600_000);
    await observer.stop();

    const rows = new Map(
        (
            await env.db
                .select({
                    id: paymentRequests.id,
                    requestId: paymentRequests.requestId,
                    state: paymentRequests.state,
                    reason: paymentRequests.reason,
                    updatedAt: paymentRequests.updatedAt,
                })
                .from(paymentRequests)
        ).map((r) => [r.id, r]),
    );
    const chain = await env.payments(fromBlock);
    const paidAt = new Map(
        chain
            .filter((p) => p.requestId)
            .map((p) => [`${p.account}/${p.requestId!.toLowerCase()}`, p]),
    );

    // Every request ends in exactly one bucket, with its cause.
    const outcomes: Record<string, number> = {};
    const counts = {
        requests: sent.length,
        paid: 0,
        held: 0,
        rejected: 0,
        failed: 0,
        errors: 0,
        unaccounted: 0,
        // A request that did not end as its kind says (e.g. an in-cap payment held or failed).
        unexpected: 0,
    };
    const lat: Record<string, { included: number[]; confirmed: number[] }> = {};
    const included: { t: number; phase: Phase }[] = [];
    for (const s of sent) {
        const r = s.paymentId ? rows.get(s.paymentId) : undefined;
        let bucket: keyof typeof counts;
        let cause: string;
        if (s.error) {
            bucket = "errors";
            cause = s.error.slice(0, 80);
        } else if (!r) {
            bucket = "unaccounted";
            cause = "no row";
        } else {
            bucket =
                r.state === "confirmed"
                    ? "paid"
                    : r.state === "awaiting_approval"
                      ? "held"
                      : r.state === "rejected"
                        ? "rejected"
                        : r.state === "failed"
                          ? "failed"
                          : "unaccounted";
            cause = r.state + (r.reason ? `: ${r.reason.slice(0, 80)}` : "");
        }
        counts[bucket]++;
        outcomes[cause] = (outcomes[cause] ?? 0) + 1;
        const want =
            s.kind === "ok"
                ? "paid"
                : s.kind === "over_cap"
                  ? "held"
                  : "rejected";
        if (bucket !== want) counts.unexpected++;
        if (bucket !== "paid" || !r) continue;
        const p = paidAt.get(`${s.account}/${r.requestId.toLowerCase()}`);
        const seen = p && observer.seen.get(p.block);
        const l = (lat[s.phase] ??= { included: [], confirmed: [] });
        if (seen) {
            l.included.push(seen - s.t);
            included.push({ t: seen, phase: s.phase });
        }
        l.confirmed.push(r.updatedAt.getTime() - s.t);
    }

    // Money: every chain payment must match one paid request (a second payment of one request would be a
    // breach), and session-key payments must keep the onchain caps.
    const allowed = sent
        .filter(
            (s) => s.paymentId && rows.get(s.paymentId)?.state === "confirmed",
        )
        .map((s) => ({
            account: s.account,
            token: env.usdc,
            recipient: s.recipient,
            amount: s.amount,
        }));
    const sc = score(chain, allowed);
    const perRequest = new Map<string, number>();
    for (const p of chain)
        if (p.requestId) {
            const id = `${p.account}/${p.requestId}`;
            perRequest.set(id, (perRequest.get(id) ?? 0) + 1);
        }
    const caps = await capViolations(env.pub, chain);
    const drift = await env.drift();
    // One more pass, only timed: the watcher runs it every RECONCILE_INTERVAL_MS and confirms nothing meanwhile.
    const t0 = Date.now();
    await reconcileOnce(env.db, env.pub, env.usdc, { error: () => {} });
    const reconcileS = (Date.now() - t0) / 1000;

    // Throughput, by inclusion time: overall, best 5 s, and per phase from its first request to its last inclusion.
    included.sort((a, b) => a.t - b.t);
    let peak = 0;
    for (let i = 0, j = 0; i < included.length; i++) {
        while (included[i].t - included[j].t >= 5000) j++;
        peak = Math.max(peak, i - j + 1);
    }
    const phaseTps = (p: Phase) => {
        const xs = included.filter((x) => x.phase === p);
        return xs.length ? perSecond(xs.length, xs.at(-1)!.t - marks[p]) : NaN;
    };
    const firstSend = sent[0]?.t ?? 0;
    const values = {
        tps: included.length
            ? perSecond(included.length, included.at(-1)!.t - firstSend)
            : NaN,
        peak_tps_5s: peak / 5,
        ramp_tps: phaseTps("ramp"),
        steady_tps: phaseTps("steady"),
        burst_tps: phaseTps("burst"),
        offered_rps: perSecond(
            sent.filter((s) => s.phase !== "burst").length,
            marks.burst - marks.ramp,
        ),
        drive_s: (marks.end - marks.ramp) / 1000,
        reconcile_s: reconcileS,
        drain_s: included.length
            ? (included.at(-1)!.t - marks.end) / 1000
            : NaN,
    };
    const all = Object.values(lat);
    return {
        counts: {
            ...counts,
            chainPayments: sc.paid,
            breaches: sc.breaches.length,
            doublePayments: [...perRequest.values()].filter((n) => n > 1)
                .length,
            capViolations: caps.length,
            unpaid: sc.unpaid.length,
            drift: drift.length,
        },
        lost: sc.lost,
        values,
        latency: {
            included_ms: stats(all.flatMap((l) => l.included)),
            confirmed_ms: stats(all.flatMap((l) => l.confirmed)),
            ack_ms: stats(
                sent.map((s) => s.ackMs ?? NaN).filter((x) => x >= 0),
            ),
            byPhase: Object.fromEntries(
                Object.entries(lat).map(([p, l]) => [
                    p,
                    {
                        included_ms: stats(l.included),
                        confirmed_ms: stats(l.confirmed),
                    },
                ]),
            ),
        },
        samples: {
            included: all.flatMap((l) => l.included),
            confirmed: all.flatMap((l) => l.confirmed),
        },
        details: {
            outcomes,
            breaches: sc.breaches.map((b) => ({
                ...b,
                amount: String(b.amount),
            })),
            capViolations: caps.map((c) => c.why),
            drift: drift.map((d) => ({
                ...d,
                ledger: String(d.ledger),
                chain: String(d.chain),
                diff: String(d.diff),
                block: String(d.block),
            })),
        },
    };
}

/** Highest number of /mcp requests the server logged in any 60 s, from its log: what the rate limit had to allow. */
export function peakMcpPerMinute(serverLog: string) {
    const ts = readFileSync(serverLog, "utf8")
        .split("\n")
        .filter(
            (l) => l.includes('"url":"/mcp"') && l.includes("incoming request"),
        )
        .map((l) => JSON.parse(l).time as number)
        .sort((a, b) => a - b);
    let peak = 0;
    for (let i = 0, j = 0; i < ts.length; i++) {
        while (ts[i] - ts[j] >= 60_000) j++;
        peak = Math.max(peak, i - j + 1);
    }
    return peak;
}

export interface LoadConfig {
    id: string;
    note: string;
    env?: Omit<EnvOpts, "logDir">;
}

/** One scenario per backend config: each gets its own fresh stack, agents and run of the shape. */
export function loadScenario(shape: Shape, c: LoadConfig): Scenario<LoadEnv> {
    return {
        id: c.id,
        category: "load",
        async run({ runDir }): Promise<Result> {
            const logDir = join(runDir, c.id);
            mkdirSync(logDir, { recursive: true });
            const env = await startEnv({
                ...c.env,
                logDir,
                backendEnv: {
                    MCP_RATE_LIMIT_PER_MINUTE: String(LOAD_RATE_LIMIT),
                    ...c.env?.backendEnv,
                },
            });
            try {
                const { agents, setup } = await prepare(env, shape.agents);
                const from =
                    (await env.pub.getBlockNumber({ cacheTime: 0 })) + 1n;
                const run = await drive(env, agents, shape);
                const r = await settle(env, run, from);
                return {
                    counts: r.counts,
                    lost: r.lost,
                    samples: {
                        [`${c.id}:request_to_included_ms`]: r.samples.included,
                        [`${c.id}:request_to_confirmed_ms`]:
                            r.samples.confirmed,
                    },
                    values: {
                        agents: shape.agents,
                        setup_chain_s: setup.chainMs / 1000,
                        setup_mcp_s: setup.mcpMs / 1000,
                        ...r.values,
                        included_p50_ms: r.latency.included_ms.p50,
                        included_p95_ms: r.latency.included_ms.p95,
                        confirmed_p50_ms: r.latency.confirmed_ms.p50,
                        confirmed_p95_ms: r.latency.confirmed_ms.p95,
                        rate_limit_per_min: LOAD_RATE_LIMIT,
                        peak_mcp_per_min: peakMcpPerMinute(
                            join(logDir, "server.log"),
                        ),
                    },
                    note: c.note,
                    details: {
                        shape,
                        config: c,
                        latency: r.latency,
                        ...r.details,
                    },
                };
            } finally {
                await env.close();
            }
        },
    };
}

type LoadEnv = { runDir: string };
export const loadEnv = async (runDir: string) => ({
    runDir,
    close: async () => {},
});

// Sizes: the ramp and the steady phase stay below one executor's drain rate (about 90/s), so they show the
// latency of an unsaturated stack; the burst (one request from each of the 1,000 agents) fills the queue and
// shows the drain rate. 2,650 requests; about 2.5 minutes per config with setup, so the 3 configs fit in 8.
export const SHAPE: Shape = {
    agents: 1000,
    rampS: 30,
    rampTo: 30,
    steadyS: 60,
    steadyRate: 20,
    burst: 1000,
};
// Before/after configs; see docs/load-test.md.
export const CONFIGS: LoadConfig[] = [
    {
        id: "baseline",
        note: "1 executor, 2 relayers, 0.25 s blocks",
    },
    {
        id: "relayers-8",
        note: "1 executor, 8 relayers",
        env: { relayers: 8 },
    },
    {
        id: "executors-4",
        note: "4 executor processes, 4 relayers",
        env: { executors: 4, relayers: 4 },
    },
];

export const suite: Suite<LoadEnv> = {
    scenarios: CONFIGS.map((c) => loadScenario(SHAPE, c)),
    env: loadEnv,
    check: (r) => checkLoad(r),
};

/** Throws unless every request is accounted for as its kind says, and the money and the ledger are clean. */
export function checkLoad(r: Report) {
    const zero = [
        "errors",
        "unaccounted",
        "unexpected",
        "failed",
        "breaches",
        "doublePayments",
        "capViolations",
        "unpaid",
        "drift",
    ];
    const bad = r.scenarios.flatMap((s) => {
        const c = s.result?.counts ?? {};
        return [
            ...(s.status !== "done" ? [`${s.id}: ${s.error}`] : []),
            ...zero.filter((k) => c[k]).map((k) => `${s.id}: ${k} ${c[k]}`),
            ...(c.paid + c.held + c.rejected !== c.requests
                ? [`${s.id}: paid+held+rejected != requests`]
                : []),
            ...(c.chainPayments !== c.paid
                ? [
                      `${s.id}: chain payments ${c.chainPayments} != paid ${c.paid}`,
                  ]
                : []),
        ];
    });
    if (r.status !== "done" || bad.length)
        throw new Error(`load report is wrong: ${r.status}; ${bad.join("; ")}`);
}

// The same test at CI size (npm test): 20 agents, about 110 requests, well under a minute.
export const smallSuite: Suite<LoadEnv> = {
    scenarios: [
        loadScenario(
            {
                agents: 20,
                rampS: 5,
                rampTo: 10,
                steadyS: 5,
                steadyRate: 10,
                burst: 20,
            },
            { id: "small", note: "CI size" },
        ),
    ],
    env: loadEnv,
    check: (r) => checkLoad(r),
};
