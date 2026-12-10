import { decide, hardRule, type Policy } from "../src/services/rules.js";
import { ok } from "./lib/harness.js";

const p: Policy = {
    allowed: true,
    maxPerPayment: 100n,
    maxPerWindow: 250n,
    hardCeiling: 1000n,
};
const r = (...a: Parameters<typeof decide>) => {
    const d = decide(...a);
    return `${d.state}:${d.reason}`;
};

ok(
    hardRule(undefined, 1n) === "token_not_allowed",
    "no policy row: not allowed",
);
ok(
    hardRule({ ...p, allowed: false }, 1n) === "token_not_allowed",
    "allowed=false: not allowed",
);
ok(hardRule(p, 1000n) === null, "ceiling is inclusive");
ok(hardRule(p, 1001n) === "over_hard_ceiling", "over ceiling");
ok(hardRule({ ...p, hardCeiling: null }, 10n ** 30n) === null, "no ceiling");

ok(r(p, true, 0n, 100n) === "queued:null", "within caps: queued");
ok(
    r(undefined, false, 0n, 1n) === "rejected:token_not_allowed",
    "hard rule before allowlist",
);
ok(
    r(p, false, 0n, 2000n) === "rejected:over_hard_ceiling",
    "hard ceiling before allowlist",
);
ok(
    r(p, false, 0n, 1n) === "awaiting_approval:recipient_not_allowlisted",
    "not allowlisted: approval, not rejected (D1)",
);
ok(
    r(p, true, 0n, 101n) === "awaiting_approval:over_payment_cap",
    "over per-payment cap",
);
ok(r(p, true, 150n, 100n) === "queued:null", "window cap is inclusive");
ok(
    r(p, true, 151n, 100n) === "awaiting_approval:over_window_cap",
    "over window cap",
);
ok(
    r({ ...p, maxPerPayment: 0n, maxPerWindow: 0n }, true, 0n, 1n) ===
        "awaiting_approval:over_payment_cap",
    "approval-only token (caps 0)",
);
