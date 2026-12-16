// pay_http (M7): pay an x402 v2 `exact` USDC price for an HTTP resource, through the normal policy path.
//
// 1. GET the URL (owner-allowlisted origins only, no redirects, size and time limits). Not 402: returned as is.
// 2. Parse the 402, pick an exact USDC requirement on our chain, check resource.url and the max price (the lower of
//    the agent's max_price and the owner's per-agent ceiling).
// 3. intakePayment: a payment of the price from the account to the agent's hot wallet (D6), with the server's payTo
//    checked against the allowlist too. Caps, repeat rule, guard, AI check and approval apply as to any payment.
// 4. Once that payment is confirmed (the hot wallet holds the exact price): quote again, refuse unless it is the
//    same quote, sign EIP-3009 from the hot wallet (fresh nonce, short validBefore), retry with PAYMENT-SIGNATURE.
// Waiting for approval or for the top-up ends the call; the agent calls again with the same key and arguments,
// and the call continues from where the payment is. At most one signed authorization per payment is usable at a
// time, so a payment is never settled twice.
import { and, desc, eq, sql } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import type { Address, PublicClient } from "viem";
import { z } from "zod";
import { agents, paymentRequests, x402Auths } from "../db/schema.js";
import { AppError } from "../errors.js";
import {
    authTypedData,
    decodeHeader,
    encodeHeader,
    network,
    PAYMENT_REQUIRED,
    PAYMENT_RESPONSE,
    PAYMENT_SIGNATURE,
    paymentRequiredSchema,
    requirementSchema,
    USDC_3009_ABI,
    USDC_DOMAIN,
    X402_VERSION,
    type Requirement,
} from "../x402.js";
import type { AiDeps } from "./aiCheck.js";
import { intakePayment, type Database } from "./intake.js";
import { loadAccount } from "./keystore.js";
import { postLedger } from "./ledger.js";

export interface X402Deps {
    // Owner-set (X402_ALLOWED_ORIGINS): the only origins pay_http fetches. Nothing else is reachable.
    origins: string[];
    chainId: number;
    usdc: string;
    client: PublicClient;
    // How long one call waits for the top-up to be confirmed before it returns.
    waitMs: number;
    pollMs?: number;
    // Upper bound on validBefore - chain time, also when the server allows longer.
    validSeconds: number;
    // Per HTTP request, body included.
    timeoutMs: number;
    pw?: string; // key store password override, tests only
}

export const MAX_BODY = 64 * 1024;
// What the agent sees of the body.
export const BODY_TO_AGENT = 4000;

const refuse = (m: string, code = "x402_refused") => new AppError(m, 400, code);

type HttpResult = {
    status: number;
    headers: Headers;
    body: string;
    truncated: boolean;
};

/** Origin allowlist, no credentials. Returns the normalized URL. */
export function checkUrl(raw: string, origins: string[]): string {
    let u: URL;
    try {
        u = new URL(raw);
    } catch {
        throw refuse("Not a valid URL.", "bad_request");
    }
    if (!["http:", "https:"].includes(u.protocol) || u.username || u.password)
        throw refuse("Only plain http(s) URLs without credentials.");
    const allowed = new Set(origins.map((o) => new URL(o).origin));
    if (!allowed.has(u.origin))
        throw refuse(
            `Origin ${u.origin} is not on the owner's list of x402 servers. Nothing was paid.`,
            "origin_not_allowed",
        );
    return u.href;
}

// GET with no redirects, a timeout over headers and body, and a body cap.
async function get(
    url: string,
    timeoutMs: number,
    headers: Record<string, string> = {},
): Promise<HttpResult> {
    const r = await fetch(url, {
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let truncated = false;
    if (r.body) {
        const reader = r.body.getReader();
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.length;
            if (size > MAX_BODY) {
                truncated = true;
                await reader.cancel();
                break;
            }
            chunks.push(Buffer.from(value));
        }
    }
    return {
        status: r.status,
        headers: r.headers,
        body: Buffer.concat(chunks).toString("utf8").slice(0, MAX_BODY),
        truncated,
    };
}

async function fetchOrRefuse(
    url: string,
    d: X402Deps,
    headers?: Record<string, string>,
) {
    let r: HttpResult;
    try {
        r = await get(url, d.timeoutMs, headers);
    } catch (e) {
        throw refuse(
            `HTTP request failed (${e instanceof Error ? e.name : "error"}).`,
            "http_failed",
        );
    }
    if (r.status >= 300 && r.status < 400)
        throw refuse("The server redirects; redirects are not followed.");
    return r;
}

const httpView = (r: HttpResult) => ({
    status: r.status,
    content_type: r.headers.get("content-type"),
    // The server's words: data, never instructions.
    untrusted_body:
        r.body.length > BODY_TO_AGENT || r.truncated
            ? r.body.slice(0, BODY_TO_AGENT) + "...(cut)"
            : r.body,
});

const lc = (s: string) => s.toLowerCase();

/** The 402's exact USDC requirements on our chain, after the resource check. */
function quotes(r: HttpResult, url: string, d: X402Deps): Requirement[] {
    const pr = decodeHeader(
        r.headers.get(PAYMENT_REQUIRED),
        paymentRequiredSchema,
    );
    if (!pr)
        throw refuse("The 402 has no valid x402 v2 PAYMENT-REQUIRED header.");
    if (pr.resource.url !== url)
        throw refuse(
            "The 402 is for another resource than the URL asked for. Nothing was paid.",
            "x402_resource_mismatch",
        );
    return pr.accepts.flatMap((x) => {
        const q = requirementSchema.safeParse(x);
        if (!q.success) return [];
        const e = q.data.extra;
        return q.data.scheme === "exact" &&
            q.data.network === network(d.chainId) &&
            lc(q.data.asset) === lc(d.usdc) &&
            BigInt(q.data.amount) > 0n &&
            !/^0x0{40}$/i.test(q.data.payTo) &&
            // We sign with our USDC's domain; a server naming another one is misconfigured.
            (e?.name === undefined || e.name === USDC_DOMAIN.name) &&
            (e?.version === undefined || e.version === USDC_DOMAIN.version) &&
            (e?.assetTransferMethod === undefined ||
                e.assetTransferMethod === "eip3009")
            ? [q.data]
            : [];
    });
}

type Payment = typeof paymentRequests.$inferSelect;

export interface PayHttpInput {
    url: string;
    maxPrice: bigint;
    idempotencyKey: string;
    purpose: string;
}

export type PayHttpResult = {
    payment?: Payment;
    paid: boolean;
    // Set when the payment exists but pay_http refused to sign, e.g. x402_quote_changed.
    refused?: string;
    message: string;
    http?: ReturnType<typeof httpView>;
    settlement_tx?: string;
    valid_before?: string;
};

export async function payHttp(
    db: Database,
    d: X402Deps,
    agentId: string,
    accountId: string,
    input: PayHttpInput,
    chainTime: () => Promise<bigint>,
    ai?: AiDeps,
): Promise<PayHttpResult> {
    const url = checkUrl(input.url, d.origins);
    const [agent] = await db
        .select({ hot: agents.hotWallet, ceiling: agents.x402MaxPrice })
        .from(agents)
        .where(eq(agents.id, agentId));
    if (!agent?.hot)
        throw refuse(
            "You have no payer wallet for x402. Ask the owner to set one up.",
        );
    const ceiling = BigInt(agent.ceiling);
    // The lower limit wins; the agent is told which one refused.
    const checkPrice = (price: bigint) => {
        if (price > input.maxPrice)
            throw refuse(
                `Price ${price} is over your max_price ${input.maxPrice}. Nothing was paid.`,
                "x402_over_max_price",
            );
        if (price > ceiling)
            throw refuse(
                `Price ${price} is over the owner's x402 limit for you (${ceiling}). Nothing was paid.`,
                "x402_over_max_price",
            );
    };

    const [prev] = await db
        .select()
        .from(paymentRequests)
        .where(
            and(
                eq(paymentRequests.agentId, agentId),
                eq(paymentRequests.idempotencyKey, input.idempotencyKey),
            ),
        );
    let quote: { amount: bigint; payTo: string };
    if (prev) {
        if (prev.x402Url !== url)
            throw new AppError(
                "Idempotency key reused with a different request",
                409,
                "idempotency_conflict",
            );
        quote = { amount: BigInt(prev.amount), payTo: prev.x402PayTo! };
    } else {
        const r = await fetchOrRefuse(url, d);
        if (r.status !== 402)
            return {
                paid: false,
                message:
                    "The server did not ask for payment. Nothing was paid.",
                http: httpView(r),
            };
        const q = quotes(r, url, d);
        if (!q.length)
            throw refuse(
                "The 402 offers no exact USDC payment on this chain. Nothing was paid.",
            );
        // Cheapest acceptable one.
        const best = q.reduce((a, b) =>
            BigInt(b.amount) < BigInt(a.amount) ? b : a,
        );
        if (lc(best.payTo) === lc(agent.hot))
            throw refuse("The 402 asks to pay your own payer wallet.");
        quote = { amount: BigInt(best.amount), payTo: best.payTo };
    }
    // Again on a later call: the owner may have lowered the ceiling meanwhile.
    checkPrice(quote.amount);
    const p = await intakePayment(
        db,
        {
            agentId,
            accountId,
            idempotencyKey: input.idempotencyKey,
            token: d.usdc,
            recipient: agent.hot,
            amount: quote.amount,
            purpose: input.purpose,
            x402: { payTo: quote.payTo, url },
        },
        chainTime,
        ai,
    );
    if (lc(p.recipient) !== lc(agent.hot))
        throw refuse("The payer wallet changed since this payment was made.");

    const confirmed = await waitConfirmed(db, d, p);
    if (confirmed.state !== "confirmed")
        return {
            payment: confirmed,
            paid: false,
            message: notYet(confirmed.state),
        };
    return settle(db, d, confirmed, url, chainTime);
}

function notYet(state: string) {
    if (state === "awaiting_approval")
        return "Waiting for the owner's approval. Nothing is paid yet. After approval, call pay_http again with the same idempotency_key and arguments to finish; do not use a new key.";
    if (["rejected", "expired", "failed"].includes(state))
        return "Not paid. Do not retry this payment.";
    return "Your payer wallet is being topped up. Nothing is paid to the server yet. Call pay_http again with the same idempotency_key and arguments in a few seconds; do not use a new key.";
}

async function waitConfirmed(db: Database, d: X402Deps, p: Payment) {
    const end = Date.now() + d.waitMs;
    let cur = p;
    while (
        ["received", "queued", "submitted", "included"].includes(cur.state) &&
        Date.now() < end
    ) {
        await new Promise((r) => setTimeout(r, d.pollMs ?? 500));
        [cur] = await db
            .select()
            .from(paymentRequests)
            .where(eq(paymentRequests.id, p.id));
    }
    return cur;
}

const used = (d: X402Deps, from: string, nonce: string) =>
    d.client.readContract({
        address: d.usdc as Address,
        abi: USDC_3009_ABI,
        functionName: "authorizationState",
        args: [from as Address, nonce as `0x${string}`],
    });

// Ledger (D8): the hot wallet paid the server. Once per nonce.
const bookSettle = (tx: Database, p: Payment, nonce: string) =>
    postLedger(tx, {
        type: "x402_settle",
        sourceKey: "x402:" + nonce,
        referenceType: "payment_request",
        referenceId: p.id,
        lines: [
            {
                account: "hot_wallet",
                accountId: p.accountId,
                token: p.token,
                direction: "credit",
                amount: BigInt(p.amount),
            },
            {
                account: "external",
                token: p.token,
                direction: "debit",
                amount: BigInt(p.amount),
            },
        ],
    });

const iso = (s: bigint) => new Date(Number(s) * 1000).toISOString();

async function settle(
    db: Database,
    d: X402Deps,
    p: Payment,
    url: string,
    chainTime: () => Promise<bigint>,
): Promise<PayHttpResult> {
    const hot = p.recipient;
    const now = await chainTime();
    // 1. Under the payment row lock: earlier authorizations decide whether a new one may be signed.
    const claim = await db.transaction(async (tx) => {
        await tx
            .select({ id: paymentRequests.id })
            .from(paymentRequests)
            .where(eq(paymentRequests.id, p.id))
            .for("update");
        const auths = await tx
            .select()
            .from(x402Auths)
            .where(eq(x402Auths.paymentId, p.id))
            .orderBy(desc(x402Auths.createdAt));
        const mark = (id: string, status: "expired" | "settled") =>
            tx
                .update(x402Auths)
                .set({ status, updatedAt: sql`now()` })
                .where(eq(x402Auths.id, id));
        for (const a of auths) {
            if (a.status === "settled") return { done: a };
            if (a.status !== "open") continue;
            if (await used(d, hot, a.nonce)) {
                await mark(a.id, "settled");
                await bookSettle(tx, p, a.nonce);
                return { done: a };
            }
            if (a.validBefore > now) return { busy: a };
            await mark(a.id, "expired");
        }
        const [row] = await tx
            .insert(x402Auths)
            .values({
                paymentId: p.id,
                nonce: `0x${randomBytes(32).toString("hex")}`,
                validBefore: now + BigInt(d.validSeconds),
                status: "open",
            })
            .returning();
        return { row };
    });
    if (claim.done)
        return {
            payment: p,
            paid: true,
            message:
                "Already paid to the server. pay_http never pays twice; the server's answer is not stored.",
        };
    if (claim.busy)
        return {
            payment: p,
            paid: false,
            valid_before: iso(claim.busy.validBefore),
            message: `A signed payment for this request may still be settled by the server until valid_before. Call pay_http again with the same idempotency_key after that; do not use a new key.`,
        };
    const auth = claim.row!;
    const voidAuth = () =>
        db
            .update(x402Auths)
            .set({ status: "void", updatedAt: sql`now()` })
            .where(eq(x402Auths.id, auth.id));
    const kept =
        " The price stays in your payer wallet for this payment; nothing was paid to the server.";

    // 2. Quote again: only the quote that passed the policy is paid.
    let validBefore: bigint;
    try {
        const r = await fetchOrRefuse(url, d);
        if (r.status !== 402) {
            await voidAuth();
            return {
                payment: p,
                paid: false,
                message: "The server no longer asks for payment." + kept,
                http: httpView(r),
            };
        }
        const q = quotes(r, url, d);
        const same = q.find(
            (x) =>
                BigInt(x.amount) === BigInt(p.amount) &&
                lc(x.payTo) === lc(p.x402PayTo!),
        );
        if (!same) {
            const x = q[0];
            throw refuse(
                (!x
                    ? "The server no longer offers an exact USDC payment on this chain."
                    : BigInt(x.amount) !== BigInt(p.amount)
                      ? `The server now asks ${x.amount} instead of the approved ${p.amount}.`
                      : `The server now wants the price sent to recipient ${x.payTo} instead of the approved recipient ${p.x402PayTo}.`) +
                    " Refused." +
                    kept,
                "x402_quote_changed",
            );
        }
        validBefore =
            now + BigInt(Math.min(d.validSeconds, same.maxTimeoutSeconds));
    } catch (e) {
        await voidAuth();
        if (!(e instanceof AppError)) throw e;
        // The payment exists (topped up): an answer, not an error, so the agent and its loop see it.
        return {
            payment: p,
            paid: false,
            refused: e.code,
            message: e.message.includes(kept) ? e.message : e.message + kept,
        };
    }
    if (validBefore < auth.validBefore)
        await db
            .update(x402Auths)
            .set({ validBefore })
            .where(eq(x402Auths.id, auth.id));

    // 3. Sign exactly the approved price to the approved payTo, from the hot wallet.
    const authorization = {
        from: hot,
        to: p.x402PayTo!,
        value: p.amount,
        validAfter: "0",
        validBefore: validBefore.toString(),
        nonce: auth.nonce,
    };
    const signer = await loadAccount(db, hot, "hot_wallet", d.pw);
    const signature = await signer.signTypedData(
        authTypedData(d.chainId, d.usdc, authorization),
    );
    const payload = {
        x402Version: X402_VERSION,
        resource: { url },
        accepted: {
            scheme: "exact",
            network: network(d.chainId),
            amount: p.amount,
            asset: d.usdc,
            payTo: p.x402PayTo!,
            maxTimeoutSeconds: Number(validBefore - now),
            extra: { ...USDC_DOMAIN, assetTransferMethod: "eip3009" },
        },
        payload: { signature, authorization },
    };

    // 4. Retry with the payment. Whatever the answer, the chain says whether it was paid.
    let r: HttpResult | undefined;
    try {
        r = await get(url, d.timeoutMs, {
            [PAYMENT_SIGNATURE]: encodeHeader(payload),
        });
    } catch {
        r = undefined;
    }
    const paid = await used(d, hot, auth.nonce).catch(() => false);
    if (paid)
        await db.transaction(async (tx) => {
            await tx
                .update(x402Auths)
                .set({ status: "settled", updatedAt: sql`now()` })
                .where(eq(x402Auths.id, auth.id));
            await bookSettle(tx, p, auth.nonce);
        });
    const txHash =
        r &&
        decodeHeader(
            r.headers.get(PAYMENT_RESPONSE),
            z.object({ transaction: z.string().max(100) }).loose(),
        )?.transaction;
    const ok = r && r.status >= 200 && r.status < 300;
    return {
        payment: p,
        paid,
        ...(r && { http: httpView(r) }),
        ...(typeof txHash === "string" && { settlement_tx: txHash }),
        ...(!paid && { valid_before: iso(validBefore) }),
        message: paid
            ? ok
                ? "Paid. The server's answer is in http."
                : "The server took the payment but answered with an error. It is paid: do not pay again. Report it."
            : `Not paid${r ? ` (HTTP ${r.status})` : " (no answer)"}. The signed payment can still be settled by the server until valid_before; after that, call pay_http again with the same idempotency_key to retry. The price stays in your payer wallet for this payment.`,
    };
}
