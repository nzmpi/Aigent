import Fastify from "fastify";
import { registerMcp, type McpDeps } from "./mcp.js";

export function buildApp(mcp?: McpDeps) {
    const app = Fastify({ logger: true, bodyLimit: 64 * 1024 });
    app.get("/health", async () => ({ ok: true }));
    if (mcp) app.register((s) => registerMcp(s, mcp));
    return app;
}
