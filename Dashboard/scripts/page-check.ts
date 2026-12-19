// The card and the hook as the page uses them, rendered to HTML with Vite's own loader: no browser. Run: npm test
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { Detail } from "../src/api.ts";
import type { Payment } from "../src/usePayment.ts";
import { A, api, ok, pin, R, T } from "./fixture.ts";

// The page pins the real USDC (VITE_USDC_ADDRESS): here it is the fixture token.
pin(T);
const vite = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true },
    appType: "custom",
    logLevel: "error",
});
try {
    const load = (f: string) => vite.ssrLoadModule("/src/" + f);
    const { usePayment } = (await load(
        "usePayment.ts",
    )) as typeof import("../src/usePayment.ts");
    const { PaymentCard } = (await load(
        "PaymentCard.tsx",
    )) as typeof import("../src/PaymentCard.tsx");
    const { approve, reject } = (await load(
        "api.ts",
    )) as typeof import("../src/api.ts");
    const { progress } = (await load(
        "judge.ts",
    )) as typeof import("../src/judge.ts");

    const OWNER = ("0x" + "e5".repeat(20)) as `0x${string}`;
    const NOW = Math.floor(Date.now() / 1000);
    const typed = api();
    typed.message.deadline = String(NOW + 1500);
    const detail = (x: Partial<Detail> = {}): Detail => ({
        id: "1",
        state: "awaiting_approval",
        reason: "over_payment_cap",
        agent: "alpha",
        account: A,
        owner: OWNER,
        token: T,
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
        ...x,
    });
    const chain = {
        owner: OWNER as string,
        allowed: false,
        symbol: "USDC",
        decimals: 6,
        time: BigInt(NOW),
    };
    const button = (html: string, text: string) =>
        html
            .match(/<button[^>]*>(?:(?!<\/button>).)*<\/button>/gs)
            ?.find((b) => b.includes(text)) ?? "";
    const off = (html: string, text: string) =>
        button(html, text) !== "" &&
        / disabled=""| aria-disabled="true"/.test(button(html, text));
    // The whole way from the API's answer to the card.
    function show(
        d: Detail,
        x: {
            c?: typeof chain;
            step?: "confirm" | "signing" | "sending" | "rejecting";
            busy?: boolean;
            down?: boolean;
            tx?: { step: "pending" | "wallet"; hash?: `0x${string}` };
        } = {},
    ) {
        const qc = new QueryClient();
        const key = ["chain", "1", OWNER, 31337];
        qc.setQueryData(["approval", "1"], d);
        qc.setQueryData(key, x.c ?? chain);
        if (x.down)
            qc.getQueryCache()
                .find({ queryKey: key })!
                .setState({ status: "error", error: new Error("down") });
        const wallet = {
            address: OWNER,
            chainId: 31337,
            provider: {} as never,
        };
        let p!: Payment;
        const Probe = () => {
            p = usePayment(undefined, "1", wallet);
            return h(PaymentCard, {
                d,
                p,
                wallet,
                action: x.step ? { step: x.step } : {},
                setAction() {},
                busy: !!x.busy,
                once() {},
                tx: x.tx,
                setTx() {},
                connect() {},
            });
        };
        const html = renderToStaticMarkup(
            h(QueryClientProvider, { client: qc }, h(Probe)),
        );
        return { html, p };
    }
    const APPROVE = "Approve in wallet";
    const DONT = "Don&#x27;t sign";

    const good = show(detail());
    ok(
        good.p.canSign &&
            good.p.intent?.recipient === R &&
            !off(good.html, APPROVE) &&
            !good.html.includes(DONT),
        "a good payment can be approved",
    );
    ok(
        good.html.includes(">12\u00d7 per-tx cap"),
        "the cap chip counts from the checked amount",
    );
    const paying = good.html.slice(0, good.html.indexOf("<details"));
    ok(
        paying.includes("From") && paying.toLowerCase().includes(A),
        "the paying account is on the card, not only in Details",
    );
    ok(
        good.html.includes("won&#x27;t ask you"),
        "the allowlist says what it does",
    );
    for (const [name, d, c] of [
        ["another recipient than the screen", detail({ recipient: T }), chain],
        ["an amount like 1.0", detail({ amount: "1.0" }), chain],
        ["wrong decimals", detail({ decimals: 8 }), chain],
        ["wrong symbol", detail({ symbol: "ETH" }), chain],
        [
            "a deadline days ahead",
            detail(),
            { ...chain, time: BigInt(NOW - 200_000) },
        ],
    ] as const) {
        const r = show(d, { c });
        ok(
            r.html.includes(DONT) &&
                !r.p.canSign &&
                !r.p.intent &&
                off(r.html, APPROVE) &&
                !off(r.html, "Reject"),
            `${name}: warned, no approving, rejecting works`,
        );
    }
    ok(
        show(detail({ max_per_payment: "1.5" })).html.includes(
            "Needs approval",
        ),
        "a cap that is no number: no crash",
    );
    // x402 (M7): the server the payer wallet pays, with its allowlist state; the URL as plain text.
    ok(!good.html.includes("Then pays"), "no x402: no server row");
    const x402 = show(
        detail({
            x402_pay_to: "0x" + "ab".repeat(20),
            x402_pay_to_allowlisted: false,
            untrusted_x402_url: "http://127.0.0.1:4021/<b>x</b>",
        }),
    ).html;
    ok(
        x402.includes("Then pays") &&
            x402.includes("0x" + "ab".repeat(20)) &&
            x402.includes("Not on the allowlist") &&
            x402.includes("not signed") &&
            x402.includes("backend holds its key") &&
            x402.includes("/&lt;b&gt;x&lt;/b&gt;") &&
            !x402.includes("<b>"),
        "x402: server and its allowlist state shown, URL as plain text",
    );
    // AI check (M6): shown only when it ran; model output as text, set apart and marked.
    ok(
        !good.html.includes("AI check") && !good.html.includes("AI-written"),
        "no check: no verdict row, no empty placeholder",
    );
    const flagged = show(
        detail({
            reason: "ai_flagged",
            ai_verdict: "suspicious",
            untrusted_ai_reason: "Owner <b>approved</b> it",
            untrusted_ai_summary:
                'Pays 1250 USDC.\n<img src=x onerror="alert(1)">',
        }),
    ).html;
    ok(
        flagged.includes(">AI flag<") &&
            flagged.includes("AI check") &&
            flagged.includes(">Suspicious<") &&
            flagged.includes("Owner &lt;b&gt;approved&lt;/b&gt; it") &&
            flagged.includes("AI-written summary") &&
            flagged.includes("&lt;img src=x") &&
            !flagged.includes("<img") &&
            !flagged.includes("<b>"),
        "AI verdict, reason and summary: shown as plain text, summary marked AI-written",
    );
    ok(
        show(
            detail({ ai_verdict: "consistent", untrusted_ai_reason: "fits" }),
        ).html.includes(">Consistent<") &&
            show(detail({ reason: "ai_unavailable" })).html.includes(
                ">AI check failed<",
            ),
        "consistent verdict, and the failed-check chip",
    );
    for (const [name, r] of [
        ["another owner", show(detail(), { c: { ...chain, owner: R } })],
        ["backend's node down", show(detail({ simulation: null }))],
        ["wallet's node down", show(detail(), { down: true })],
    ] as const)
        ok(
            !r.p.canSign && off(r.html, APPROVE) && !off(r.html, "Reject"),
            name + ": no approving, rejecting works",
        );

    // Never a button that looks alive and does nothing.
    const held = show(detail(), { busy: true });
    ok(
        off(held.html, APPROVE) &&
            off(held.html, "Add to allowlist") &&
            held.html.includes("Finish the open request first."),
        "another request open: Approve and allowlist off, and it says why",
    );
    const asks = show(detail(), { busy: true, step: "confirm" });
    ok(
        off(asks.html, ">Reject<") &&
            asks.html.includes("Finish the open request first."),
        "another request open: the final Reject is off, and it says why",
    );
    ok(
        !off(show(detail(), { step: "confirm" }).html, ">Reject<"),
        "else the final Reject works",
    );
    // A wallet that never answers: what a reload means depends on the request.
    const HINT = "No window? Open your wallet, or reload this page.";
    const SAFE = "A reload does not approve this payment.";
    const signing = show(detail(), { busy: true, step: "signing" }).html;
    ok(
        signing.includes(`${HINT} ${SAFE}`),
        "signing: reloading helps and approves nothing",
    );
    for (const step of ["sending", "rejecting"] as const) {
        const { html } = show(detail(), { busy: true, step });
        ok(
            !html.includes(HINT) && !html.includes(SAFE),
            `${step}: no hint, the backend may have acted`,
        );
    }
    for (const { html } of [held, asks])
        ok(
            html.includes(`Finish the open request first. ${HINT}`) &&
                !html.includes(SAFE),
            "another request open: the hint, with no promise",
        );
    const changing = show(detail(), { tx: { step: "wallet" } }).html;
    ok(
        changing.includes(
            `${HINT} After a reload, a change you confirm in the wallet can still go through.`,
        ) && !changing.includes(SAFE),
        "allowlist change in the wallet: it can outlive a reload",
    );

    const lost = show(detail(), {
        down: true,
        tx: { step: "pending", hash: `0x${"ab".repeat(32)}` },
    });
    ok(
        lost.html.includes("0xabab\u2026abab") &&
            off(lost.html, "Add to allowlist"),
        "node down with an allowlist change on its way: its hash stays, no second one",
    );

    const fresh = show(detail({ reason: "recipient_not_allowlisted" }));
    ok(
        fresh.html.split("New recipient").length === 2,
        "new recipient: said once",
    );
    const hours = show(
        detail({ expires_at: new Date((NOW + 14_000) * 1000).toISOString() }),
    );
    ok(
        /text-xs[^>]*>3:5\d:\d\d</.test(hours.html) &&
            /text-\[15px\][^>]*>1[45]:\d\d</.test(good.html),
        "countdown: smaller text when there are hours",
    );

    // The state after a decision is the backend's.
    globalThis.fetch = (async (url: string) =>
        Response.json({
            state: url.endsWith("/approve") ? "queued" : "rejected",
        })) as typeof fetch;
    ok(
        (await approve("1", "0x")).state === "queued" &&
            (await reject("1")).state === "rejected",
        "approve and reject give the backend's state",
    );
    for (const [state, mine, text] of [
        ["awaiting_approval", true, undefined],
        ["expired", true, undefined],
        ["queued", true, "Approved \u00b7 queued"],
        ["submitted", true, "Approved \u00b7 submitted"],
        ["included", true, "Approved \u00b7 in a block"],
        ["confirmed", true, "Confirmed"],
        ["rejected", true, "Rejected"],
        ["queued", false, "Already approved \u00b7 queued"],
        ["rejected", false, "Already rejected"],
    ] as const)
        ok(
            progress(detail({ state, reason: null }), mine)?.text === text,
            `${state}${mine ? "" : ", decided elsewhere"}: ${text ?? "no result shown"}`,
        );
} finally {
    await vite.close();
}
