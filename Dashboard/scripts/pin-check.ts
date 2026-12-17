// The pinned USDC address (VITE_USDC_ADDRESS): only that address, and ETH, have a name and a scale on screen. Never
// the backend's say, never the token's own. Run: npm test
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getAddress } from "viem";
import { createServer } from "vite";
import type { AgentAccount, Detail, PaymentRow } from "../src/api.ts";
import { infoOf, pinUsdc } from "../src/policy.ts";
import { A, api, ok, pin, R, T } from "./fixture.ts";

// The setting itself.
const REAL = T; // 0xb2..b2 stands for the real USDC
const FAKE = "0x" + "b2".repeat(9) + "cc".repeat(2) + "b2".repeat(9); // same symbol and decimals, another address
ok(
    pinUsdc(undefined).problem === "missing" &&
        pinUsdc("").problem === "missing" &&
        pinUsdc("  ").problem === "missing",
    "pin: unset is missing",
);
ok(
    pinUsdc(REAL).address === REAL &&
        pinUsdc(" " + getAddress(REAL) + " ").address === REAL,
    "pin: a valid address (checksummed or lower case), lower-cased",
);
for (const bad of [
    "abc",
    "0x123",
    REAL.slice(0, -1),
    REAL + "00",
    "0x" + "0".repeat(40),
    "0x" + "g".repeat(40),
    "0xB2b2b2b2b2b2b2b2b2b2B2B2b2b2b2b2B2b2B2b2",
])
    ok(
        pinUsdc(bad).problem === "invalid",
        `pin: invalid "${bad.slice(0, 14)}"`,
    );
ok(
    infoOf(REAL, REAL)?.symbol === "USDC" &&
        infoOf(getAddress(REAL), REAL)?.decimals === 6,
    "info: the pinned address is USDC, 6 decimals",
);
ok(
    infoOf(FAKE, REAL) === undefined && infoOf(REAL, undefined) === undefined,
    "info: another address, or no pin, is unknown",
);
ok(
    infoOf("0x" + "0".repeat(40), undefined)?.symbol === "ETH",
    "info: the zero address is ETH",
);

const NOW = Math.floor(Date.now() / 1000);
const OWNER = ("0x" + "e5".repeat(20)) as `0x${string}`;
const acct = (token: string): AgentAccount => ({
    id: "1",
    agent: "alpha",
    agent_id: "0x",
    address: A,
    owner: OWNER,
    session_keys: [],
    tokens: [
        {
            token,
            // What a lying backend says.
            symbol: "USDC",
            decimals: 6,
            allowed: true,
            max_per_payment: "100000000",
            max_per_window: "500000000",
            balance: "1250000000",
            spent_in_window: "0",
        },
    ],
});
const row = (token: string): PaymentRow => ({
    id: "p",
    created_at: new Date().toISOString(),
    state: "confirmed",
    reason: null,
    agent: "alpha",
    account: A,
    token,
    symbol: "USDC",
    decimals: 6,
    amount: "1250000000",
    recipient: R,
    x402_pay_to: null,
    expires_at: null,
    tx: null,
    confirmations: null,
});
const detail = (token: string): Detail => {
    const typed = api();
    typed.message.token = token;
    typed.message.deadline = String(NOW + 1500);
    return {
        id: "1",
        state: "awaiting_approval",
        reason: "over_payment_cap",
        agent: "alpha",
        account: A,
        owner: OWNER,
        token,
        symbol: "USDC",
        decimals: 6,
        amount: typed.message.amount,
        recipient: R,
        new_recipient: true,
        max_per_payment: "100000000",
        untrusted_purpose: "x",
        ai_verdict: null,
        untrusted_ai_reason: null,
        untrusted_ai_summary: null,
        request_id: typed.message.requestId,
        created_at: new Date().toISOString(),
        expires_at: new Date((NOW + 900) * 1000).toISOString(),
        simulation: {
            ok: true,
            error: null,
            balance_before: "5000000000",
            balance_after: "3750000000",
        },
        equal_payments: [],
        typed_data: typed,
    };
};

async function scenario(
    value: string | undefined,
    f: (r: {
        token: (t: string) => string;
        row: (t: string) => string;
        card: (t: string) => string;
        banner: () => string;
    }) => void,
) {
    pin(value);
    const vite = await createServer({
        server: { middlewareMode: true, hmr: false, ws: false },
        optimizeDeps: { noDiscovery: true },
        appType: "custom",
        logLevel: "error",
    });
    try {
        const load = (x: string) => vite.ssrLoadModule("/src/" + x);
        const { Token } = (await load(
            "Agents.tsx",
        )) as typeof import("../src/Agents.tsx");
        const { Row } = (await load(
            "Payments.tsx",
        )) as typeof import("../src/Payments.tsx");
        const { usePayment } = (await load(
            "usePayment.ts",
        )) as typeof import("../src/usePayment.ts");
        const { PaymentCard } = (await load(
            "PaymentCard.tsx",
        )) as typeof import("../src/PaymentCard.tsx");
        const { UsdcBanner } = (await load(
            "ui.tsx",
        )) as typeof import("../src/ui.tsx");
        const { USDC } = (await load(
            "chain.ts",
        )) as typeof import("../src/chain.ts");
        const wrap = (qc: QueryClient, el: unknown) =>
            renderToStaticMarkup(
                h(QueryClientProvider, { client: qc }, el as never),
            );
        f({
            token: (t) =>
                wrap(
                    new QueryClient(),
                    h(Token, {
                        a: acct(t),
                        t: acct(t).tokens[0],
                        owner: false,
                        tx: {
                            step: undefined,
                            busy: false,
                            run: async () => {},
                            retry() {},
                            recheck() {},
                        } as never,
                        recipients: [],
                        added: new Set<string>(),
                        remember() {},
                        resetIn: null,
                    }),
                ),
            row: (t) => renderToStaticMarkup(h(Row, { p: row(t), needed: 3 })),
            card: (t) => {
                const d = detail(t);
                const qc = new QueryClient();
                qc.setQueryData(["approval", "1"], d);
                const Probe = () => {
                    const p = usePayment(undefined, "1", undefined);
                    return h(PaymentCard, {
                        d,
                        p,
                        wallet: undefined,
                        action: {},
                        setAction() {},
                        busy: false,
                        once() {},
                        setTx() {},
                    });
                };
                return wrap(qc, h(Probe));
            },
            banner: () =>
                renderToStaticMarkup(h(UsdcBanner, { problem: USDC.problem })),
        });
    } finally {
        await vite.close();
    }
}

await scenario(REAL, (r) => {
    ok(
        r.token(REAL).includes("Per tx") &&
            r.token(REAL).includes("Save in wallet") &&
            !r.token(REAL).includes("Unknown token"),
        "pinned: the pinned address is USDC and its limits can be edited",
    );
    const fake = r.token(FAKE);
    ok(
        fake.includes("Unknown token") &&
            !fake.includes("Save in wallet") &&
            !fake.includes("Per tx") &&
            !fake.includes("USDC"),
        "pinned: a look-alike (same symbol, decimals, ends) is unknown, with no Save",
    );
    ok(
        r.row(REAL).includes("1,250.00") && r.row(REAL).includes("USDC"),
        "pinned: the payment list names USDC",
    );
    ok(
        r.row(FAKE).includes("1,250,000,000") &&
            r.row(FAKE).includes("units") &&
            !r.row(FAKE).includes("USDC"),
        "pinned: a look-alike payment shows units",
    );
    const good = r.card(REAL);
    ok(
        good.includes("1,250.00") && good.includes(">USDC<"),
        "pinned: the approval card names USDC",
    );
    const bad = r.card(FAKE);
    ok(
        bad.includes("1,250,000,000") &&
            bad.includes("units") &&
            !bad.includes(">USDC<") &&
            !bad.includes("1,250.00"),
        "pinned: the approval card shows units for a look-alike",
    );
    ok(r.banner() === "", "pinned: no banner");
});
for (const [name, value] of [
    ["unset", undefined],
    ["empty", ""],
    ["invalid", "0x1234"],
] as const)
    await scenario(value, (r) => {
        ok(
            r.token(REAL).includes("Unknown token") &&
                !r.token(REAL).includes("Save in wallet"),
            `${name}: nothing is USDC, not even what the backend calls USDC (token)`,
        );
        ok(
            r.row(REAL).includes("units") && !r.row(REAL).includes("USDC"),
            `${name}: the payment list shows units`,
        );
        const c = r.card(REAL);
        ok(
            c.includes("units") &&
                !c.includes(">USDC<") &&
                !c.includes("1,250.00"),
            `${name}: the approval card shows units`,
        );
        ok(
            r.banner().includes("VITE_USDC_ADDRESS") &&
                r
                    .banner()
                    .includes(
                        value === undefined || value === ""
                            ? "is not set"
                            : "not a valid address",
                    ) &&
                r.banner().includes("README"),
            `${name}: the banner says so`,
        );
    });
pin(undefined);
