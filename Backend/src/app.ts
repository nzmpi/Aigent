import Fastify from "fastify";
import { registerApprovals, type ApprovalDeps } from "./approvals.js";
import { registerDashboard } from "./dashboard.js";
import { registerMcp, type McpDeps } from "./mcp.js";

export function buildApp(mcp?: McpDeps, approvals?: ApprovalDeps) {
    const app = Fastify({ logger: true, bodyLimit: 64 * 1024 });
    app.get("/health", async () => ({ ok: true }));
    if (mcp) app.register((s) => registerMcp(s, mcp));
    if (approvals) {
        app.register((s) => registerApprovals(s, approvals));
        app.register((s) => registerDashboard(s, approvals));
    }
    return app;
}
