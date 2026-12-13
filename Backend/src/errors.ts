import { DrizzleQueryError } from "drizzle-orm";
import { BaseError } from "viem";

export class AppError extends Error {
    constructor(
        message: string,
        public readonly status: number = 400,
        public readonly code: string = "bad_request",
    ) {
        super(message);
        this.name = "AppError";
    }
}

/**
 * Short error text for stored reasons, which the agent reads. Never log or store the error itself: a Drizzle message lists the query
 * parameters, a Postgres `detail` can hold the whole row, and a viem message holds the request body. Any of them
 * can carry a signature that still pays.
 */
export function errText(e: unknown): string {
    if (e instanceof DrizzleQueryError)
        return errText(e.cause ?? "query failed");
    if (e instanceof BaseError) return e.shortMessage;
    if (e instanceof Error)
        return e.message || (e as { code?: string }).code || e.name;
    return String(e);
}

const CUT = "[cut]";
const HASH = /^(0x)?[0-9a-f]{64}$/i;

// Cuts whatever could be a signature, calldata or a raw tx. One 32-byte hash or an address stays readable.
function scrub(s: string): string {
    const out = s
        // Hex broken by line breaks or escaped ones. The lookbehind keeps it linear on long calldata.
        .replace(
            /(?<![0-9a-f])[0-9a-f]{16,}(?:(?:\s|\\+[nrt])+[0-9a-f]{16,})+/gi,
            CUT,
        )
        // Over 64 characters in one piece: hex with or without 0x, decimal r or s, base64.
        .replace(/[\w+/-]{65,}/g, (t) => (HASH.test(t) ? t : CUT))
        // Bytes printed as numbers.
        .replace(/\d{1,3}(?:[,\s]+\d{1,3}){15,}/g, CUT);
    // Two different 32-byte values can be r and s, also with leading zeros dropped: then neither stays.
    const word = /(?<![0-9a-f])[0-9a-f]{50,64}(?![0-9a-f])/gi;
    const words = new Set(s.match(word)?.map((w) => w.toLowerCase()));
    return words.size > 1 ? out.replace(word, CUT) : out;
}

// `stack` starts with the message, which can hold anything, also lines that look like frames. No frames unless
// exactly that message is there to remove (it can change after the stack was taken).
function frames(e: Error): string[] {
    const stack = e.stack ?? "";
    const name = /^[\w$.]+(?: \[\w+\])?(?:: )?/.exec(stack)?.[0] ?? "";
    const head = `${name}${e.message}\n`;
    if (!stack.startsWith(head)) return [];
    return stack
        .slice(head.length)
        .split("\n")
        .filter((l) => /^ {4}at .*:\d+:\d+\)?$/.test(l))
        .filter((l) => !/[0-9a-f]{50}/i.test(l)); // a message cut short since then leaves its other lines here
}

/**
 * Error text for logs only, never for `reason` or `last_error`: `errText` plus the stack frames, a failed query
 * with its $1 placeholders, and the node's own answer, for the error and its causes. Give the logger this text,
 * never the error.
 */
export function errLog(e: unknown, depth = 0): string {
    const lines = [scrub(errText(e))];
    if (e instanceof DrizzleQueryError) lines.push(`query: ${scrub(e.query)}`);
    // With an Error as its cause, viem copies `details` from there, and that level prints it.
    if (e instanceof BaseError && e.details && !(e.cause instanceof Error))
        lines.push(`details: ${scrub(e.details)}`);
    if (e instanceof Error) {
        lines.push(...frames(e));
        if (e.cause instanceof Error && depth < 5)
            lines.push(`caused by: ${errLog(e.cause, depth + 1)}`);
    }
    return lines.join("\n");
}
