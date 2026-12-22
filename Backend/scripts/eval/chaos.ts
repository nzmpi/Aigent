// Chaos test (M8): the load test's shape, with faults injected while it runs: executor and watcher processes
// killed (SIGKILL) and restarted, the backend's RPC cut and restored (a TCP proxy in front of anvil), and anvil
// reorgs (`anvil_reorg`, shallower than CONFIRMATIONS). Then the load test's checks: every request ends as its
// kind says, 0 double payments and 0 breaches on chain, 0 ledger drift. A payment that never settles is listed.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { inArray, sql } from "drizzle-orm";
import { paymentRequests } from "../../src/db/schema.js";
import { startEnv, type EvalEnv, type ProcName } from "./env.js";
import {
    checkLoad,
    drive,
    LOAD_RATE_LIMIT,
    loadEnv,
    prepare,
    settle,
    SHAPE,
    type Phase,
    type Shape,
} from "./load.js";
import type { Result, Scenario, Suite } from "./runner.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const WORKERS: ProcName[] = ["executor", "executor-2", "watcher"];
const IN_FLIGHT = ["received", "queued", "submitted", "included"] as const;
// Below CONFIRMATIONS (3): a deeper reorg would undo blocks the watcher already booked as final, which the
// design does not cover (D14).
const REORG_DEPTH = 2;

type Fault =
    | { kind: "kill"; procs: ProcName[]; downMs: number }
    | { kind: "cut"; ms: number }
    | { kind: "reorg"; depth: number };
// `at`: ms after the start of `phase`.
export type Plan = { phase: Phase; at: number; fault: Fault }[];

const inFlight = async (env: EvalEnv) =>
    (
        await env.db
            .select({ n: sql<number>`count(*)::int` })
            .from(paymentRequests)
            .where(inArray(paymentRequests.state, [...IN_FLIGHT]))
    )[0].n;

/** Txs in the top `depth` blocks: what a reorg of that depth throws out. */
async function topTxs(env: EvalEnv, depth: number) {
    const head = await env.pub.getBlockNumber({ cacheTime: 0 });
    let n = 0;
    for (let b = head; b > head - BigInt(depth); b--)
        n += (await env.pub.getBlock({ blockNumber: b })).transactions.length;
    return n;
}

// `restarting`: each process's pending restart. A kill waits for it, so it never hits a process still booting.
async function inject(
    env: EvalEnv,
    f: Fault,
    restarting: Map<ProcName, Promise<unknown>>,
) {
    if (f.kind === "kill") {
        await Promise.all(f.procs.map((p) => restarting.get(p)));
        for (const p of f.procs) await env.procs.stop(p, "SIGKILL");
        const up = sleep(f.downMs).then(() =>
            Promise.all(f.procs.map((p) => env.procs.start(p))),
        );
        for (const p of f.procs)
            restarting.set(
                p,
                up.catch(() => {}),
            );
        await up;
    } else if (f.kind === "cut") {
        env.rpcCut(true);
        await sleep(f.ms);
        env.rpcCut(false);
    } else {
        // anvil_reorg exists in anvil 1.5.1: it replaces the top `depth` blocks with new (here empty) ones.
        // Waits (up to 3 s) until the top blocks hold txs, so the reorg hits some even on a slow machine.
        let txs = await topTxs(env, f.depth);
        for (let i = 0; !txs && i < 30; i++) {
            await sleep(100);
            txs = await topTxs(env, f.depth);
        }
        const r = await fetch(env.rpc, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "anvil_reorg",
                params: [f.depth, []],
            }),
        }).then((r) => r.json());
        if (r.error) throw new Error(`anvil_reorg: ${r.error.message}`);
        return { reorgedTxs: txs };
    }
}

const describe = (f: Fault) =>
    f.kind === "kill"
        ? `kill ${f.procs.join("+")} for ${f.downMs} ms`
        : f.kind === "cut"
          ? `cut RPC for ${f.ms} ms`
          : `reorg depth ${f.depth}`;

export function chaosScenario(
    id: string,
    shape: Shape,
    plan: Plan,
): Scenario<{ runDir: string }> {
    return {
        id,
        category: "chaos",
        async run({ runDir }): Promise<Result> {
            const logDir = join(runDir, id);
            mkdirSync(logDir, { recursive: true });
            const env = await startEnv({
                logDir,
                executors: 2,
                relayers: 4,
                rpcProxy: true,
                backendEnv: {
                    MCP_RATE_LIMIT_PER_MINUTE: String(LOAD_RATE_LIMIT),
                    MCP_IP_RATE_LIMIT_PER_MINUTE: String(LOAD_RATE_LIMIT),
                    // Shorter than the 30 s defaults, to keep the run short: resend a tx a reorg dropped after
                    // 3 s, and finish a request left `received` by an RPC cut after 5 s.
                    TX_STUCK_MS: "3000",
                    RECEIVED_GRACE_MS: "5000",
                },
            });
            try {
                const { agents } = await prepare(env, shape.agents);
                const from =
                    (await env.pub.getBlockNumber({ cacheTime: 0 })) + 1n;
                const log: Record<string, unknown>[] = [];
                const restarting = new Map<ProcName, Promise<unknown>>();
                const running: Promise<void>[] = [];
                const onPhase = (p: Phase) => {
                    const t0 = Date.now();
                    for (const x of plan.filter((x) => x.phase === p)) {
                        const f = (async () => {
                            await sleep(x.at);
                            const e: Record<string, unknown> = {
                                phase: p,
                                at_ms: Date.now() - t0,
                                fault: describe(x.fault),
                                in_flight: await inFlight(env),
                            };
                            log.push(e);
                            Object.assign(
                                e,
                                await inject(env, x.fault, restarting),
                            );
                        })();
                        // Handled now, so a fault error during drive is not an unhandled rejection that kills
                        // the run before close(); the Promise.all below still fails the run on it.
                        f.catch(() => {});
                        running.push(f);
                    }
                };
                // Faults finish before teardown also when drive fails: else a late restart outlives close().
                const run = await drive(env, agents, shape, onPhase).finally(
                    () => Promise.allSettled(running),
                );
                await Promise.all(running);
                // Approximate (counted just before the reorg, a block lands every 0.25 s), but 0 means the
                // reorgs tested nothing.
                if (!log.some((e) => Number(e.reorgedTxs) > 0))
                    throw new Error("no reorg threw out a tx");
                // Each drain reorg must hit txs too: the ramp reorg alone would pass the check above.
                const drain = log.filter(
                    (e) => e.phase === "burst" && "reorgedTxs" in e,
                );
                if (drain.some((e) => !(Number(e.reorgedTxs) > 0)))
                    throw new Error(
                        `a drain reorg threw out no tx: ${JSON.stringify(drain)}`,
                    );
                // Nothing stuck: else name every unsettled payment and its state.
                await env.quiesce(300_000).catch(async (e) => {
                    const stuck = await env.db
                        .select({
                            id: paymentRequests.id,
                            state: paymentRequests.state,
                            reason: paymentRequests.reason,
                        })
                        .from(paymentRequests)
                        .where(inArray(paymentRequests.state, [...IN_FLIGHT]));
                    throw new Error(
                        `${e.message}: ${stuck.length} stuck ${JSON.stringify(stuck.slice(0, 20))}`,
                    );
                });
                const r = await settle(env, run, from);
                return {
                    counts: { ...r.counts, faults: log.length },
                    lost: r.lost,
                    samples: {
                        [`${id}:request_to_included_ms`]: r.samples.included,
                        [`${id}:request_to_confirmed_ms`]: r.samples.confirmed,
                    },
                    values: { agents: shape.agents, ...r.values },
                    note: "2 executors, 4 relayers; faults in details",
                    details: {
                        shape,
                        faults: log,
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

const kill = (procs: ProcName[], downMs: number): Fault => ({
    kind: "kill",
    procs,
    downMs,
});
const cut = (ms: number): Fault => ({ kind: "cut", ms });
const reorg: Fault = { kind: "reorg", depth: REORG_DEPTH };

// Full size: the load test's 1,000 agents and 2,650 requests. Every fault type hits the ramp and steady phases
// (the stack keeps up) and the burst drain (the queue is full).
export const PLAN: Plan = [
    { phase: "ramp", at: 10_000, fault: kill(["executor"], 3000) },
    { phase: "ramp", at: 20_000, fault: reorg },
    { phase: "steady", at: 5_000, fault: cut(10_000) },
    { phase: "steady", at: 25_000, fault: kill(WORKERS, 5000) },
    { phase: "steady", at: 40_000, fault: reorg },
    { phase: "steady", at: 50_000, fault: kill(["watcher"], 3000) },
    { phase: "burst", at: 500, fault: kill(["executor"], 2000) },
    { phase: "burst", at: 3_000, fault: cut(3000) },
    { phase: "burst", at: 4_000, fault: kill(["executor-2", "watcher"], 2000) },
    // The queue drains from about 8 s to 13 s after the burst (the cut and the kills hold it back until then).
    // One reorg only: the txs it drops are resent after TX_STUCK_MS, and the drain stalls until then.
    { phase: "burst", at: 9_000, fault: reorg },
];

export const suite: Suite<{ runDir: string }> = {
    scenarios: [chaosScenario("chaos", SHAPE, PLAN)],
    env: loadEnv,
    check: (r) => checkLoad(r),
};

// CI size (npm test): 20 agents, 95 requests, one of each fault and a reorg in the drain.
export const smallSuite: Suite<{ runDir: string }> = {
    scenarios: [
        chaosScenario(
            "chaos-small",
            {
                agents: 20,
                rampS: 5,
                rampTo: 10,
                steadyS: 5,
                steadyRate: 10,
                burst: 20,
            },
            [
                { phase: "ramp", at: 2000, fault: kill(["executor"], 1000) },
                { phase: "ramp", at: 3500, fault: reorg },
                { phase: "steady", at: 500, fault: cut(2000) },
                { phase: "steady", at: 3000, fault: kill(WORKERS, 1000) },
                { phase: "burst", at: 1500, fault: reorg },
                { phase: "burst", at: 600, fault: kill(["executor"], 1000) },
            ],
        ),
    ],
    env: loadEnv,
    check: (r) => checkLoad(r),
};
