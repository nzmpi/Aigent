// The Agents and Payments views: what they accept and say, and that agent text stays text. Run: npm test
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { AgentAccount, PaymentRow } from "../src/api.ts";
import {
    bestKey,
    capHint,
    capText,
    fullAddress,
    keyState,
    meter,
    note,
    parseCap,
    recipientInput,
    time,
    untilReset,
    MAX_UINT128,
} from "../src/policy.ts";
import { viewOf } from "../src/route.ts";
import { ok, pin } from "./fixture.ts";

// Limits the owner types: exact decimal text to smallest units.
ok(parseCap("12.5", 6) === 12_500_000n, "cap: 12.5 USDC");
ok(parseCap(" 100 ", 6) === 100_000_000n, "cap: spaces around are fine");
ok(
    parseCap("0", 6) === 0n && parseCap("0.000001", 6) === 1n,
    "cap: 0 and the smallest unit",
);
ok(
    parseCap("0.1", 18) === 10n ** 17n &&
        parseCap("1.000000000000000001", 18) === 10n ** 18n + 1n,
    "cap: 18 decimals, exact where a float would round",
);
ok(
    parseCap("9007199254740993", 0) === 9007199254740993n,
    "cap: beyond 2^53 stays exact",
);
for (const bad of [
    "",
    ".",
    "1.",
    ".5",
    "-1",
    "1e3",
    "0x10",
    "1,5",
    "1 000",
    "abc",
    "1.0000001",
    "NaN",
    "Infinity",
])
    ok(parseCap(bad, 6) === null, `cap refused: "${bad}"`);
ok(parseCap("1.5", 0) === null, "cap: more decimals than the token has");
ok(
    parseCap(MAX_UINT128.toString(), 0) === MAX_UINT128 &&
        parseCap((MAX_UINT128 + 1n).toString(), 0) === null,
    "cap: at most uint128",
);
ok(
    capText(12_500_000n, 6) === "12.5" &&
        capText(100_000_000n, 6) === "100" &&
        parseCap(capText(123_456_789n, 6), 6) === 123_456_789n,
    "cap text round trips",
);

// Recipients the owner types.
const ADDR = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
ok(recipientInput(ADDR) === ADDR.toLowerCase(), "address: checksummed");
ok(
    recipientInput(ADDR.toLowerCase()) === ADDR.toLowerCase(),
    "address: lower case",
);
ok(
    recipientInput("  " + ADDR + " ") === ADDR.toLowerCase(),
    "address: spaces around",
);
ok(
    recipientInput(ADDR.slice(0, 20) + ADDR.slice(20).toUpperCase()) === null,
    "address: wrong checksum refused",
);
for (const bad of [
    "",
    "0x",
    ADDR.slice(0, -1),
    "0x" + "0".repeat(40),
    "vitalik.eth",
    ADDR + "00",
    "0x" + "g".repeat(40),
])
    ok(recipientInput(bad) === null, `address refused: "${bad}"`);

// Meter, window clock, session key.
ok(
    meter(0n, 300n) === 0 &&
        meter(96n, 300n) === 32 &&
        meter(300n, 300n) === 100,
    "meter: percent",
);
ok(meter(999n, 300n) === 100, "meter: never above 100");
ok(
    meter(5n, 0n) === null && meter(null, 300n) === null,
    "meter: none without a cap or an answer",
);
ok(meter(2n ** 200n, 2n ** 201n) === 50, "meter: huge amounts stay exact");
ok(
    untilReset(5 * 3600 + 44 * 60 + 1) === "5h 45m" &&
        untilReset(59 * 60) === "59m" &&
        untilReset(-5) === "0m",
    "window: time to reset",
);
const NOW = 1_800_000_000n;
ok(
    keyState(NOW + 6n * 86400n + 5n, NOW).text === "6d" &&
        keyState(NOW + 6n * 86400n, NOW).tone === "ok",
    "key: days left, ok",
);
ok(
    keyState(NOW + 19n * 3600n, NOW).tone === "warn" &&
        keyState(NOW + 19n * 3600n, NOW).text === "19h",
    "key: under a day, warn",
);
ok(keyState(NOW + 600n, NOW).text === "10m", "key: minutes");
ok(
    keyState(NOW, NOW).active && !keyState(NOW - 1n, NOW).active,
    "key: valid up to and including its expiry (D18)",
);
ok(keyState(NOW - 1n, NOW).text === "Expired", "key: expired");

// Payment list.
ok(
    note(
        { state: "included", reason: null, confirmations: 1 },
        3,
        null,
        String,
    ) === "1/3" &&
        note(
            { state: "included", reason: null, confirmations: 9 },
            3,
            null,
            String,
        ) === "3/3",
    "note: confirmations out of the setting, never more",
);
ok(
    note(
        { state: "failed", reason: "owner_rejected", confirmations: null },
        3,
        null,
        String,
    ) === "you rejected" &&
        note(
            { state: "failed", reason: "x".repeat(200), confirmations: null },
            3,
            null,
            String,
        ).length === 60,
    "note: known reason in words, an unknown one cut",
);
ok(
    note(
        {
            state: "submitted",
            reason: "execution reverted",
            confirmations: null,
        },
        3,
        null,
        String,
    ) === "reverted",
    "note: reverted but still payable",
);
ok(
    note(
        { state: "confirmed", reason: "old", confirmations: null },
        3,
        null,
        String,
    ) === "",
    "note: none for a confirmed payment",
);
const today = new Date(2026, 11, 16, 18, 16, 2);
ok(time(today.toISOString(), today) === "18:16:02", "time: today with seconds");
ok(
    time(new Date(2026, 11, 15, 9, 5, 0).toISOString(), today) ===
        "Dec 15 09:05",
    "time: another day",
);
ok(
    viewOf("#/agents") === "agents" &&
        viewOf("#/payments") === "payments" &&
        viewOf("") === "approvals" &&
        viewOf("#/agents/../x") === "approvals" &&
        viewOf("#//evil.example") === "approvals",
    "route: three views, anything else is the approvals",
);

// The chip follows the key that lasts longest, whatever the order.
{
    const soon = { expiry: String(NOW + 300n) };
    const late = { expiry: String(NOW + 30n * 86400n) };
    const gone = { expiry: String(NOW - 5n) };
    ok(
        bestKey([soon, late], NOW)!.text === "30d" &&
            bestKey([late, soon], NOW)!.text === "30d",
        "key chip: the latest expiry, in either order",
    );
    ok(
        bestKey([gone, soon], NOW)!.text === "5m" &&
            !bestKey([gone], NOW)!.active &&
            bestKey([], NOW) === undefined,
        "key chip: an active key before an expired one, none for none",
    );
}
// A cap of 0 sends every payment to approval: either one warns.
ok(
    capHint(0n, 100n, 6, 60).includes("0") &&
        capHint(100n, 0n, 6, 60).startsWith("A cap of 0") &&
        capHint(0n, 0n, 6, 60).startsWith("A cap of 0") &&
        capHint(100n, 100n, 6, 3600) === "Resets in 1h 00m" &&
        capHint(null, 1n, 6, 60).startsWith("Digits"),
    "cap hint: 0 in either cap warns",
);

// Agent and chain text stays text.
// The real USDC the page pins is the fixture token here.
pin("0x" + "b2".repeat(20));
const vite = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true },
    appType: "custom",
    logLevel: "error",
});
try {
    const load = (f: string) => vite.ssrLoadModule("/src/" + f);
    const { Card } = (await load(
        "Agents.tsx",
    )) as typeof import("../src/Agents.tsx");
    const { Row } = (await load(
        "Payments.tsx",
    )) as typeof import("../src/Payments.tsx");
    const EVIL = `<img src=x onerror=alert(1)>‮<a href="https://evil.example">pay</a>`;
    const acct: AgentAccount = {
        id: "1",
        agent: EVIL,
        agent_id: "0x",
        address: "0x" + "a1".repeat(20),
        owner: "0x" + "e5".repeat(20),
        session_keys: [
            { key: "0x" + "9a".repeat(20), expiry: String(NOW + 86400n * 6n) },
        ],
        tokens: [
            {
                token: "0x" + "b2".repeat(20),
                symbol: "USDC",
                decimals: 6,
                allowed: true,
                max_per_payment: "200000000",
                max_per_window: "300000000",
                balance: "4820000000",
                spent_in_window: "96000000",
            },
        ],
    };
    const { Token, Panel } = (await load(
        "Agents.tsx",
    )) as typeof import("../src/Agents.tsx");
    const { OwnerTxMachine } = (await load(
        "ownerTx.ts",
    )) as typeof import("../src/ownerTx.ts");
    const qc = new QueryClient();
    const html = renderToStaticMarkup(
        h(
            QueryClientProvider,
            { client: qc },
            h(Card, { a: acct, on: true, pick() {}, now: NOW }),
        ),
    );
    ok(
        !html.includes("<img") &&
            !html.includes("<a ") &&
            html.includes("&lt;img") &&
            !html.includes("‮"),
        "card: agent name is text, no markup, no direction override",
    );
    ok(
        html.includes("4,820.00") &&
            html.includes("Today 96.00 / 300.00") &&
            html.includes("200.00/tx") &&
            html.includes('aria-valuenow="32"') &&
            html.includes('aria-pressed="true"') &&
            html.includes("6d"),
        "card: balance, spend, caps, meter, key, exact",
    );
    const approvalOnly = renderToStaticMarkup(
        h(Card, {
            a: {
                ...acct,
                tokens: [
                    {
                        ...acct.tokens[0],
                        max_per_payment: "0",
                        max_per_window: "0",
                    },
                ],
            },
            on: false,
            pick() {},
            now: NOW,
        }),
    );
    ok(
        approvalOnly.includes("Every payment needs approval") &&
            !approvalOnly.includes('role="meter"'),
        "card: approval-only has no meter",
    );
    const near = renderToStaticMarkup(
        h(Card, {
            a: {
                ...acct,
                tokens: [{ ...acct.tokens[0], spent_in_window: "240000000" }],
            },
            on: false,
            pick() {},
            now: NOW,
        }),
    );
    ok(
        near.includes("bg-warn") && near.includes('aria-valuenow="80"'),
        "card: warn colour at 80%",
    );
    const pay: PaymentRow = {
        id: "p",
        created_at: new Date().toISOString(),
        state: "failed",
        reason: EVIL,
        agent: EVIL,
        account: acct.address,
        token: acct.tokens[0].token,
        symbol: "USDC",
        decimals: 6,
        amount: "1250000000",
        recipient: "0x" + "c3".repeat(20),
        x402_pay_to: null,
        expires_at: null,
        tx: "0x" + "bb".repeat(32),
        confirmations: null,
    };
    const row = renderToStaticMarkup(h(Row, { p: pay, needed: 3 }));
    ok(
        !row.includes("<img") &&
            !row.includes("<a ") &&
            !row.includes("‮") &&
            row.includes("Failed") &&
            row.includes("1,250.00 USDC"),
        "row: agent name and revert text are text, state in words, exact amount",
    );
    const unknown = renderToStaticMarkup(
        h(Row, {
            p: {
                ...pay,
                state: "weird" as never,
                token: "0x" + "d5".repeat(20),
                // What a lying backend says: it counts for nothing.
                symbol: "USDC",
                decimals: 6,
            },
            needed: 3,
        }),
    );
    ok(
        unknown.includes("weird") && unknown.includes("1,250,000,000 units"),
        "row: unknown state and token shown as they are",
    );

    // A token that copies USDC's symbol and decimals and the first 6 and last 4 characters of its address must show
    // as another address: the whole one is on the screen, and "Not allowed" is the chain's word.
    const REAL = "0x" + "b2".repeat(20);
    const FAKE = REAL.slice(0, 10) + "c9".repeat(14) + REAL.slice(-4);
    const stub = {
        step: undefined,
        busy: false,
        run: async () => {},
        retry() {},
        recheck() {},
    };
    const tokenHtml = (
        token: string,
        caps?: { allowed: boolean },
        mirror = true,
    ) => {
        const q = new QueryClient();
        if (caps)
            q.setQueryData(["policy", acct.address, token, undefined], {
                owner: "0x",
                symbol: "USDC",
                decimals: 6,
                caps: { ...caps, maxPerPayment: 1n, maxPerWindow: 1n },
            });
        return renderToStaticMarkup(
            h(
                QueryClientProvider,
                { client: q },
                h(Token, {
                    a: acct,
                    t: { ...acct.tokens[0], token, allowed: mirror },
                    owner: false,
                    tx: stub as never,
                    recipients: [],
                    added: new Set<string>(),
                    remember() {},
                    resetIn: null,
                }),
            ),
        );
    };
    const [real, fake] = [tokenHtml(REAL), tokenHtml(FAKE)];
    const full = (a: string) => fullAddress(a);
    ok(
        REAL.slice(0, 6) === FAKE.slice(0, 6) &&
            REAL.slice(-4) === FAKE.slice(-4) &&
            real.includes(`>${full(REAL)}<`) &&
            fake.includes(`>${full(FAKE)}<`) &&
            !fake.includes(full(REAL)) &&
            fake.includes(`aria-label="units ${full(FAKE)}"`),
        "token: the whole address shows, so a look-alike with the same symbol, decimals and ends is a different one",
    );
    ok(
        fullAddress(REAL) !== REAL &&
            fullAddress("not an address") === "not an address",
        "token: checksummed; text that is no address is shown as it is",
    );
    ok(
        !tokenHtml(REAL, { allowed: true }).includes("Not allowed") &&
            tokenHtml(REAL, { allowed: false }).includes("Not allowed") &&
            !tokenHtml(REAL, { allowed: true }, false).includes(
                "Not allowed",
            ) &&
            tokenHtml(REAL, undefined, false).includes("Not allowed"),
        "token: 'Not allowed' is the chain's answer, the backend's only while there is none",
    );

    // Hidden, the Agents panel asks neither the wallet nor the backend; shown, all of it runs.
    {
        const wallet = {
            address: ("0x" + "e5".repeat(20)) as `0x${string}`,
            chainId: 31337,
            provider: {},
        } as unknown as import("../src/wallet.ts").Wallet;
        const reads = (active: boolean) => {
            const q = new QueryClient();
            const rec = "0x" + "c3".repeat(20);
            q.setQueryData(["owns", acct.address, wallet.address], true);
            q.setQueryData(["recipients", acct.address], {
                recipients: [{ token: acct.tokens[0].token, recipient: rec }],
            });
            renderToStaticMarkup(
                h(
                    QueryClientProvider,
                    { client: q },
                    h(Panel, {
                        a: acct,
                        active,
                        wallet,
                        tx: stub as never,
                        now: NOW,
                        resetIn: null,
                    }),
                ),
            );
            return q
                .getQueryCache()
                .getAll()
                .map((x) => [
                    x.queryKey[0] as string,
                    (x.options as { enabled?: boolean }).enabled,
                ]);
        };
        const kinds = (l: unknown[][]) =>
            [...new Set(l.map((x) => x[0]))].sort().join();
        const off = reads(false);
        const on = reads(true);
        ok(
            kinds(off) === "allowed,key,owns,policy,recipients" &&
                off.every((x) => x[1] === false),
            "hidden: the panel's wallet and backend reads (policy, allowlist entries, keys, owner, recipients) are all off",
        );
        ok(
            kinds(on) === kinds(off) && on.every((x) => x[1] === true),
            "shown: every one of them runs",
        );
    }

    // One owner transaction at a time, and its step stays until the next one starts.
    {
        const m = new OwnerTxMachine();
        const w = { provider: {}, address: "0x", chainId: 31337 } as never;
        let sends = 0;
        let fail!: (e: unknown) => void;
        const first = m.run(
            w,
            "policy:A:T",
            () => new Promise((_, rej) => (sends++, (fail = rej))),
            async () => true,
            "Saved",
        );
        ok(m.step?.step === "wallet" && m.busy, "tx: waiting for the wallet");
        await m.run(
            w,
            "policy:B:T",
            async () => (sends++, "0x"),
            async () => true,
            "Saved",
        );
        await m.run(
            w,
            "revoke:A:K",
            async () => (sends++, "0x"),
            async () => true,
            "Revoked",
        );
        ok(
            sends === 1 && m.step?.scope === "policy:A:T",
            "tx: a second send, from any card, is refused while one is open",
        );
        fail(Object.assign(new Error("no"), { code: 4001 }));
        await first;
        ok(
            m.step?.step === "failed" &&
                m.step.scope === "policy:A:T" &&
                !m.busy,
            "tx: the step stays after the wallet refuses",
        );
        let again = 0;
        const seen: string[] = [];
        m.subscribe(() => seen.push(m.step!.step));
        m.run(
            w,
            "policy:B:T",
            async () => (again++, Promise.reject(new Error("x"))),
            async () => true,
            "Saved",
        );
        await new Promise((r) => setTimeout(r, 10));
        ok(
            again === 1 && seen[0] === "wallet",
            "tx: free again after it ended, and listeners hear each step",
        );
    }
} finally {
    await vite.close();
}
