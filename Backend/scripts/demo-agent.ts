// Demo agent: an LLM with the MCP tools of one agent account.
// Usage: npm run demo-agent -- "<task>"
// Env: AGENT_API_KEY (agent key from `npm run agent-key` or demo-setup), LLM_BASE_URL, LLM_MODEL, LLM_API_KEY,
// optional MCP_URL (default http://127.0.0.1:3000/mcp), AGENT_MAX_STEPS (10), AGENT_MAX_WAIT_MS (60000).
// It uses no database and no chain: only the MCP server and the LLM.
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { createLlm } from "../src/llm/client.js";
import { runAgent, type PaymentRef } from "./lib/agentLoop.js";

const task = process.argv.slice(2).join(" ").trim();
const key = process.env.AGENT_API_KEY?.trim();
const model = process.env.LLM_MODEL?.trim();
if (!task || !key || !model) {
    console.error(
        'usage: AGENT_API_KEY=... LLM_MODEL=... npm run demo-agent -- "<task>"  (also LLM_BASE_URL, LLM_API_KEY)',
    );
    process.exit(1);
}
const secrets = [key, process.env.LLM_API_KEY?.trim()].filter(
    Boolean,
) as string[];
const redact = (s: string) =>
    secrets.reduce((a, k) => a.replaceAll(k, "***"), s);

const payments: PaymentRef[] = [];
// One ending for every way out: lists the payments sent (the model's words are not proof of payment).
function finish(line: string, code: number): never {
    for (const p of payments)
        console.log(
            redact(
                `payment ${p.payment_id ?? "(id lost)"}: ${p.state}, amount ${p.amount} of ${p.token} to ${p.recipient}${p.state === "confirmed" ? "" : "  <- NOT confirmed"}`,
            ),
        );
    console.log(redact(line));
    process.exit(code);
}
const stopped = (why: string, extra = "") =>
    `stopped: ${why}${extra}. ${payments.length ? "Check the payments above before you run again." : "No payment was sent."}`;
process.on("SIGINT", () => finish(stopped("interrupted"), 130));

try {
    const mcp = new Client({ name: "demo-agent", version: "0.1.0" });
    await mcp.connect(
        new StreamableHTTPClientTransport(
            new URL(process.env.MCP_URL ?? "http://127.0.0.1:3000/mcp"),
            { requestInit: { headers: { Authorization: `Bearer ${key}` } } },
        ),
    );
    const r = await runAgent({
        llm: createLlm({
            baseUrl: process.env.LLM_BASE_URL ?? "http://127.0.0.1:11434/v1",
            model,
            apiKey: process.env.LLM_API_KEY,
        }),
        mcp,
        task,
        payments,
        maxSteps: Number(process.env.AGENT_MAX_STEPS) || 10,
        maxWaitMs: Number(process.env.AGENT_MAX_WAIT_MS) || 60_000,
        log: (l) => console.log(redact(l)),
    });
    await mcp.close().catch(() => {});
    finish(
        r.stop === "final"
            ? `done: the model finished, ${r.steps} steps, ${r.tokens} tokens. Only "confirmed" payments are paid.`
            : stopped(
                  r.stop,
                  ` (${r.error}), ${r.steps} steps, ${r.tokens} tokens`,
              ),
        r.stop === "final" ? 0 : 2,
    );
} catch (e) {
    finish(
        stopped("error", ` (${e instanceof Error ? e.message : String(e)})`),
        2,
    );
}
