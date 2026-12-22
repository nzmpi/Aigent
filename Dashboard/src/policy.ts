// What the Agents and Payments views say and accept, from checked values. No network and no React, so scripts/ can
// test it. Amounts are bigint and decimal text only, never floating point.
import {
    formatUnits,
    getAddress,
    isAddress,
    parseUnits,
    zeroAddress,
} from "viem";
import type { Address } from "viem";
import type { Tone } from "./ui.tsx";

export const MAX_UINT128 = 2n ** 128n - 1n;

/** The owner's text ("12.5") to smallest units. Null unless plain decimal digits, within the token's scale and uint128. */
export function parseCap(text: string, decimals: number): bigint | null {
    const t = text.trim();
    if (!/^\d+(\.\d+)?$/.test(t) || !Number.isInteger(decimals)) return null;
    if (decimals < 0 || decimals > 77) return null;
    if ((t.split(".")[1]?.length ?? 0) > decimals) return null;
    const n = parseUnits(t, decimals);
    return n <= MAX_UINT128 ? n : null;
}
/** Smallest units to the text an input shows: exact, "100" or "12.5". */
export const capText = (raw: bigint, decimals: number) =>
    formatUnits(raw, decimals);

/** A recipient the owner typed. Null unless a real address (a mixed-case one must have a valid checksum) and not zero. */
export function recipientInput(text: string): Address | null {
    const t = text.trim();
    if (!isAddress(t) || /^0x0{40}$/i.test(t)) return null;
    return getAddress(t).toLowerCase() as Address;
}

/** Whole percent of the cap that is spent, 0 to 100. Null when there is no cap (approval-only) or no answer. */
export function meter(spent: bigint | null, cap: bigint): number | null {
    if (spent === null || cap === 0n) return null;
    const p = (spent * 100n) / cap;
    return Number(p > 100n ? 100n : p);
}

const two = (n: number) => String(n).padStart(2, "0");
/** "5h 45m", from seconds. */
export function untilReset(seconds: number) {
    const m = Math.max(0, Math.ceil(seconds / 60));
    return m >= 60 ? `${Math.floor(m / 60)}h ${two(m % 60)}m` : `${m}m`;
}

/** The session key chip: the key is valid up to and including `expiry` (D18). */
export function keyState(
    expiry: bigint,
    now: bigint,
): { tone: Tone; text: string; active: boolean } {
    if (expiry < now)
        return { tone: "neutral", text: "Expired", active: false };
    const s = expiry - now;
    if (s < 3600n)
        return { tone: "warn", text: `${(s + 59n) / 60n}m`, active: true };
    if (s < 86400n)
        return { tone: "warn", text: `${s / 3600n}h`, active: true };
    return { tone: "ok", text: `${s / 86400n}d`, active: true };
}
export const keyWords = (k: { text: string; active: boolean }) =>
    k.active ? `expires in ${k.text}` : "expired";

/** USDC first, then ETH, then the rest: the card shows the first. */
export const byToken = <T extends { symbol?: string; token: string }>(
    a: T,
    b: T,
) => rank(a) - rank(b) || (a.token < b.token ? -1 : 1);
const rank = (t: { symbol?: string; token: string }) =>
    t.symbol === "USDC" ? 0 : t.token === zeroAddress ? 1 : 2;

export const FILTERS = [
    ["all", "All"],
    ["active", "Active"],
    ["confirmed", "Confirmed"],
    ["closed", "Closed"],
] as const;
export type Filter = (typeof FILTERS)[number][0];

/** Chip words and colour of each state (D9). The word always shows, so colour is never the only sign. */
export const STATUS: Record<string, { label: string; tone: Tone }> = {
    received: { label: "Received", tone: "neutral" },
    queued: { label: "Queued", tone: "info" },
    awaiting_approval: { label: "Needs approval", tone: "warn" },
    submitted: { label: "Submitted", tone: "info" },
    included: { label: "Included", tone: "info" },
    confirmed: { label: "Confirmed", tone: "ok" },
    rejected: { label: "Rejected", tone: "danger" },
    failed: { label: "Failed", tone: "danger" },
    expired: { label: "Expired", tone: "neutral" },
};

const REASONS: Record<string, string> = {
    owner_rejected: "you rejected",
    over_hard_ceiling: "over ceiling",
    token_not_allowed: "token not allowed",
    too_many_pending_approvals: "too many waiting for approval",
};
/** The short note next to the chip. `reason` is the backend's code or a chain revert text: shown as plain text. */
export function note(
    p: {
        state: string;
        reason: string | null;
        confirmations: number | null;
    },
    needed: number | null,
    secondsLeft: number | null,
    clean: (s: string) => string,
) {
    if (p.state === "included" && p.confirmations !== null && needed)
        return `${Math.min(p.confirmations, needed)}/${needed}`;
    if (p.state === "awaiting_approval" && secondsLeft !== null)
        return secondsLeft > 0 ? untilReset(secondsLeft) : "";
    if (!p.reason) return "";
    if (p.state === "submitted") return "reverted";
    if (["rejected", "failed", "expired"].includes(p.state))
        return REASONS[p.reason] ?? clean(p.reason).slice(0, 60);
    return "";
}

export const time = (iso: string, now = new Date()) => {
    const d = new Date(iso);
    const hms = `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
    return d.toDateString() === now.toDateString()
        ? hms
        : `${d.toLocaleString("en", { month: "short", day: "numeric" })} ${hms.slice(0, 5)}`;
};

/** The key with the latest expiry, an active one before an expired one. Null when there is none. */
export function bestKey(keys: { expiry: string }[], now: bigint) {
    return keys
        .map((k) => ({
            e: BigInt(k.expiry),
            ...keyState(BigInt(k.expiry), now),
        }))
        .sort(
            (x, y) =>
                Number(y.active) - Number(x.active) ||
                (y.e > x.e ? 1 : y.e < x.e ? -1 : 0),
        )[0];
}

/** The line under the cap inputs. A cap of 0 sends every payment to approval, so either one warns. */
export function capHint(
    wantPer: bigint | null,
    wantWin: bigint | null,
    decimals: number,
    resetIn: number | null,
) {
    if (wantPer === null || wantWin === null)
        return `Digits and a dot, up to ${decimals} decimals.`;
    if (wantPer === 0n || wantWin === 0n)
        return "A cap of 0: every payment needs approval.";
    return resetIn !== null ? `Resets in ${untilReset(resetIn)}` : "";
}

/** The whole address, checksummed, for the owner to compare. Text that is no address stays as it is. */
export const fullAddress = (a: string) =>
    isAddress(a, { strict: false }) ? getAddress(a) : a;

/**
 * The real USDC address, from the owner's own setting (VITE_USDC_ADDRESS), never from the backend. Lower case, or no
 * address and the reason: unset, or not an address (a mixed-case one must have a valid checksum, and zero is none).
 */
export function pinUsdc(raw: unknown): {
    address?: Address;
    problem?: "missing" | "invalid";
} {
    const t = typeof raw === "string" ? raw.trim() : "";
    if (!t) return { problem: "missing" };
    if (!isAddress(t) || /^0x0{40}$/i.test(t)) return { problem: "invalid" };
    return { address: t.toLowerCase() as Address };
}

/**
 * What a token is called and how it scales: ETH (the zero address, by the protocol) and the pinned USDC only. Any
 * other token, also one that calls itself USDC or has 6 decimals, is unknown: the page never takes it from the backend
 * or from the token's own answers. With no pin, nothing is USDC.
 */
export function infoOf(
    token: string,
    usdc: string | undefined,
): { symbol: string; decimals: number } | undefined {
    const t = token.toLowerCase();
    if (t === zeroAddress) return { symbol: "ETH", decimals: 18 };
    if (usdc && t === usdc.toLowerCase())
        return { symbol: "USDC", decimals: 6 };
    return undefined;
}

export const usdcWarning = (problem?: "missing" | "invalid") =>
    problem === "missing"
        ? "VITE_USDC_ADDRESS is not set: USDC can't be checked. See README."
        : problem === "invalid"
          ? "VITE_USDC_ADDRESS is not a valid address: USDC can't be checked. See README."
          : null;
