// One command per eval suite (M8): npm run eval:<suite> [-- --resume]
// Exit 0 = done, 3 = paused by a rate budget (run again with --resume later), 1 = failed, stopped or
// incomplete (a scenario failed; --resume reruns it).
import { runSuite, type Suite } from "./runner.js";

const SUITES: Record<string, () => Promise<{ suite: Suite<any> }>> = {
    example: () => import("./example.js"),
    attack: () => import("./attack.js"),
    "attack-fake": () =>
        import("./attack.js").then((m) => ({ suite: m.fakeSuite })),
    load: () => import("./load.js"),
    "load-small": () =>
        import("./load.js").then((m) => ({ suite: m.smallSuite })),
    chaos: () => import("./chaos.js"),
    "chaos-small": () =>
        import("./chaos.js").then((m) => ({ suite: m.smallSuite })),
};

const [name, ...flags] = process.argv.slice(2);
if (!name || !(name in SUITES)) {
    console.error(
        `usage: tsx scripts/eval/main.ts <${Object.keys(SUITES).join("|")}> [--resume]`,
    );
    process.exit(1);
}
const { suite } = await SUITES[name]();
const r = await runSuite(name, suite, { resume: flags.includes("--resume") });
console.log(
    `eval ${name}: ${r.status}${r.reason ? ` (${r.reason})` : ""}. Report: eval-out/${name}/${r.runId}/report.md`,
);
if (r.status === "paused") process.exit(3);
if (r.status !== "done") process.exit(1);
suite.check?.(r);
process.exit(0);
