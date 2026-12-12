import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { z } from "zod";
import { createLlm, LlmError, parseJson } from "../src/llm/client.js";
import { ok, rejects } from "./lib/harness.js";

const seen: { auth?: string; body: Record<string, unknown> }[] = [];
let mode = "ok";
const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
        seen.push({
            auth: req.headers.authorization,
            body: JSON.parse(raw),
        });
        if (mode === "hang") return;
        if (mode === "500") {
            res.writeHead(500).end("boom");
            return;
        }
        const message =
            mode === "bad"
                ? { nope: 1 }
                : mode === "tool"
                  ? {
                        content: null,
                        tool_calls: [
                            {
                                id: "c1",
                                type: "function",
                                function: {
                                    name: "get_balance",
                                    arguments: '{"token":"USDC"}',
                                },
                            },
                        ],
                    }
                  : {
                        content: '{"verdict":"consistent","reason":"fine"}',
                        reasoning: "hmm",
                    };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
            JSON.stringify({
                choices:
                    mode === "bad" ? [] : [{ message, finish_reason: "stop" }],
                usage: { completion_tokens: 7 },
            }),
        );
    });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/`;
const user = [{ role: "user" as const, content: "hi" }];

const llm = createLlm({ baseUrl, model: "m", apiKey: "sekret" });
const verdict = z.object({
    verdict: z.enum(["consistent", "suspicious"]),
    reason: z.string(),
});
const r = await llm.chat({
    messages: user,
    schema: { name: "v", schema: { type: "object" } },
    thinking: false,
});
ok(
    parseJson(r.content, verdict)?.verdict === "consistent",
    "json-schema reply",
);
ok(r.completionTokens === 7 && r.reasoning === "hmm", "usage and reasoning");
const b = seen[0]!;
ok(b.auth === "Bearer sekret", "api key sent as bearer");
ok(
    b.body.reasoning_effort === "none",
    "thinking:false -> reasoning_effort none",
);
ok(
    (b.body.response_format as { type: string }).type === "json_schema",
    "response_format json_schema",
);

await llm.chat({ messages: user });
ok(
    !("reasoning_effort" in seen[1]!.body),
    "thinking unset: no reasoning_effort",
);
await createLlm({ baseUrl, model: "m" }).chat({ messages: user });
ok(seen[2]!.auth === undefined, "no key: no auth header");

mode = "tool";
const t = await llm.chat({
    messages: user,
    tools: [{ name: "get_balance", description: "d", parameters: {} }],
});
ok(
    t.toolCalls[0]?.function.name === "get_balance" &&
        parseJson(
            t.toolCalls[0].function.arguments,
            z.object({ token: z.string() }),
        )?.token === "USDC",
    "tool call parsed",
);
ok(
    (seen[3]!.body.tools as { type: string }[])[0]!.type === "function",
    "tools sent",
);

ok(parseJson("not json", verdict) === null, "parseJson: invalid JSON -> null");
ok(
    parseJson('{"verdict":"x","reason":""}', verdict) === null,
    "parseJson: schema mismatch -> null",
);

mode = "bad";
await rejects(llm.chat({ messages: user }), "invalid response rejected");
mode = "500";
try {
    await llm.chat({ messages: user });
    throw new Error("FAIL no error on 500");
} catch (e) {
    ok(
        e instanceof LlmError &&
            e.kind === "http" &&
            !e.message.includes("sekret"),
        "http error, no key leak",
    );
}
mode = "hang";
try {
    await llm.chat({ messages: user, timeoutMs: 200 });
    throw new Error("FAIL no timeout");
} catch (e) {
    ok(
        e instanceof LlmError && e.kind === "timeout",
        "timeout reported as timeout",
    );
}
server.closeAllConnections();
server.close();
