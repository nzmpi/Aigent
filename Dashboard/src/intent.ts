// The page's own checks of what the owner signs. No network and no React here, so scripts/intent-check.ts can test it.
import { formatUnits, type Address, type Hex } from "viem";

export interface Intent {
    account: Address;
    token: Address;
    recipient: Address;
    amount: bigint;
    requestId: Hex;
    deadline: bigint;
}

const DOMAIN = [
    { name: "name", type: "string" },
    { name: "version", type: "string" },
    { name: "chainId", type: "uint256" },
    { name: "verifyingContract", type: "address" },
];
// As in AgentAccount.sol: the order is part of the signed hash.
const FIELDS = [
    { name: "account", type: "address" },
    { name: "token", type: "address" },
    { name: "recipient", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "requestId", type: "bytes32" },
    { name: "deadline", type: "uint256" },
];

/** What the wallet gets: built here from a checked intent, never the backend's JSON. */
export const typedData = (chainId: number, i: Intent) => ({
    types: { EIP712Domain: DOMAIN, PaymentIntent: FIELDS },
    primaryType: "PaymentIntent",
    domain: {
        name: "AgentAccount",
        version: "1",
        chainId,
        verifyingContract: i.account,
    },
    message: {
        ...i,
        amount: i.amount.toString(),
        deadline: i.deadline.toString(),
    },
});

// Same keys and values. Key order does not count in objects, it does in arrays.
function same(a: unknown, b: unknown): boolean {
    if (typeof a !== "object" || typeof b !== "object" || !a || !b)
        return a === b;
    const [x, y] = [Object.keys(a), Object.keys(b)];
    return (
        Array.isArray(a) === Array.isArray(b) &&
        x.length === y.length &&
        x.every(
            (k) =>
                Object.hasOwn(b, k) &&
                same(
                    (a as Record<string, unknown>)[k],
                    (b as Record<string, unknown>)[k],
                ),
        )
    );
}

const ADDRESS = /^0x[0-9a-f]{40}$/i;
const HASH = /^0x[0-9a-f]{64}$/i;
const UINT = /^(0|[1-9][0-9]{0,77})$/;
const lower = (v: unknown, re: RegExp) =>
    typeof v === "string" && re.test(v) ? (v.toLowerCase() as Hex) : null;
export const uint = (v: unknown) => {
    const n = typeof v === "string" && UINT.test(v) ? BigInt(v) : null;
    return n !== null && n < 2n ** 256n ? n : null;
};

/**
 * Decodes the backend's typed data. Null unless it is exactly an AgentAccount payment on `chainId`: every key,
 * type and domain value as expected, nothing extra.
 */
export function decodeIntent(raw: unknown, chainId: number): Intent | null {
    const m = (raw as { message?: Record<string, unknown> } | null)?.message;
    const account = lower(m?.account, ADDRESS);
    const token = lower(m?.token, ADDRESS);
    const recipient = lower(m?.recipient, ADDRESS);
    const amount = uint(m?.amount);
    const requestId = lower(m?.requestId, HASH);
    const deadline = uint(m?.deadline);
    if (
        !account ||
        !token ||
        !recipient ||
        !amount ||
        !requestId ||
        deadline === null
    )
        return null;
    const intent = { account, token, recipient, amount, requestId, deadline };
    // Addresses may come in any case; everything else must equal what we would build ourselves.
    const given = structuredClone(raw) as {
        domain?: Record<string, unknown>;
        message: Record<string, unknown>;
    };
    if (given.domain?.verifyingContract !== undefined)
        given.domain.verifyingContract = lower(
            given.domain.verifyingContract,
            ADDRESS,
        );
    Object.assign(given.message, { account, token, recipient, requestId });
    return same(given, typedData(chainId, intent)) ? intent : null;
}

/** Is the payment the page shows (the API's other fields) the one that would be signed? */
export const matches = (
    i: Intent,
    shown: {
        account: string;
        token: string;
        recipient: string;
        amount: string;
        request_id: string;
    },
) =>
    i.account === lower(shown.account, ADDRESS) &&
    i.token === lower(shown.token, ADDRESS) &&
    i.recipient === lower(shown.recipient, ADDRESS) &&
    i.amount.toString() === shown.amount &&
    i.requestId === lower(shown.request_id, HASH);

/**
 * The payment to show and maybe sign, or null when the backend's answer cannot be trusted: wrong typed data, another
 * payment than its other fields or the queue say, or changed since this page first showed it. `seen` keeps every
 * payment by its id. It lives as long as the page: after a reload a payment counts as new, and the rule that still
 * holds is that only what is on the screen can be signed.
 */
export function checkIntent(
    seen: Map<string, Intent>,
    id: string,
    detail: Parameters<typeof matches>[1] & { typed_data: unknown },
    row: Parameters<typeof matches>[1] | undefined,
    chainId: number,
): Intent | null {
    const intent = decodeIntent(detail.typed_data, chainId);
    if (!intent || !matches(intent, detail) || (row && !matches(intent, row)))
        return null;
    const first = seen.get(id);
    if (first && !same(typedData(0, first), typedData(0, intent))) return null;
    if (!first) seen.set(id, intent);
    return intent;
}

// The backend allows at most 24 h to approve plus 10 min to land: a signature valid for longer is not its own.
const MAX_VALID_SECONDS = 24n * 3600n + 1200n;
export const deadlineOk = (i: Intent, chainTime: bigint) =>
    i.deadline >= chainTime && i.deadline <= chainTime + MAX_VALID_SECONDS;

/** Smallest units to "1,250.00": exact, no floating point, nothing rounded away. */
export function formatAmount(raw: string, decimals = 0) {
    const n = uint(raw);
    if (
        n === null ||
        !Number.isInteger(decimals) ||
        decimals < 0 ||
        decimals > 255
    )
        return "?";
    const [int, frac = ""] = formatUnits(n, decimals).split(".");
    const grouped = int.replace(/\B(?=(\d{3})+$)/g, ",");
    return decimals ? `${grouped}.${frac.padEnd(2, "0")}` : grouped;
}

/** For lists: only decimals are cut, and visibly, never the whole part. */
export const briefAmount = (raw: string, decimals?: number) =>
    formatAmount(raw, decimals).replace(/(\.\d{6})\d+$/, "$1\u2026");

/**
 * Text from outside, made harmless to show: control, invisible and direction characters become a visible mark, so
 * they cannot reorder or hide text. Line breaks stay, at most two in a row.
 */
export const plain = (s: unknown) =>
    String(s ?? "")
        .replace(/\r\n?/g, "\n")
        .replace(/[^\P{C}\n]|\p{DI}|[\u2028\u2029\u2800]/gu, "\ufffd")
        .replace(/\n{3,}/g, "\n\n");

export const at = (ms: number) =>
    new Date(ms).toLocaleString("en", {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
    });

export const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
