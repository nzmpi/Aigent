import Fastify from "fastify";

export function buildApp() {
    const app = Fastify({ logger: true, bodyLimit: 64 * 1024 });
    app.get("/health", async () => ({ ok: true }));
    return app;
}
