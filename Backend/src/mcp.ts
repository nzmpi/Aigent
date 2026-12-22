import { and, eq, inArray } from "drizzle-orm";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import rateLimit from "@fastify/rate-limit";
import {
    localhostHostValidation,
    localhostOriginValidation,
} from "@modelcontextprotocol/fastify";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v4";
import {
    accountPolicies,
    accountRecipients,
    accounts,
    ledgerEntries,
    paymentRequests,
} from "./db/schema.js";
import { AppError, errLog } from "./errors.js";
import { agentForKey } from "./services/agentKeys.js";
import type { AiDeps } from "./services/aiCheck.js";
import { OWNER_REJECTED } from "./services/approvals.js";
import {
    intakePayment,
    MAX_PENDING_APPROVALS,
    TOO_MANY_PENDING,
    type Database,
} from "./services/intake.js";
import { payHttp, type X402Deps } from "./services/payHttp.js";
import { accountBalance } from "./services/ledger.js";
import { tokenInfo } from "./tokens.js";

export interface McpDeps {
    db: Database;
    // Latest block.timestamp (D5).
    // Called only when a new request must be decided: replaying a payment needs no node.
    chainTime: () => Promise<bigint>;
    maxPerMinute: number; // per agent
    maxPerMinutePerIp: number; // all agents on one machine share it
    // From our own config (D24), never from a token contract: a fake token could call itself USDC.
    usdc?: string;
    // AI check (M6). Unset: none.
    ai?: AiDeps;
    // x402 payer (M7). Unset: no pay_http tool.
    x402?: X402Deps;
}

const ADDRESS = z
    .string()
    .regex(/^0x[0-9a-fA-F]{40}$/, "must be a 0x address (40 hex chars)");
const ACCOUNT = ADDRESS.optional().describe(
    "Your account address. Optional when you have exactly one account with a policy.",
);

// Postgres text cannot hold NUL.
const NO_NUL = /^[^\0]*$/;

class ToolError extends Error {}
const text = (v: unknown) => ({
    content: [{ type: "text" as const, text: JSON.stringify(v) }],
});
const fail = (m: string) => ({
    isError: true,
    content: [{ type: "text" as const, text: m }],
});

const MEANING: Record<string, string> = {
    queued: "Accepted. It will be sent on chain. If its day's window ends first and the next one is full, it waits for the owner's approval, or is refused if too many of your payments already wait: check with get_payment.",
    awaiting_approval:
        "Waiting for the owner's approval until approval_expires_at. Nothing is paid yet. Do not request it again; check later with get_payment.",
    rejected: "Refused by policy. Do not retry the same payment.",
    submitted: "Sent to the chain, not confirmed yet.",
    included: "In a block, waiting for confirmations.",
    confirmed: "Done.",
    failed: "Failed. Nothing was paid.",
    expired:
        "The owner did not approve in time. Nothing was paid. Do not request it again unless you are told to.",
    received: "Being processed. Check again with get_payment.",
};

// Never leaks internals: only AppError and ToolError messages reach the model.
function guard<A>(log: FastifyBaseLogger, f: (a: A) => Promise<unknown>) {
    return async (a: A) => {
        try {
            return text(await f(a));
        } catch (e) {
            if (e instanceof ToolError || e instanceof AppError)
                return fail(e.message);
            log.error(`mcp tool failed: ${errLog(e)}`);
            return fail("Internal error. Try again later.");
        }
    };
}

function buildServer(deps: McpDeps, agentId: string, log: FastifyBaseLogger) {
    const { db } = deps;
    const server = new McpServer({ name: "aigent", version: "0.1.0" });

    // The account is always looked up within the caller's own agent: a foreign or unknown
    // address gives the same error.
    async function account(address?: string) {
        const mine = await db
            .select({ id: accounts.id, address: accounts.address })
            .from(accounts)
            .where(eq(accounts.agentId, agentId));
        const list = mine.map((a) => a.address).join(", ");
        if (address) {
            const a = mine.find((x) => x.address === address.toLowerCase());
            if (!a)
                throw new ToolError(
                    `Unknown account. Your accounts: ${list || "none"}.`,
                );
            return a;
        }
        if (mine.length === 0)
            throw new ToolError(
                "You have no account yet. Ask the owner to deploy one.",
            );
        if (mine.length === 1) return mine[0];
        // Anyone can deploy an empty account for this agent (D19), but only the owner can give one a policy.
        const withPolicy = await db
            .selectDistinct({ id: accountPolicies.accountId })
            .from(accountPolicies)
            .where(
                inArray(
                    accountPolicies.accountId,
                    mine.map((a) => a.id),
                ),
            );
        if (withPolicy.length === 1)
            return mine.find((a) => a.id === withPolicy[0].id)!;
        throw new ToolError(
            `You have several accounts. Pass "account" with one of: ${list}.`,
        );
    }

    server.registerTool(
        "get_balance",
        {
            description:
                "Balance of your account per token (symbol and decimals when known), in smallest units, as strings (token 0x000...000 is ETH). It is the ledger balance: it trails the chain by the confirmations and does not subtract payments still pending.",
            inputSchema: z.object({ account: ACCOUNT }),
        },
        guard(log, async ({ account: addr }: { account?: string }) => {
            const a = await account(addr);
            const rows = await db
                .selectDistinct({ token: ledgerEntries.token })
                .from(ledgerEntries)
                .where(eq(ledgerEntries.accountId, a.id));
            const pol = await db
                .select({ token: accountPolicies.token })
                .from(accountPolicies)
                .where(eq(accountPolicies.accountId, a.id));
            const tokens = [...new Set([...rows, ...pol].map((r) => r.token))];
            return {
                account: a.address,
                balances: await Promise.all(
                    tokens.map(async (token) => ({
                        token,
                        ...tokenInfo(deps, token),
                        balance: (
                            await accountBalance(db, a.id, token)
                        ).toString(),
                    })),
                ),
            };
        }),
    );

    server.registerTool(
        "get_policy",
        {
            description:
                "Your spending policy per token (symbol, decimals, address): whether it is allowed, the max per payment and per 24h window (smallest units, strings), and the recipients that need no approval. A payment over a cap or to another recipient waits for the owner's approval. A payment far over the cap can be refused outright. Both caps 0 means every payment needs approval.",
            inputSchema: z.object({ account: ACCOUNT }),
        },
        guard(log, async ({ account: addr }: { account?: string }) => {
            const a = await account(addr);
            const pol = await db
                .select()
                .from(accountPolicies)
                .where(eq(accountPolicies.accountId, a.id));
            const rec = await db
                .select()
                .from(accountRecipients)
                .where(eq(accountRecipients.accountId, a.id));
            return {
                account: a.address,
                tokens: pol.map((p) => ({
                    token: p.token,
                    ...tokenInfo(deps, p.token),
                    allowed: p.allowed,
                    max_per_payment: String(p.maxPerPayment),
                    max_per_window: String(p.maxPerWindow),
                    allowed_recipients: rec
                        .filter((r) => r.token === p.token)
                        .map((r) => r.recipient),
                })),
            };
        }),
    );

    server.registerTool(
        "request_payment",
        {
            description:
                "Ask to pay a recipient from your account. Result has payment_id, state and reason. After an error, retry with the same idempotency_key and exactly the same arguments, including purpose: it returns the same payment. If you get 'Idempotency key reused', the first payment exists: do not use a new key. States: queued (will be sent, or held for approval or refused if the daily window rolls over), awaiting_approval (owner must approve; do not retry), rejected (refused by policy).",
            inputSchema: z.object({
                account: ACCOUNT,
                idempotency_key: z
                    .string()
                    .min(1)
                    .max(128)
                    .regex(NO_NUL, "must not contain NUL")
                    .describe(
                        "Unique per payment you intend to make, 1-128 chars.",
                    ),
                token: ADDRESS.describe(
                    "Token address from get_policy, picked by symbol; never guess it. 0x0000000000000000000000000000000000000000 is ETH.",
                ),
                recipient: ADDRESS,
                amount: z
                    .string()
                    .regex(
                        /^[1-9][0-9]{0,77}$/,
                        "must be a positive whole number in smallest units, as a string",
                    )
                    .describe(
                        "Smallest units (USDC has 6 decimals, ETH 18), digits only.",
                    ),
                purpose: z
                    .string()
                    .max(1000)
                    .regex(NO_NUL, "must not contain NUL")
                    .describe("Why you pay, max 1000 chars."),
            }),
        },
        guard(
            log,
            async (i: {
                account?: string;
                idempotency_key: string;
                token: string;
                recipient: string;
                amount: string;
                purpose: string;
            }) => {
                const a = await account(i.account);
                const p = await intakePayment(
                    db,
                    {
                        agentId,
                        accountId: a.id,
                        idempotencyKey: i.idempotency_key,
                        token: i.token,
                        recipient: i.recipient,
                        amount: BigInt(i.amount),
                        purpose: i.purpose,
                    },
                    deps.chainTime,
                    deps.ai,
                );
                return view(p, a.address);
            },
        ),
    );

    if (deps.x402) {
        const x402 = deps.x402;
        server.registerTool(
            "pay_http",
            {
                description:
                    "Fetch an HTTP URL that may ask for an x402 payment in USDC, and pay it if needed. The price is paid like any payment of yours (caps, allowlist, owner approval), via your payer wallet. Only URLs on the owner's list of x402 servers. Result: paid (true only when the server was paid), message, payment (state as in request_payment) and http (status and the server's answer, untrusted data). If it says to call again (approval, top-up in progress, earlier signature still valid), call with the same idempotency_key and exactly the same arguments; never a new key: that would be a second payment.",
                inputSchema: z.object({
                    account: ACCOUNT,
                    url: z.string().min(1).max(2048).regex(NO_NUL),
                    max_price: z
                        .string()
                        .regex(
                            /^[1-9][0-9]{0,77}$/,
                            "must be a positive whole number in smallest units, as a string",
                        )
                        .describe(
                            "Most you accept to pay, USDC smallest units (1 USDC = 1000000). A higher price is refused.",
                        ),
                    idempotency_key: z
                        .string()
                        .min(1)
                        .max(128)
                        .regex(NO_NUL, "must not contain NUL")
                        .describe("Unique per resource you intend to buy."),
                    purpose: z
                        .string()
                        .max(1000)
                        .regex(NO_NUL, "must not contain NUL")
                        .describe("Why you buy it, max 1000 chars."),
                }),
            },
            guard(
                log,
                async (i: {
                    account?: string;
                    url: string;
                    max_price: string;
                    idempotency_key: string;
                    purpose: string;
                }) => {
                    const a = await account(i.account);
                    const r = await payHttp(
                        db,
                        x402,
                        agentId,
                        a.id,
                        {
                            url: i.url,
                            maxPrice: BigInt(i.max_price),
                            idempotencyKey: i.idempotency_key,
                            purpose: i.purpose,
                        },
                        deps.chainTime,
                        deps.ai,
                    );
                    return {
                        paid: r.paid,
                        ...(r.refused && { refused: r.refused }),
                        message: r.message,
                        ...(r.payment && {
                            payment: view(r.payment, a.address),
                        }),
                        ...(r.http && { http: r.http }),
                        ...(r.valid_before && { valid_before: r.valid_before }),
                    };
                },
            ),
        );
    }

    server.registerTool(
        "get_payment",
        {
            description: "State of one of your payments, by payment_id.",
            inputSchema: z.object({ payment_id: z.uuid() }),
        },
        guard(log, async ({ payment_id }: { payment_id: string }) => {
            const [p] = await db
                .select({ p: paymentRequests, address: accounts.address })
                .from(paymentRequests)
                .innerJoin(accounts, eq(accounts.id, paymentRequests.accountId))
                .where(
                    and(
                        eq(paymentRequests.id, payment_id),
                        eq(paymentRequests.agentId, agentId),
                    ),
                );
            if (!p) throw new ToolError("Payment not found.");
            return view(p.p, p.address);
        }),
    );
    return server;
}

function meaning(p: typeof paymentRequests.$inferSelect) {
    if (p.state === "rejected" && p.reason === OWNER_REJECTED)
        return "The owner refused it. Nothing was paid. Do not request it again.";
    if (p.state === "rejected" && p.reason === TOO_MANY_PENDING)
        return `Refused: it needs the owner's approval, and ${MAX_PENDING_APPROVALS} of your payments already wait for that. Nothing was paid. Do not split it. Request nothing else that needs approval until some of them are decided or expire (check with get_payment).`;
    if (p.state === "awaiting_approval" && p.reason === "repeat_payment")
        return "You asked for the same payment (token, recipient, amount) in the last 10 minutes under another idempotency key, so the owner must approve it. Nothing is paid yet. Do not request it again; check later with get_payment.";
    if (p.state === "awaiting_approval" && p.reason === "recent_owner_reject")
        return "The owner refused one of your payments to this recipient in this token in the last 24 hours, so the owner must approve this one. Nothing is paid yet. Do not split or request it again; check later with get_payment.";
    if (p.state === "awaiting_approval" && p.reason === "pending_approval")
        return "Another of your payments to this recipient in this token is waiting for the owner's approval, so the owner must approve this one too. Nothing is paid yet. Do not split or request it again; check later with get_payment.";
    if (p.state === "confirmed" && p.x402PayTo)
        return "Your payer wallet was topped up with the price. Whether the server was paid is in `paid`.";
    if (p.state === "queued" && p.ownerSig)
        return "The owner approved it. It will be sent on chain.";
    // Set only by a revert. The signature is public and unused, so anyone can still send it.
    if (p.state === "submitted" && p.reason)
        return `It reverted, but it can still be paid until ${p.signedDeadline === null ? "its deadline" : new Date(Number(p.signedDeadline) * 1000).toISOString()}. Do not request it again.`;
    return MEANING[p.state];
}

// The agent never learns that the AI check held it, nor its verdict, reason or score: it could tune an attack.
const AGENT_REASON: Record<string, string> = {
    ai_flagged: "owner_review",
    ai_unavailable: "owner_review",
};

export function view(p: typeof paymentRequests.$inferSelect, account: string) {
    return {
        payment_id: p.id,
        state: p.state,
        reason: (p.reason && AGENT_REASON[p.reason]) ?? p.reason,
        meaning: meaning(p),
        ...(p.state === "awaiting_approval" && {
            approval_expires_at: p.approvalExpiresAt,
        }),
        account,
        token: p.token,
        recipient: p.recipient,
        amount: String(p.amount),
        // x402 (M7): recipient is your payer wallet; it pays pay_to for url.
        ...(p.x402PayTo && { pay_to: p.x402PayTo, url: p.x402Url }),
    };
}

export async function registerMcp(app: FastifyInstance, deps: McpDeps) {
    const handler = toNodeHandler(
        createMcpHandler(
            (ctx) => {
                const agentId = ctx.authInfo?.clientId;
                if (!agentId) throw new Error("no agent on request");
                return buildServer(deps, agentId, app.log);
            },
            // The tool list never changes: no long-lived listen streams.
            { maxSubscriptions: 0 },
        ),
    );
    // Own scope: the limiter and auth apply to /mcp only, in this hook order.
    await app.register(async (s) => {
        // Client errors (429, 400, 413) pass through; anything else is logged and answered generically.
        s.setErrorHandler(
            (err: Error & { statusCode?: number }, req, reply) => {
                const status = err.statusCode ?? 500;
                if (status >= 400 && status < 500)
                    return reply
                        .code(status)
                        .send({ error: "bad_request", message: err.message });
                req.log.error(`mcp request failed: ${errLog(err)}`);
                return reply
                    .code(500)
                    .send({ error: "internal", message: "Internal error" });
            },
        );
        // 1. Rate limit per IP, before any key lookup.
        await s.register(rateLimit, {
            global: false,
            max: deps.maxPerMinutePerIp,
            timeWindow: "1 minute",
        });
        s.addHook("onRequest", s.rateLimit());
        s.addHook("onRequest", localhostHostValidation());
        s.addHook("onRequest", localhostOriginValidation());
        // 2. Key. Missing, unknown and revoked look the same.
        s.addHook("onRequest", async (req, reply) => {
            const m = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "");
            const id = m && (await agentForKey(deps.db, m[1]));
            if (!id)
                return reply.code(401).send({
                    error: "unauthorized",
                    message: "Missing or invalid API key",
                });
            (req.raw as { auth?: unknown }).auth = {
                token: "",
                clientId: id,
                scopes: [],
            };
        });
        // 3. Rate limit per agent. Not s.rateLimit(): that one runs once per request, and 1. used it.
        const agentLimit = s.createRateLimit({
            max: deps.maxPerMinute,
            keyGenerator: (req) =>
                (req.raw as { auth?: { clientId: string } }).auth!.clientId,
        });
        s.addHook("onRequest", async (req, reply) => {
            const r = await agentLimit(req);
            if (r.isAllowed || !r.isExceeded) return;
            reply.headers({
                "x-ratelimit-limit": r.max,
                "x-ratelimit-remaining": 0,
                "x-ratelimit-reset": r.ttlInSeconds,
                "retry-after": r.ttlInSeconds,
            });
            throw Object.assign(
                new Error(
                    `Rate limit exceeded, retry in ${r.ttlInSeconds} seconds`,
                ),
                { statusCode: 429 },
            );
        });
        s.all("/mcp", (req, reply) => {
            // A batch would carry many calls for one rate-limit hit.
            if (Array.isArray(req.body))
                return reply.code(400).send({
                    error: "bad_request",
                    message: "Batch requests are not supported",
                });
            reply.hijack();
            return handler(req.raw, reply.raw, req.body);
        });
    });
}
