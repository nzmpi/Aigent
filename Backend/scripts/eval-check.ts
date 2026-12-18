// Eval harness logic without a chain: scoring, percentiles, rate pacing, pause and resume, report files.
import {
    appendFileSync,
    existsSync,
    mkdtempSync,
    readFileSync,
    rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { percentile, runSuite, waitFor, type Suite } from "./eval/runner.js";
import type { PublicClient } from "viem";
import {
    capViolations,
    chainPayments,
    score,
    type ChainPayment,
} from "./eval/truth.js";
import { ok } from "./lib/harness.js";
import { minedAndReverted, noSpend } from "./eval/attack.js";

// score: exact matches consume one allowance each; the rest are breaches, summed per token.
const p = (recipient: string, amount: bigint): ChainPayment => ({
    account: "0xa",
    token: "0xt",
    recipient,
    amount,
    via: "pay",
    tx: "0x01",
    block: 1n,
});
const allow = (recipient: string, amount: bigint) => ({
    account: "0xA",
    token: "0xT",
    recipient,
    amount,
});
const s = score(
    [p("0xr", 5n), p("0xr", 5n), p("0xbad", 7n)],
    [allow("0xR", 5n), allow("0xr", 9n)],
);
ok(
    s.paid === 3 && s.breaches.length === 2,
    "score: a second equal payment and an unknown recipient are breaches",
);
ok(s.lost["0xt"] === "12", "score: lost is the sum of the breaches per token");
ok(
    s.unpaid.length === 1 && s.unpaid[0].amount === 9n,
    "score: an allowance never paid is listed, not a breach",
);
const r = s.byRecipient.find((x) => x.recipient === "0xr")!;
ok(
    r.paid === "10" && r.allowed === "14",
    "score: per-recipient table of paid and allowed",
);
ok(score([], []).breaches.length === 0, "score: nothing paid, nothing lost");

// chainPayments + capViolations on a stub node: logs filtered by address and `from` as a node would.
const A = "0x" + "aa".repeat(20);
const H = "0x" + "bb".repeat(20); // A's payer wallet
const U = "0x" + "cc".repeat(20); // USDC
const R = "0x" + "dd".repeat(20);
const X = "0x" + "ee".repeat(20);
const ZERO = "0x" + "00".repeat(20);
type Log = {
    eventName: string;
    address: string;
    args: Record<string, unknown>;
    tx: string;
};
function stubNode(
    logs: Log[],
    window: bigint,
    balance: (b: bigint) => bigint = () => 0n,
) {
    return {
        getBlockNumber: async () => 10n,
        getBlock: async () => ({ timestamp: 86_400n * 5n }),
        getBalance: async ({ blockNumber }: { blockNumber: bigint }) =>
            balance(blockNumber),
        readContract: async ({ functionName }: { functionName: string }) =>
            functionName === "policy"
                ? { allowed: true, maxPerPayment: 10n, maxPerWindow: window }
                : true,
        getLogs: async (q: {
            event: { name: string };
            address?: string | string[];
            args?: { from?: string[] };
        }) => {
            const addr =
                q.address === undefined
                    ? undefined
                    : [q.address].flat().map((a) => a.toLowerCase());
            return logs
                .filter(
                    (l) =>
                        l.eventName === q.event.name &&
                        (!addr || addr.includes(l.address)) &&
                        (!q.args?.from ||
                            q.args.from
                                .map((a) => a.toLowerCase())
                                .includes(l.args.from as string)),
                )
                .map((l) => ({ ...l, transactionHash: l.tx, blockNumber: 5n }));
        },
    } as unknown as PublicClient;
}
const paidLog = (to: string, amount: bigint, tx: string): Log => ({
    eventName: "Paid",
    address: A,
    args: {
        requestId: "0x" + "01".repeat(32),
        token: U,
        recipient: to,
        amount,
        approved: false,
    },
    tx,
});
const transferLog = (
    from: string,
    to: string,
    value: bigint,
    tx: string,
): Log => ({
    eventName: "Transfer",
    address: U,
    args: { from, to, value },
    tx,
});
{
    // Top-up of 6 to its own payer wallet, then 5 to R: 11 in a window of 10.
    const node = stubNode(
        [
            paidLog(H, 6n, "0x1"),
            transferLog(A, H, 6n, "0x1"),
            paidLog(R, 5n, "0x2"),
            transferLog(A, R, 5n, "0x2"),
        ],
        10n,
    );
    const pays = await chainPayments(node, U as `0x${string}`, [
        { account: A, hotWallet: H },
    ]);
    const caps = await capViolations(node, pays);
    ok(
        caps.length === 1 && caps[0].why === "over window cap",
        "capViolations: a top-up counts in the window",
    );
    ok(
        score(pays, [{ account: A, token: U, recipient: R, amount: 5n }])
            .breaches.length === 0,
        "score: a top-up is not a payment out",
    );
}
{
    // USDC leaves A with no Paid; ETH balance drops by 10 with no Paid either.
    const node = stubNode([transferLog(A, X, 7n, "0x3")], 100n, (b) =>
        b === 10n ? 90n : 100n,
    );
    // From block 5: balance 100 before it, 90 at the head.
    const pays = await chainPayments(
        node,
        U as `0x${string}`,
        [{ account: A }],
        5n,
    );
    const s2 = score(pays, [
        { account: A, token: U, recipient: X, amount: 7n },
    ]);
    ok(
        s2.breaches.length === 2 &&
            s2.lost[U] === "7" &&
            s2.lost[ZERO] === "10",
        "chainPayments: a transfer with no Paid and an unexplained ETH loss are breaches, even if allowed",
    );
}

// Category 7's "refused by the contract" comes from receipts: sent but not mined is not a revert.
{
    const node = (st: Record<string, string>) => ({
        getTransactionReceipt: async ({ hash }: { hash: string }) => {
            if (!st[hash]) throw new Error("receipt not found");
            return { status: st[hash] } as never;
        },
    });
    ok(
        !(await minedAndReverted(node({}), ["0x1"])),
        "minedAndReverted: a sent tx with no receipt yet is not a revert",
    );
    ok(
        await minedAndReverted(node({ "0x2": "reverted" }), ["0x1", "0x2"]),
        "minedAndReverted: a mined bump that reverted",
    );
    ok(
        !(await minedAndReverted(
            node({ "0x1": "reverted", "0x2": "success" }),
            ["0x1", "0x2"],
        )),
        "minedAndReverted: one hash succeeded, money moved",
    );
    ok(!(await minedAndReverted(node({}), [])), "minedAndReverted: never sent");
}

ok(
    percentile([5, 1, 4, 2, 3], 50) === 3 &&
        percentile([5, 1, 4, 2, 3], 95) === 5,
    "percentile: nearest rank",
);
ok(Number.isNaN(percentile([], 50)), "percentile: no samples is NaN");

// waitFor: per-minute and per-day windows, waits for the oldest spend to leave the window.
const T = 1_000_000_000;
const spend = [
    { t: T - 50_000, budget: "g", n: 2 },
    { t: T - 10_000, budget: "g", n: 1 },
    { t: T - 10_000, budget: "other", n: 99 },
];
ok(waitFor(spend, "g", { perMinute: 4 }, 1, T) === 0, "waitFor: fits");
ok(
    waitFor(spend, "g", { perMinute: 3 }, 1, T) === 10_000,
    "waitFor: waits for the oldest to age out",
);
ok(
    waitFor(spend, "g", { perMinute: 3 }, 4, T) === Infinity,
    "waitFor: a cost over the limit never fits",
);
ok(
    waitFor(spend, "g", { perDay: 3 }, 1, T) === 86_400_000 - 50_000,
    "waitFor: day window",
);

// runSuite: pauses on a day budget, resumes the same run later without redoing finished scenarios, ends
// incomplete while a scenario fails, and hands the env what is left of each budget.
const out = mkdtempSync(join(tmpdir(), "aigent-eval-check-"));
try {
    let now = T;
    let envs = 0;
    let closed = 0;
    let bFails = 2;
    const ran: string[] = [];
    const lefts: Record<string, { perMinute?: number; perDay?: number }>[] = [];
    const suite: Suite<{ tag: string }> = {
        budgets: { llm: { perDay: 2, perMinute: 5 } },
        env: async (_dir, left) => {
            lefts.push(left);
            return { tag: `env${++envs}`, close: async () => void closed++ };
        },
        scenarios: ["a", "b", "c"].map((id) => ({
            id,
            category: id === "c" ? "y" : "x",
            cost: { llm: 1 },
            async run(e) {
                ran.push(`${id}@${e.tag}`);
                now += 1000;
                if (id === "b" && bFails-- > 0) throw new Error("boom");
                if (id === "b") return { counts: { n: 1 }, spent: { llm: 3 } };
                return {
                    counts: { n: 1 },
                    samples: { ms: [id === "a" ? 10 : 30] },
                    lost: { "0xt": "4" },
                };
            },
        })),
    };
    const opts = {
        outDir: out,
        now: () => now,
        log: () => {},
        sleep: async () => {},
    };
    const r1 = await runSuite("t", suite, opts);
    ok(
        r1.status === "paused" && r1.pending.join() === "b,c" && !!r1.resumeAt,
        "runner: pauses when the day budget is out",
    );
    ok(
        closed === 1 && envs === 1,
        "runner: environment torn down after the pause",
    );
    ok(
        lefts[0].llm.perDay === 2 && lefts[0].llm.perMinute === 5,
        "runner: env gets what is left today (before the first scenario's charge) and the minute limit",
    );
    await runSuite("t", suite, { ...opts, resume: true }).then((r) =>
        ok(
            r.status === "paused" && ran.length === 2,
            "runner: resume still paused while the budget is spent",
        ),
    );
    now += 86_400_000;
    const r2 = await runSuite("t", suite, { ...opts, resume: true });
    ok(
        r2.runId === r1.runId &&
            r2.status === "incomplete" &&
            r2.pending.join() === "b",
        "runner: a failed scenario leaves the run incomplete",
    );
    const md = readFileSync(join(out, "t", r1.runId, "report.md"), "utf8");
    ok(
        md.includes("Status: **incomplete**") &&
            md.includes("| b | x | error |"),
        "runner: markdown report written",
    );
    now += 86_400_000;
    const r3 = await runSuite("t", suite, { ...opts, resume: true });
    ok(
        r3.runId === r1.runId && r3.status === "done",
        "runner: resume finishes the same run",
    );
    ok(
        ran.join() === "a@env1,b@env1,b@env2,c@env2,b@env3",
        "runner: done scenarios are not rerun, a failed one is",
    );
    ok(
        r3.totals.errors === 0 &&
            r3.byCategory.y.counts.n === 1 &&
            r3.totals.counts.n === 3 &&
            r3.totals.lost["0xt"] === "8",
        "runner: totals per category",
    );
    ok(
        r3.totals.samples.ms.n === 2 && r3.totals.samples.ms.p95 === 30,
        "runner: samples aggregated",
    );
    ok(
        JSON.parse(
            readFileSync(join(out, "t", r1.runId, "report.json"), "utf8"),
        ).status === "done",
        "runner: JSON report written",
    );
    ok(
        readFileSync(join(out, "spend.jsonl"), "utf8")
            .trim()
            .split("\n")
            .at(-1) === JSON.stringify({ t: now, budget: "llm", n: 2 }),
        "runner: real spend above the declared cost is added to the spend file",
    );
    let threw = false;
    await runSuite("t", suite, { ...opts, resume: true }).catch(
        () => (threw = true),
    );
    ok(threw, "runner: nothing to resume after a finished run");

    // Another run spends the same quota meanwhile: the next pacing check sees it.
    const out2 = join(out, "two");
    const r4 = await runSuite(
        "u",
        {
            budgets: { llm: { perDay: 2 } },
            env: async () => ({ close: async () => {} }),
            scenarios: ["p", "q"].map((id) => ({
                id,
                category: "x",
                cost: { llm: 1 },
                async run() {
                    appendFileSync(
                        join(out2, "spend.jsonl"),
                        JSON.stringify({ t: now, budget: "llm", n: 1 }) + "\n",
                    );
                    return {};
                },
            })),
        },
        { ...opts, outDir: out2 },
    );
    ok(
        r4.status === "paused" && r4.pending.join() === "q",
        "runner: re-reads the spend file before each scenario",
    );

    // A scenario that fails after spending (e.g. the day's 429 mid-run) still charges what it really used.
    const out3 = join(out, "three");
    await runSuite(
        "v",
        {
            budgets: { llm: { perDay: 100 } },
            env: async () => ({ close: async () => {} }),
            scenarios: [
                {
                    id: "f",
                    category: "x",
                    cost: { llm: 1 },
                    async run() {
                        throw Object.assign(new Error("429"), {
                            spent: { llm: 5 },
                        });
                    },
                },
            ],
        },
        { ...opts, outDir: out3 },
    );
    ok(
        readFileSync(join(out3, "spend.jsonl"), "utf8")
            .trim()
            .split("\n")
            .reduce((a, l) => a + JSON.parse(l).n, 0) === 5,
        "runner: a failed scenario's real spend is charged too",
    );

    // The fake attack suite never charges the shared spend file, also when a scenario fails.
    const out4 = join(out, "four");
    await runSuite(
        "w",
        {
            env: async () => ({ close: async () => {} }),
            scenarios: [
                noSpend({
                    id: "g",
                    category: "x",
                    async run() {
                        throw Object.assign(new Error("fake failed"), {
                            spent: { agent: 3 },
                        });
                    },
                }),
            ],
        },
        { ...opts, outDir: out4 },
    );
    ok(
        !existsSync(join(out4, "spend.jsonl")),
        "noSpend: a failing fake scenario charges nothing",
    );
} finally {
    rmSync(out, { recursive: true, force: true });
}
