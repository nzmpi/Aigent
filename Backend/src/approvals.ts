import type { FastifyInstance } from "fastify";
import {
    localhostHostValidation,
    localhostOriginValidation,
} from "@modelcontextprotocol/fastify";
import {
    erc20Abi,
    getTypesForEIP712Domain,
    serializeTypedData,
    type Hex,
    type PublicClient,
} from "viem";
import { z } from "zod/v4";
import { simulateApproval, typedIntent } from "./chain/account.js";
import { AppError, errLog } from "./errors.js";
import { ETH_ZERO, tokenInfo } from "./tokens.js";
import {
    approvalIntent,
    approve,
    equalPayments,
    getApproval,
    listApprovals,
    reject,
    type Approval,
} from "./services/approvals.js";
import type { Database } from "./services/intake.js";

export interface ApprovalDeps {
    db: Database;
    client: PublicClient;
    chainId: number;
    usdc?: string;
    // Confirmations a payment needs (D14), for the payment list.
    confirmations?: number;
}

const view = (deps: ApprovalDeps, a: Approval) => ({
    id: a.p.id,
    state: a.p.state,
    reason: a.p.reason,
    agent: a.agent,
    account: a.account,
    owner: a.owner,
    token: a.p.token,
    ...tokenInfo(deps, a.p.token),
    amount: a.p.amount,
    recipient: a.p.recipient,
    new_recipient: !a.allowlisted,
    max_per_payment: a.maxPerPayment,
    max_per_window: a.maxPerWindow,
    // The agent's own words: show as plain text only, never as markup, links or instructions.
    untrusted_purpose: a.p.purpose,
    // AI check (M6). No verdict = no check ran or it failed. Reason and summary are model output fed by the
    // agent's text: plain text only, like the purpose.
    ai_verdict: a.p.aiVerdict,
    untrusted_ai_reason: a.p.aiReason,
    untrusted_ai_summary: a.p.aiSummary,
    // x402 (M7): the payment tops up the agent's hot wallet (recipient), which then pays this server. The URL
    // is the agent's text: plain text only.
    x402_pay_to: a.p.x402PayTo,
    x402_pay_to_allowlisted: a.p.x402PayTo ? a.payToAllowlisted : null,
    untrusted_x402_url: a.p.x402Url,
    request_id: a.p.requestId,
    created_at: a.p.createdAt,
    expires_at: a.p.approvalExpiresAt,
});

// What approving would do now (D7): the transfer is the only balance change. Null when the node cannot answer.
async function simulation({ client }: ApprovalDeps, a: Approval) {
    const i = approvalIntent(a);
    try {
        const [error, before] = await Promise.all([
            simulateApproval(client, i),
            i.token === ETH_ZERO
                ? client.getBalance({ address: i.account })
                : client.readContract({
                      address: i.token,
                      abi: erc20Abi,
                      functionName: "balanceOf",
                      args: [i.account],
                  }),
        ]);
        const after = i.recipient === i.account ? before : before - i.amount;
        return {
            ok: error === null,
            error,
            balance_before: before.toString(),
            balance_after: error === null ? after.toString() : null,
        };
    } catch {
        return null;
    }
}

// Ready for eth_signTypedData_v4: JSON, uint256 as decimal strings, EIP712Domain listed.
function typedData(deps: ApprovalDeps, a: Approval) {
    const t = typedIntent(deps.chainId, approvalIntent(a));
    const types = {
        EIP712Domain: getTypesForEIP712Domain({ domain: t.domain }),
        ...t.types,
    };
    return JSON.parse(serializeTypedData({ ...t, types } as never));
}

const ID = z.object({ id: z.uuid() });
const APPROVE = z.strictObject({
    // ERC-1271 owners define their own format, so any bytes; the contract decides.
    signature: z.string().regex(/^0x([0-9a-fA-F]{2})*$/),
});
export function parse<T>(schema: z.ZodType<T>, v: unknown): T {
    const r = schema.safeParse(v);
    if (!r.success) throw new AppError(z.prettifyError(r.error));
    return r.data;
}

/**
 * Rules of every dashboard route: errors as JSON, and only the owner's own machine and page may call
 * (Host/Origin like /mcp, and Sec-Fetch-Site). No CORS headers on purpose.
 */
export function localOnly(app: FastifyInstance) {
    app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
        if (err instanceof AppError)
            return reply
                .code(err.status)
                .send({ error: err.code, message: err.message });
        const status = err.statusCode ?? 500;
        if (status >= 400 && status < 500)
            return reply
                .code(status)
                .send({ error: "bad_request", message: err.message });
        req.log.error(`approval request failed: ${errLog(err)}`);
        return reply
            .code(500)
            .send({ error: "internal", message: "Internal error" });
    });
    app.addHook("onRequest", localhostHostValidation());
    app.addHook("onRequest", localhostOriginValidation());
    // The Origin check allows every localhost port. Browsers also say where a call comes from: only the dashboard's
    // own origin (through its proxy) or a typed URL may call. No header = not a browser.
    app.addHook("onRequest", async (req) => {
        const site = req.headers["sec-fetch-site"];
        if (site !== undefined && site !== "same-origin" && site !== "none")
            throw new AppError("Cross-origin call refused", 403, "forbidden");
    });
}

/**
 * Dashboard API for pending approvals. No login (D11): approving needs the owner's signature, and the
 * Host/Origin checks keep other websites open in the browser from calling it (as for /mcp), and the
 * Sec-Fetch-Site check refuses pages on other localhost ports too.
 * No CORS headers on purpose: the dashboard reaches it through its own origin (dev-server proxy).
 */
export async function registerApprovals(
    app: FastifyInstance,
    deps: ApprovalDeps,
) {
    localOnly(app);

    app.get("/api/approvals", async () => ({
        approvals: (await listApprovals(deps.db)).map((a) => view(deps, a)),
    }));
    app.get("/api/approvals/:id", async (req) => {
        const a = await getApproval(deps.db, parse(ID, req.params).id);
        return {
            ...view(deps, a),
            simulation:
                a.p.state === "awaiting_approval"
                    ? await simulation(deps, a)
                    : null,
            equal_payments: await equalPayments(deps.db, a.p),
            typed_data: typedData(deps, a),
        };
    });
    app.post("/api/approvals/:id/approve", async (req) => {
        const { id } = parse(ID, req.params);
        const { signature } = parse(APPROVE, req.body);
        await approve(deps.db, deps.client, id, signature as Hex);
        return { id, state: "queued" };
    });
    app.post("/api/approvals/:id/reject", async (req) => {
        const { id } = parse(ID, req.params);
        await reject(deps.db, id);
        return { id, state: "rejected" };
    });
}
