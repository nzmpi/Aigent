import { buildApp } from "./app.js";
import { config } from "./config.js";

const app = buildApp();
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
        },
        config.EXECUTOR_INTERVAL_MS,
        app.log,
    );
}
