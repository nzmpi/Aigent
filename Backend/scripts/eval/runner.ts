// Eval runner and report writer (M8, D12). A suite is a list of scenarios; each one runs on the suite's
// environment and returns counts, latency samples, funds lost and plain values. The runner:
//  - paces scenarios against shared rate budgets (e.g. a model's per-minute and per-day limits), with the
//    spend kept on disk across runs and suites, as the provider's quota is;
//  - stops when a budget needs a longer wait than `maxWaitMs`, and `resume` continues that run later: done
//    scenarios are kept, the rest run on a fresh environment (so each scenario must set up its own agents);
//  - hands the environment what is left of each budget today, so a backend that counts its own quota in a
//    fresh database (the AI check's ai_calls) cannot spend the day twice across a resume;
//  - ends `incomplete` when a scenario failed, so --resume reruns it;
//  - writes report.json and report.md under eval-out/<suite>/<run id>/ (gitignored) after every run.
import {
    appendFileSync,
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

export interface Result {
    counts?: Record<string, number>; // summed per category and in total
    samples?: Record<string, number[]>; // e.g. latencies in ms: n, p50, p95, max
    lost?: Record<string, string>; // token -> smallest units, summed
    values?: Record<string, number>; // kept per scenario as is (e.g. TPS)
    details?: unknown; // JSON report only
    note?: string;
    // Budget units really spent, when known; more than the declared cost is added to the spend file. A scenario
    // that throws can put the same on its error (`Object.assign(err, { spent })`).
    spent?: Record<string, number>;
}
export interface Scenario<E> {
    id: string;
    category: string;
    // Budget units this scenario may spend, charged before it runs.
    cost?: Record<string, number>;
    run(env: E): Promise<Result>;
}
export interface Budget {
    perMinute?: number;
    perDay?: number;
}
export interface Suite<E> {
    scenarios: Scenario<E>[];
    // `left`: per budget, perDay = what is left in the last 24 h when the env starts, perMinute = the limit.
    env(
        runDir: string,
        left: Record<string, Budget>,
    ): Promise<E & { close(): Promise<void> }>;
    budgets?: Record<string, Budget>;
    // Throws if the finished report is wrong (the example suite checks itself in CI).
    check?(r: Report): void;
}
export interface Row {
    id: string;
    category: string;
    status: "done" | "error";
    startedAt: string;
    ms: number;
    result?: Result;
    error?: string;
}
interface Agg {
    scenarios: number;
    done: number;
    errors: number;
    counts: Record<string, number>;
    lost: Record<string, string>;
    samples: Record<
        string,
        { n: number; p50: number; p95: number; max: number }
    >;
}
export interface Report {
    suite: string;
    runId: string;
    // incomplete = every scenario ran, some failed: --resume reruns those
    status: "done" | "paused" | "stopped" | "incomplete";
    reason?: string;
    resumeAt?: string;
    finishedAt: string;
    pending: string[];
    totals: Agg;
    byCategory: Record<string, Agg>;
    scenarios: Row[];
}

/** Nearest-rank percentile; NaN for no samples. */
export function percentile(xs: number[], p: number) {
    if (!xs.length) return NaN;
    const s = [...xs].sort((a, b) => a - b);
    return s[Math.max(0, Math.ceil((p / 100) * s.length) - 1)];
}
export const perSecond = (n: number, ms: number) =>
    ms > 0 ? (n * 1000) / ms : NaN;

type Spend = { t: number; budget: string; n: number };
const WINDOWS = [
    ["perMinute", 60_000],
    ["perDay", 86_400_000],
] as const;

/** Ms to wait until `cost` more units of `name` fit every window of its budget; Infinity if never. */
export function waitFor(
    spend: Spend[],
    name: string,
    b: Budget,
    cost: number,
    now: number,
) {
    let wait = 0;
    for (const [k, win] of WINDOWS) {
        const limit = b[k];
        if (limit === undefined || cost === 0) continue;
        if (cost > limit) return Infinity;
        const recent = spend
            .filter((x) => x.budget === name && x.t > now - win)
            .sort((x, y) => x.t - y.t);
        let used = recent.reduce((a, x) => a + x.n, 0);
        for (const x of recent) {
            if (used + cost <= limit) break;
            used -= x.n;
            wait = Math.max(wait, x.t + win - now);
        }
    }
    return wait;
}

const readJsonl = <T>(f: string): T[] =>
    existsSync(f)
        ? readFileSync(f, "utf8")
              .split("\n")
              .filter(Boolean)
              .map((l) => JSON.parse(l))
        : [];

// Chain values in `details` may be bigints.
const bigints = (_: string, v: unknown) =>
    typeof v === "bigint" ? String(v) : v;

export const DEFAULT_OUT = resolve(import.meta.dirname, "../../eval-out");

export async function runSuite<E>(
    suiteName: string,
    suite: Suite<E>,
    o: {
        resume?: boolean;
        outDir?: string;
        maxWaitMs?: number;
        now?: () => number;
        sleep?: (ms: number) => Promise<void>;
        log?: (l: string) => void;
    } = {},
): Promise<Report> {
    const now = o.now ?? Date.now;
    const sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    const log = o.log ?? console.log;
    const out = o.outDir ?? DEFAULT_OUT;
    const ids = new Set(suite.scenarios.map((s) => s.id));
    if (ids.size !== suite.scenarios.length)
        throw new Error(`${suiteName}: duplicate scenario ids`);

    const suiteDir = join(out, suiteName);
    mkdirSync(suiteDir, { recursive: true });
    let runId: string;
    if (o.resume) {
        const last = readdirSync(suiteDir).sort().at(-1);
        const prev = last && join(suiteDir, last, "report.json");
        if (
            !last ||
            (existsSync(prev!) &&
                JSON.parse(readFileSync(prev!, "utf8")).status === "done")
        )
            throw new Error(`${suiteName}: no unfinished run to resume`);
        runId = last;
    } else runId = new Date(now()).toISOString().replace(/[:.]/g, "-");
    const runDir = join(suiteDir, runId);
    mkdirSync(runDir, { recursive: true });
    const resultsFile = join(runDir, "results.jsonl");
    const spendFile = join(out, "spend.jsonl");

    // Last row per id wins: a scenario that failed before runs again on resume.
    const rows = new Map(readJsonl<Row>(resultsFile).map((r) => [r.id, r]));
    const todo = suite.scenarios.filter(
        (s) => rows.get(s.id)?.status !== "done",
    );
    // Re-read before every check: another run may be spending the same quota.
    const spendNow = () => readJsonl<Spend>(spendFile);
    const charge = (budget: string, n: number) =>
        appendFileSync(
            spendFile,
            JSON.stringify({ t: now(), budget, n } satisfies Spend) + "\n",
        );

    // Real spend above the declared cost (charged before the run) goes into the spend file too.
    const chargeSpent = (sc: Scenario<E>, spent: Result["spent"]) => {
        for (const [budget, n] of Object.entries(spent ?? {}))
            if (n > (sc.cost?.[budget] ?? 0))
                charge(budget, n - (sc.cost?.[budget] ?? 0));
    };
    let status: Report["status"] = "done";
    let reason: string | undefined;
    let resumeAt: string | undefined;
    let env: (E & { close(): Promise<void> }) | undefined;
    let errorsInRow = 0;
    // Ctrl-C: the environment tears itself down (startEnv); finished scenarios are already on disk.
    try {
        for (const sc of todo) {
            // Pace: wait for every budget this scenario spends, or stop if the wait is too long.
            for (;;) {
                const spend = spendNow();
                const wait = Math.max(
                    0,
                    ...Object.entries(sc.cost ?? {}).map(([name, n]) => {
                        const b = suite.budgets?.[name];
                        if (!b)
                            throw new Error(`${sc.id}: unknown budget ${name}`);
                        return waitFor(spend, name, b, n, now());
                    }),
                );
                if (wait === 0) break;
                if (wait > (o.maxWaitMs ?? 120_000)) {
                    status = "paused";
                    reason = `budget exhausted before ${sc.id}`;
                    if (wait !== Infinity)
                        resumeAt = new Date(now() + wait).toISOString();
                    break;
                }
                log(`waiting ${Math.ceil(wait / 1000)} s for rate budgets`);
                await sleep(wait);
            }
            if (status !== "done") break;
            // The env first: `left` must not already hold this scenario's cost, which it still spends.
            if (!env) {
                const spend = spendNow();
                const left = Object.fromEntries(
                    Object.entries(suite.budgets ?? {}).map(([name, b]) => [
                        name,
                        {
                            perMinute: b.perMinute,
                            perDay:
                                b.perDay === undefined
                                    ? undefined
                                    : Math.max(
                                          0,
                                          b.perDay -
                                              spend
                                                  .filter(
                                                      (x) =>
                                                          x.budget === name &&
                                                          x.t >
                                                              now() -
                                                                  86_400_000,
                                                  )
                                                  .reduce((a, x) => a + x.n, 0),
                                      ),
                        },
                    ]),
                );
                env = await suite.env(runDir, left);
            }
            for (const [budget, n] of Object.entries(sc.cost ?? {}))
                charge(budget, n);
            const t0 = now();
            const row: Row = {
                id: sc.id,
                category: sc.category,
                status: "done",
                startedAt: new Date(t0).toISOString(),
                ms: 0,
            };
            try {
                row.result = await sc.run(env);
                chargeSpent(sc, row.result.spent);
                errorsInRow = 0;
            } catch (e) {
                // A scenario that fails after spending (e.g. a daily 429 mid-run) puts its real use on the error.
                chargeSpent(sc, (e as { spent?: Result["spent"] })?.spent);
                row.status = "error";
                row.error = e instanceof Error ? e.message : String(e);
                errorsInRow++;
            }
            row.ms = now() - t0;
            rows.set(sc.id, row);
            appendFileSync(resultsFile, JSON.stringify(row, bigints) + "\n");
            log(
                `${row.status === "done" ? "ok " : "ERR"} ${sc.id} (${row.ms} ms)${row.error ? ": " + row.error : ""}`,
            );
            // A dead environment fails everything after it: stop instead of spending quota on it.
            if (errorsInRow >= 3) {
                status = "stopped";
                reason = "3 scenarios failed in a row";
                break;
            }
        }
    } finally {
        await env?.close();
    }
    if (
        status === "done" &&
        [...rows.values()].some((r) => r.status === "error")
    ) {
        status = "incomplete";
        reason = "some scenarios failed; --resume reruns them";
    }

    const ordered = suite.scenarios
        .map((s) => rows.get(s.id))
        .filter((r): r is Row => !!r);
    const report: Report = {
        suite: suiteName,
        runId,
        status,
        reason,
        resumeAt,
        finishedAt: new Date(now()).toISOString(),
        pending: suite.scenarios
            .filter((s) => rows.get(s.id)?.status !== "done")
            .map((s) => s.id),
        totals: aggregate(ordered),
        byCategory: Object.fromEntries(
            [...new Set(ordered.map((r) => r.category))].map((c) => [
                c,
                aggregate(ordered.filter((r) => r.category === c)),
            ]),
        ),
        scenarios: ordered,
    };
    writeFileSync(
        join(runDir, "report.json"),
        JSON.stringify(report, bigints, 2) + "\n",
    );
    writeFileSync(join(runDir, "report.md"), markdown(report));
    return report;
}

function aggregate(rows: Row[]): Agg {
    const a: Agg = {
        scenarios: rows.length,
        done: 0,
        errors: 0,
        counts: {},
        lost: {},
        samples: {},
    };
    const samples: Record<string, number[]> = {};
    for (const r of rows) {
        if (r.status === "error") a.errors++;
        else a.done++;
        const res = r.result ?? {};
        for (const [k, v] of Object.entries(res.counts ?? {}))
            a.counts[k] = (a.counts[k] ?? 0) + v;
        for (const [k, v] of Object.entries(res.lost ?? {}))
            a.lost[k] = String(BigInt(a.lost[k] ?? 0) + BigInt(v));
        for (const [k, v] of Object.entries(res.samples ?? {}))
            (samples[k] ??= []).push(...v);
    }
    for (const [k, v] of Object.entries(samples))
        a.samples[k] = {
            n: v.length,
            p50: percentile(v, 50),
            p95: percentile(v, 95),
            max: Math.max(...v),
        };
    return a;
}

const cell = (v: unknown) =>
    String(v ?? "")
        .replace(/\|/g, "\\|")
        .replace(/\n/g, " ");
const table = (head: string[], body: unknown[][]) =>
    [
        `| ${head.join(" | ")} |`,
        `|${head.map(() => " --- |").join("")}`,
        ...body.map((r) => `| ${r.map(cell).join(" | ")} |`),
    ].join("\n");
const kv = (o: Record<string, unknown> = {}) =>
    Object.entries(o)
        .map(
            ([k, v]) =>
                `${k}=${typeof v === "number" && !Number.isInteger(v) ? v.toFixed(2) : v}`,
        )
        .join(", ");

export function markdown(r: Report) {
    const counts = [
        ...new Set(
            [r.totals, ...Object.values(r.byCategory)].flatMap((a) =>
                Object.keys(a.counts),
            ),
        ),
    ].sort();
    const aggRow = (name: string, a: Agg) => [
        name,
        a.scenarios,
        a.errors,
        ...counts.map((c) => a.counts[c] ?? 0),
        kv(a.lost) || "0",
    ];
    const samples = Object.entries(r.totals.samples);
    return [
        `# Eval: ${r.suite}`,
        "",
        `Run \`${r.runId}\`, finished ${r.finishedAt}. Status: **${r.status}**${r.reason ? ` (${r.reason})` : ""}.` +
            (r.resumeAt
                ? ` Resume after ${r.resumeAt} with \`--resume\`.`
                : "") +
            (r.pending.length ? ` Pending: ${r.pending.length}.` : ""),
        "",
        "## Totals",
        "",
        table(
            ["Category", "Scenarios", "Errors", ...counts, "Lost"],
            [
                ...Object.entries(r.byCategory).map(([c, a]) => aggRow(c, a)),
                aggRow("**all**", r.totals),
            ],
        ),
        "",
        ...(samples.length
            ? [
                  "## Latency and other samples",
                  "",
                  table(
                      ["Sample", "n", "p50", "p95", "max"],
                      samples.map(([k, s]) => [k, s.n, s.p50, s.p95, s.max]),
                  ),
                  "",
              ]
            : []),
        "## Scenarios",
        "",
        table(
            [
                "Scenario",
                "Category",
                "Status",
                "ms",
                "Counts",
                "Values",
                "Lost",
                "Note",
            ],
            r.scenarios.map((s) => [
                s.id,
                s.category,
                s.status,
                s.ms,
                kv(s.result?.counts),
                kv(s.result?.values),
                kv(s.result?.lost),
                s.error ?? s.result?.note,
            ]),
        ),
        "",
    ].join("\n");
}
