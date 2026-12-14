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
const UINT = /^(0|[1-9][0-9]{0,77})$/;
const lower = (v: unknown, re: RegExp) =>
    typeof v === "string" && re.test(v) ? (v.toLowerCase() as Hex) : null;
const uint = (v: unknown) => {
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
    const requestId = lower(m?.requestId, /^0x[0-9a-f]{64}$/i);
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
        request_id?: string;
    },
) =>
    i.account === shown.account.toLowerCase() &&
    i.token === shown.token.toLowerCase() &&
    i.recipient === shown.recipient.toLowerCase() &&
    i.amount.toString() === shown.amount &&
    (shown.request_id === undefined ||
        i.requestId === shown.request_id.toLowerCase());

export const sameIntent = (a: Intent, b: Intent) =>
    same(typedData(0, a), typedData(0, b));

// The backend allows at most 24 h to approve plus 10 min to land: a signature valid for longer is not its own.
const MAX_VALID_SECONDS = 24n * 3600n + 1200n;
export const deadlineOk = (i: Intent, chainTime: bigint) =>
    i.deadline >= chainTime && i.deadline <= chainTime + MAX_VALID_SECONDS;

/** Smallest units to "1,250.00": exact, no floating point, nothing rounded away. */
export function formatAmount(raw: string | bigint, decimals?: number) {
    if (typeof raw === "string" && !UINT.test(raw)) return "?";
    const [int, frac = ""] = formatUnits(BigInt(raw), decimals ?? 0).split(".");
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
export const plain = (s: string) =>
    s
        .replace(/\r\n?/g, "\n")
        .replace(
            /[^\P{C}\n]|[\u2028\u2029\u115f\u1160\u3164\uffa0]/gu,
            "\ufffd",
        )
        .replace(/\n{3,}/g, "\n\n");

export const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
