// What the card says and allows, from checked values. No network and no React, so scripts/ can test it.
import type { Detail } from "./api.ts";
import type { Chain } from "./chain.ts";
import { at, deadlineOk, plain, uint, type Intent } from "./intent.ts";
import type { Tone } from "./ui.tsx";

/** `checked` is checkIntent's answer, `chain` what the wallet read (absent: no wallet, or the read failed). */
export function judge(
    d: Detail,
    checked: Intent | null,
    chain: Chain | undefined,
    chainFailed: boolean,
    address: string | undefined,
) {
    const mismatch =
        !checked ||
        (!!chain &&
            ((d.decimals !== undefined &&
                (d.decimals !== chain.decimals || d.symbol !== chain.symbol)) ||
                // Past deadlines are the simulation's to report.
                (checked.deadline > chain.time &&
                    !deadlineOk(checked, chain.time))));
    const problem = mismatch
        ? "Request doesn't match. Don't sign."
        : d.state !== "awaiting_approval"
          ? null
          : !d.simulation || chainFailed
            ? "Node offline. Can't check this payment."
            : !d.simulation.ok
              ? `Would fail onchain: ${plain(d.simulation.error ?? "reverted")}`
              : null;
    const isOwner = chain && chain.owner === address?.toLowerCase();
    return {
        // Never sign on a mismatch.
        intent: mismatch ? null : checked,
        problem,
        isOwner,
        canSign: !mismatch && !problem && !!isOwner,
    };
}

/** Why the owner is asked. A new recipient has its own chip next to the address. */
export function reasonChip(d: Detail, i: Intent | null) {
    if (d.reason === "recipient_not_allowlisted") return null;
    if (d.reason === "over_window_cap") return "Over daily limit";
    if (d.reason === "ai_flagged") return "AI flag";
    if (d.reason === "ai_unavailable") return "AI check failed";
    if (d.reason === "repeat_payment") return "Repeat payment";
    if (d.reason === "recent_owner_reject") return "After your reject";
    if (d.reason === "pending_approval") return "Another one pending";
    const cap = uint(d.max_per_payment);
    if (d.reason !== "over_payment_cap" || !cap || !i) return "Needs approval";
    const tenths = (i.amount * 10n) / cap;
    return tenths < 11n
        ? "Over per-tx cap"
        : `${tenths / 10n}${tenths % 10n && tenths < 100n ? "." + (tenths % 10n) : ""}× per-tx cap`;
}

/** The state after the decision, in words. Only what the backend reports. */
export function progress(
    d: Detail,
    mine: boolean | undefined,
): { tone: Tone; text: string } | null {
    const by = mine ? "Approved" : "Already approved";
    const until = (d.typed_data as { message?: { deadline?: string } } | null)
        ?.message?.deadline;
    switch (d.state) {
        case "queued":
            return { tone: "ok", text: `${by} · queued` };
        case "submitted":
            return d.reason
                ? {
                      tone: "warn",
                      text: `Reverted, but can still be paid until ${at(Number(until) * 1000)}`,
                  }
                : { tone: "info", text: `${by} · submitted` };
        case "included":
            return { tone: "info", text: `${by} · in a block` };
        case "confirmed":
            return { tone: "ok", text: "Confirmed" };
        case "failed":
            return {
                tone: "danger",
                text: `Failed: ${plain(d.reason ?? "").slice(0, 200)}`,
            };
        case "rejected":
            return {
                tone: "neutral",
                text: mine ? "Rejected" : "Already rejected",
            };
        default:
            return null;
    }
}
