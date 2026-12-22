import { buildApp } from "./app.js";
import type { ApprovalDeps } from "./approvals.js";
import { config } from "./config.js";
import { createLlm } from "./llm/client.js";
import type { McpDeps } from "./mcp.js";
import type { AiDeps } from "./services/aiCheck.js";

// AI check (M6): same host and key as the demo agent's LLM_*, its own models. Neither model set: no check.
const llm = (model?: string) =>
    model
        ? createLlm({
              baseUrl: config.LLM_BASE_URL,
              model,
              apiKey: config.LLM_API_KEY,
          })
        : undefined;
const ai: AiDeps | undefined =
    config.CHECK_LLM_MODEL || config.GUARD_LLM_MODEL
        ? {
              guard: llm(config.GUARD_LLM_MODEL),
              check: llm(config.CHECK_LLM_MODEL),
              limits: {
                  checkDay: config.CHECK_LLM_DAILY_LIMIT,
                  guardDay: config.GUARD_LLM_DAILY_LIMIT,
                  guardMinute: config.GUARD_LLM_MINUTE_LIMIT,
                  agentHour: config.AI_CHECKS_PER_AGENT_HOUR,
                  agentMinute: config.AI_CHECKS_PER_AGENT_MINUTE,
              },
              usdc: config.USDC_ADDRESS,
          }
        : undefined;

// MCP server (M4) and approvals API (M5): need the database and the chain.
let mcp: McpDeps | undefined;
let approvals: ApprovalDeps | undefined;
if (config.DATABASE_URL) {
    const [{ db }, { getClient }] = await Promise.all([
        import("./db/index.js"),
        import("./chain/client.js"),
    ]);
    mcp = {
        db,
        chainTime: async () => (await getClient().getBlock()).timestamp,
        maxPerMinute: config.MCP_RATE_LIMIT_PER_MINUTE,
        maxPerMinutePerIp: config.MCP_IP_RATE_LIMIT_PER_MINUTE,
        usdc: config.USDC_ADDRESS,
        ai,
        x402:
            config.USDC_ADDRESS && config.X402_ALLOWED_ORIGINS.length
                ? {
                      origins: config.X402_ALLOWED_ORIGINS,
                      chainId: config.CHAIN_ID,
                      usdc: config.USDC_ADDRESS.toLowerCase(),
                      client: getClient(),
                      waitMs: config.X402_WAIT_MS,
                      timeoutMs: config.X402_TIMEOUT_MS,
                      validSeconds: config.X402_VALID_SECONDS,
                  }
                : undefined,
    };
    approvals = {
        db,
        client: getClient(),
        chainId: config.CHAIN_ID,
        usdc: config.USDC_ADDRESS,
        confirmations: config.CONFIRMATIONS,
    };
}
const app = buildApp(mcp, approvals);
await app.listen({ port: config.PORT, host: config.HOST });

if (config.USDC_ADDRESS && config.FACTORY_ADDRESS && config.WATCH_INTERVAL_MS) {
    const [{ db }, { getClient }, { startWatcher }] = await Promise.all([
        import("./db/index.js"),
        import("./chain/client.js"),
        import("./services/watcher.js"),
    ]);
    startWatcher(
        db,
        getClient(),
        {
            usdc: config.USDC_ADDRESS,
            factory: config.FACTORY_ADDRESS,
            confirmations: config.CONFIRMATIONS,
            fromBlock: config.WATCH_FROM_BLOCK,
        },
        config.WATCH_INTERVAL_MS,
        app.log,
        config.RECONCILE_INTERVAL_MS,
    );
}

if (config.KEY_ENCRYPTION_PASSWORD && config.EXECUTOR_INTERVAL_MS) {
    const [{ db }, { getClient }, { startExecutor }] = await Promise.all([
        import("./db/index.js"),
        import("./chain/client.js"),
        import("./services/executor.js"),
    ]);
    startExecutor(
        db,
        getClient(),
        {
            chainId: config.CHAIN_ID,
            stuckMs: config.TX_STUCK_MS,
            intentTtlSeconds: config.INTENT_TTL_SECONDS,
            receivedGraceMs: config.RECEIVED_GRACE_MS,
            ai,
        },
        config.EXECUTOR_INTERVAL_MS,
        app.log,
    );
}
