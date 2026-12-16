// One command per eval suite (M8): npm run eval:<suite> [-- --resume]
// Exit 0 = done, 3 = paused by a rate budget (run again with --resume later), 1 = failed or stopped.
import { runSuite, type Suite } from "./runner.js";

const SUITES: Record<
    string,
    (() => Promise<{ suite: Suite<any> }>) | undefined
> = {
    example: () => import("./example.js"),
    // Built in later M8 items.
    attack: undefined,
    load: undefined,
    chaos: undefined,
};

const [name, ...flags] = process.argv.slice(2);
if (!name || !(name in SUITES)) {
    console.error(
        `usage: tsx scripts/eval/main.ts <${Object.keys(SUITES).join("|")}> [--resume]`,
    );
    process.exit(1);
}
const load = SUITES[name];
if (!load) {
    console.error(`eval ${name}: not built yet (PLAN M8)`);
    process.exit(2);
}
const { suite } = await load();
const r = await runSuite(name, suite, { resume: flags.includes("--resume") });
console.log(
    `eval ${name}: ${r.status}${r.reason ? ` (${r.reason})` : ""}. Report: eval-out/${name}/${r.runId}/report.md`,
);
if (r.status === "paused") process.exit(3);
if (r.status !== "done") process.exit(1);
suite.check?.(r);
process.exit(0);
