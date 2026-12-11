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
    LLM_BASE_URL: z.url().default("http://127.0.0.1:11434/v1"),
    // Set by the M4 benchmark.
    LLM_MODEL: z.string().optional(),
    LLM_API_KEY: z.string().optional(),
    KEY_ENCRYPTION_PASSWORD: z.string().min(32).optional(),
});

// Empty values in .env mean "unset".
const env = Object.fromEntries(
    Object.entries(process.env).filter(([, v]) => v !== ""),
);
export const config = schema.parse(env);
