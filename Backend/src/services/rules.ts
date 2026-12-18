// Off-chain mirror of AgentAccount.pay checks (D1, D16, D17), to fail fast. The contract enforces.

export interface Policy {
    allowed: boolean;
    maxPerPayment: bigint;
    maxPerWindow: bigint;
    hardCeiling: bigint | null;
}

export type Decision =
    | { state: "rejected"; reason: "token_not_allowed" | "over_hard_ceiling" }
    | {
          state: "awaiting_approval";
          reason:
              | "recipient_not_allowlisted"
              | "over_payment_cap"
              | "over_window_cap"
              // Set by intake, never by decide(): D29 repeat rule, D31 holds, the AI check (M6).
              | Hold;
      }
    | { state: "queued"; reason: null };

export type Hold =
    | "repeat_payment"
    | "recent_owner_reject"
    | "pending_approval"
    | "ai_flagged"
    | "ai_unavailable";

// Hard rules: breaking one rejects straight from `received` (D9). No policy row = token not allowed.
export function hardRule(
    p: Policy | undefined,
    amount: bigint,
): "token_not_allowed" | "over_hard_ceiling" | null {
    if (!p?.allowed) return "token_not_allowed";
    if (p.hardCeiling !== null && amount > p.hardCeiling)
        return "over_hard_ceiling";
    return null;
}

// `reserved` = amount already reserved for this (account, token, window).
// Approval-only tokens (both caps 0) fall into over_payment_cap.
export function decide(
    p: Policy | undefined,
    allowlisted: boolean,
    reserved: bigint,
    amount: bigint,
): Decision {
    const hard = hardRule(p, amount);
    if (hard) return { state: "rejected", reason: hard };
    if (!allowlisted)
        return {
            state: "awaiting_approval",
            reason: "recipient_not_allowlisted",
        };
    if (amount > p!.maxPerPayment)
        return { state: "awaiting_approval", reason: "over_payment_cap" };
    if (reserved + amount > p!.maxPerWindow)
        return { state: "awaiting_approval", reason: "over_window_cap" };
    return { state: "queued", reason: null };
}
