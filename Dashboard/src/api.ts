import { keepPreviousData, useQuery } from "@tanstack/react-query";

export interface Row {
    id: string;
    state:
        | "awaiting_approval"
        | "queued"
        | "submitted"
        | "included"
        | "confirmed"
        | "rejected"
        | "expired"
        | "failed"
        | "received";
    reason: string | null;
    agent: string;
    account: string;
    owner: string;
    token: string;
    symbol?: string;
    decimals?: number;
    amount: string;
    recipient: string;
    new_recipient: boolean;
    max_per_payment: string | null;
    untrusted_purpose: string;
    // AI check (M6). Null = no check ran or it failed. Reason and summary are model output fed by the agent's text.
    ai_verdict: "consistent" | "suspicious" | null;
    untrusted_ai_reason: string | null;
    untrusted_ai_summary: string | null;
    // x402 (M7): set when the payment tops up the agent's payer wallet, which then pays this server.
    x402_pay_to?: string | null;
    x402_pay_to_allowlisted?: boolean | null;
    untrusted_x402_url?: string | null;
    request_id: string;
    created_at: string;
    expires_at: string;
}
export interface Detail extends Row {
    simulation: {
        ok: boolean;
        error: string | null;
        balance_before: string;
        balance_after: string | null;
    } | null;
    equal_payments: {
        state: Row["state"];
        updated_at: string;
        payable_until: string | null;
    }[];
    typed_data: unknown;
}

/** `code` is the API's error code, or "offline" when no backend answered (the proxy's own error has none). */
export class ApiError extends Error {
    constructor(
        public readonly code: string,
        message = code,
    ) {
        super(message);
    }
}

async function request<T>(url: string, body?: object): Promise<T> {
    let r: Response;
    let json: { error?: string; message?: string };
    try {
        r = await fetch(url, {
            method: body ? "POST" : "GET",
            headers: body && { "content-type": "application/json" },
            body: body && JSON.stringify(body),
            signal: AbortSignal.timeout(20_000),
        });
        json = await r.json();
    } catch {
        throw new ApiError("offline");
    }
    if (!r.ok) throw new ApiError(json.error ?? "internal", json.message);
    return json as T;
}
const call = <T>(path: string, body?: object) =>
    request<T>("/api/approvals" + path, body);

// The answer names the new state: the page shows that one, never its own guess.
export const approve = (id: string, signature: string) =>
    call<{ state: Row["state"] }>(`/${id}/approve`, { signature });
export const reject = (id: string) =>
    call<{ state: Row["state"] }>(`/${id}/reject`, {});

const POLL_MS = 2_000;
export const useApprovals = () =>
    useQuery({
        queryKey: ["approvals"],
        queryFn: () => call<{ approvals: Row[] }>(""),
        select: (r) => r.approvals,
        refetchInterval: POLL_MS,
    });
export const useApproval = (id?: string) =>
    useQuery({
        queryKey: ["approval", id],
        queryFn: () => call<Detail>("/" + id),
        enabled: !!id,
        refetchInterval: POLL_MS,
    });

/* Agents (accounts with their policies) and the payment list. Read-only: the owner's changes are wallet transactions. */

export interface AgentToken {
    token: string;
    // From the backend's own config, only for USDC and ETH.
    symbol?: string;
    decimals?: number;
    allowed: boolean;
    // The backend's mirror of the chain. The page reads the real policy through the wallet before it changes one.
    max_per_payment: string;
    max_per_window: string;
    balance: string | null;
    spent_in_window: string | null;
}
export interface AgentAccount {
    id: string;
    agent: string;
    agent_id: string;
    address: string;
    owner: string;
    session_keys: { key: string; expiry: string }[] | null;
    tokens: AgentToken[];
}
export interface Agents {
    total: number;
    chain_time: string | null;
    window_resets_at: string | null;
    accounts: AgentAccount[];
}
export interface PaymentRow {
    id: string;
    created_at: string;
    state: Row["state"];
    reason: string | null;
    agent: string;
    account: string;
    token: string;
    symbol?: string;
    decimals?: number;
    amount: string;
    recipient: string;
    x402_pay_to: string | null;
    expires_at: string | null;
    tx: string | null;
    confirmations: number | null;
}
export interface Payments {
    total: number;
    confirmations_needed: number | null;
    payments: PaymentRow[];
}

export const AGENTS_PAGE = 24;
export const PAYMENTS_PAGE = 25;
const query = (o: Record<string, string | number>) =>
    new URLSearchParams(
        Object.entries(o).map(([k, v]) => [k, String(v)]),
    ).toString();

export const useAgents = (page: number, active = true) =>
    useQuery({
        queryKey: ["agents", page],
        queryFn: () =>
            request<Agents>(
                "/api/agents?" +
                    query({ limit: AGENTS_PAGE, offset: page * AGENTS_PAGE }),
            ),
        enabled: active,
        refetchInterval: 5_000,
        placeholderData: keepPreviousData,
    });
export const useRecipients = (address?: string, active = true) =>
    useQuery({
        queryKey: ["recipients", address],
        queryFn: () =>
            request<{ recipients: { token: string; recipient: string }[] }>(
                `/api/agents/${address}/recipients`,
            ),
        enabled: !!address && active,
        refetchInterval: 5_000,
    });
export const usePayments = (filter: string, q: string, page: number) =>
    useQuery({
        queryKey: ["payments", filter, q, page],
        queryFn: () =>
            request<Payments>(
                "/api/payments?" +
                    query({
                        filter,
                        q,
                        limit: PAYMENTS_PAGE,
                        offset: page * PAYMENTS_PAGE,
                    }),
            ),
        refetchInterval: 3_000,
        placeholderData: keepPreviousData,
    });
