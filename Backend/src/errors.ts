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
 * Error text for logs and stored reasons. Never log or store the error itself: a Drizzle message lists the query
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
