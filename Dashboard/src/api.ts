import { useQuery } from "@tanstack/react-query";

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

async function call<T>(path: string, body?: object): Promise<T> {
    let r: Response;
    let json: { error?: string; message?: string };
    try {
        r = await fetch("/api/approvals" + path, {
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
