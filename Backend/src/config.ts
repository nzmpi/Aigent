import { z } from "zod";

const schema = z.object({
    PORT: z.coerce.number().int().default(3000),
    HOST: z.string().default("127.0.0.1"),
    DATABASE_URL: z.string().min(1).optional(),
    RPC_URL: z.url().default("http://127.0.0.1:8545"),
    CHAIN_ID: z.coerce.number().int().positive().default(31337),
    CONFIRMATIONS: z.coerce.number().int().min(0).default(3),
    // From Foundry/deployments/anvil.json. The watcher runs only when both are set.
    USDC_ADDRESS: z
        .string()
        .regex(/^0x[0-9a-fA-F]{40}$/)
        .optional(),
    FACTORY_ADDRESS: z
        .string()
        .regex(/^0x[0-9a-fA-F]{40}$/)
        .optional(),
    WATCH_INTERVAL_MS: z.coerce.number().int().min(0).default(1000),
    // 0 disables reconciliation (I5).
    RECONCILE_INTERVAL_MS: z.coerce.number().int().min(0).default(60000),
    // First block to scan when no cursor is stored yet.
    WATCH_FROM_BLOCK: z.coerce.bigint().min(0n).default(0n),
    // Executor (M3): runs when KEY_ENCRYPTION_PASSWORD is set; 0 disables it.
    EXECUTOR_INTERVAL_MS: z.coerce.number().int().min(0).default(1000),
    // An unmined tx is bumped (or resent, if dropped) after this.
    TX_STUCK_MS: z.coerce.number().int().min(0).default(30_000),
    // Intent deadline = latest block timestamp + this.
    INTENT_TTL_SECONDS: z.coerce.number().int().positive().default(3600),
    // Requests stuck in `received` this long are finished by the sweep.
    RECEIVED_GRACE_MS: z.coerce.number().int().min(0).default(30_000),
    // MCP server (M4): requests per minute per agent, checked after the API key.
    MCP_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(120),
    // Per IP, before the API key. All local agents share one IP: above the load test's peak of about 4,000.
    MCP_IP_RATE_LIMIT_PER_MINUTE: z.coerce
        .number()
        .int()
        .positive()
        .default(6000),
    LLM_BASE_URL: z.url().default("http://127.0.0.1:11434/v1"),
    LLM_API_KEY: z.string().optional(),
    // AI check (M6) on the same host and key as LLM_*. Unset: no check. Prompt-guard model: scans the agent's text first.
    CHECK_LLM_MODEL: z.string().optional(),
    GUARD_LLM_MODEL: z.string().optional(),
    // Requests per rolling 24 h (and per minute for the guard) that the host allows; counted in ai_calls.
    CHECK_LLM_DAILY_LIMIT: z.coerce.number().int().min(0).default(100),
    GUARD_LLM_DAILY_LIMIT: z.coerce.number().int().min(0).default(100),
    GUARD_LLM_MINUTE_LIMIT: z.coerce.number().int().min(0).default(10),
    // Calls per model one agent may make per rolling hour and minute, so one agent's burst cannot spend the
    // day or the guard's minute for the others. A replay of the same key counts again.
    AI_CHECKS_PER_AGENT_HOUR: z.coerce.number().int().min(0).default(10),
    AI_CHECKS_PER_AGENT_MINUTE: z.coerce.number().int().min(0).default(3),
    KEY_ENCRYPTION_PASSWORD: z.string().min(32).optional(),
    // x402 (M7): comma-separated origins pay_http may fetch (e.g. http://127.0.0.1:4021). Empty: no pay_http.
    X402_ALLOWED_ORIGINS: z
        .string()
        .default("")
        .transform((s) =>
            s
                .split(",")
                .map((o) => o.trim())
                .filter(Boolean),
        )
        .pipe(z.array(z.url().transform((u) => new URL(u).origin))),
    // How long one pay_http call waits for the hot-wallet top-up to be confirmed.
    X402_WAIT_MS: z.coerce.number().int().min(0).default(30_000),
    // Per HTTP request to the x402 server, body included.
    X402_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
    // Longest life of a signed EIP-3009 authorization (validBefore - chain time).
    X402_VALID_SECONDS: z.coerce.number().int().min(10).max(600).default(60),
});

// Empty values in .env mean "unset".
const env = Object.fromEntries(
    Object.entries(process.env).filter(([, v]) => v !== ""),
);
export const config = schema.parse(env);
