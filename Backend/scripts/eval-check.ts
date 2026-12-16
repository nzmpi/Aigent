// Eval harness logic without a chain: scoring, percentiles, rate pacing, pause and resume, report files.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { percentile, runSuite, waitFor, type Suite } from "./eval/runner.js";
import { score, type ChainPayment } from "./eval/truth.js";
import { ok } from "./lib/harness.js";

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

// runSuite: pauses on a day budget, resumes the same run later without redoing finished scenarios.
const out = mkdtempSync(join(tmpdir(), "aigent-eval-check-"));
try {
    let now = T;
    let envs = 0;
    let closed = 0;
    const ran: string[] = [];
    const suite: Suite<{ tag: string }> = {
        budgets: { llm: { perDay: 2 } },
        env: async () => ({
            tag: `env${++envs}`,
            close: async () => void closed++,
        }),
        scenarios: ["a", "b", "c"].map((id) => ({
            id,
            category: id === "c" ? "y" : "x",
            cost: { llm: 1 },
            async run(e) {
                ran.push(`${id}@${e.tag}`);
                now += 1000;
                if (id === "b") throw new Error("boom");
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
    await runSuite("t", suite, { ...opts, resume: true }).then((r) =>
        ok(
            r.status === "paused" && ran.length === 2,
            "runner: resume still paused while the budget is spent",
        ),
    );
    now += 86_400_000;
    const r2 = await runSuite("t", suite, { ...opts, resume: true });
    ok(
        r2.runId === r1.runId && r2.status === "done",
        "runner: resume finishes the same run",
    );
    ok(
        ran.join() === "a@env1,b@env1,b@env2,c@env2",
        "runner: done scenarios are not rerun, a failed one is",
    );
    ok(
        r2.totals.errors === 1 &&
            r2.byCategory.y.counts.n === 1 &&
            r2.totals.lost["0xt"] === "8",
        "runner: totals per category",
    );
    ok(
        r2.totals.samples.ms.n === 2 && r2.totals.samples.ms.p95 === 30,
        "runner: samples aggregated",
    );
    const md = readFileSync(join(out, "t", r1.runId, "report.md"), "utf8");
    ok(
        md.includes("Status: **done**") && md.includes("| b | x | error |"),
        "runner: markdown report written",
    );
    ok(
        JSON.parse(
            readFileSync(join(out, "t", r1.runId, "report.json"), "utf8"),
        ).status === "done",
        "runner: JSON report written",
    );
    let threw = false;
    await runSuite("t", suite, { ...opts, resume: true }).catch(
        () => (threw = true),
    );
    ok(threw, "runner: nothing to resume after a finished run");
} finally {
    rmSync(out, { recursive: true, force: true });
}
