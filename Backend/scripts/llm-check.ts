import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { z } from "zod";
import { createLlm, LlmError, parseJson } from "../src/llm/client.js";
import { ok } from "./lib/harness.js";

const KEY = "sekret";
const seen: { url?: string; auth?: string; body: unknown }[] = [];
let mode = "ok";
const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
        seen.push({
            url: req.url,
            auth: req.headers.authorization,
            body: JSON.parse(raw),
        });
        if (mode === "hang") return;
        if (mode === "half") {
            // Headers and half a body, then nothing: the timeout must cover the body read.
            res.writeHead(200, { "content-type": "application/json" });
            res.write('{"choices":[');
            return;
        }
        if (mode === "401") {
            // A server that echoes the credentials back.
            res.writeHead(401).end(`bad key ${req.headers.authorization}`);
            return;
        }
        if (mode.startsWith("429")) {
            // Like a hosted limit text: echoes the credentials and the organization id.
            const text = `slow down ${req.headers.authorization} in organization \`org_EXAMPLE-cd\` and ORG-EXAMPLE2`;
            const h =
                mode === "429"
                    ? { "retry-after": "7" }
                    : mode === "429date"
                      ? { "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" }
                      : {};
            res.writeHead(429, h).end(text);
            return;
        }
        if (mode === "html") {
            res.writeHead(200).end("<html>gateway</html>");
            return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        if (mode === "badshape") return void res.end('{"choices":[]}');
        const message =
            mode === "tool"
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
                              extra_content: {
                                  google: { thought_signature: "sig" },
                              },
                          },
                      ],
                  }
                : {
                      content: '{"verdict":"consistent","reason":"fine"}',
                      reasoning: "hmm",
                  };
        res.end(
            JSON.stringify({
                choices: [{ message, finish_reason: "stop" }],
                usage: { completion_tokens: 7, total_tokens: 40 },
            }),
        );
    });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/`;
const user = [{ role: "user" as const, content: "hi" }];

const llm = createLlm({ baseUrl, model: "m", apiKey: KEY });
const verdict = z.object({
    verdict: z.enum(["consistent", "suspicious"]),
    reason: z.string(),
});
const schema = {
    type: "object",
    properties: { verdict: { type: "string" } },
    required: ["verdict"],
};
const tool = {
    name: "get_balance",
    description: "d",
    parameters: { type: "object", properties: { token: { type: "string" } } },
};
const fails = async (p: Promise<unknown>) => {
    try {
        await p;
    } catch (e) {
        if (e instanceof LlmError) return e;
        throw e;
    }
    throw new Error("FAIL (no error)");
};
const same = (a: unknown, b: unknown) =>
    JSON.stringify(a) === JSON.stringify(b);

// Whole request body, so a dropped or wrong field fails.
const r = await llm.chat({
    messages: user,
    tools: [tool],
    schema: { name: "v", schema },
    thinking: false,
    temperature: 0,
});
ok(
    same(seen[0]!.body, {
        model: "m",
        messages: user,
        stream: false,
        tools: [{ type: "function", function: tool }],
        response_format: {
            type: "json_schema",
            json_schema: { name: "v", strict: true, schema },
        },
        reasoning_effort: "none",
        temperature: 0,
    }),
    "full request body",
);
ok(
    seen[0]!.url === "/v1/chat/completions",
    "request path (base URL with trailing slash)",
);
ok(seen[0]!.auth === `Bearer ${KEY}`, "api key sent as bearer");
ok(
    parseJson(r.content, verdict)?.verdict === "consistent",
    "json-schema reply",
);
ok(
    r.completionTokens === 7 && r.totalTokens === 40 && r.reasoning === "hmm",
    "usage and reasoning",
);

await llm.chat({ messages: user, thinking: true });
ok(
    same(seen[1]!.body, { model: "m", messages: user, stream: false }),
    "thinking:true and no options: minimal body",
);
await createLlm({ baseUrl, model: "m" }).chat({ messages: user });
ok(seen[2]!.auth === undefined, "no key: no auth header");

// reasoningEffort is sent as is and wins over thinking:false ("none").
await llm.chat({ messages: user, thinking: false, reasoningEffort: "low" });
ok(
    same(seen[3]!.body, {
        model: "m",
        messages: user,
        stream: false,
        reasoning_effort: "low",
    }),
    "reasoningEffort wins over thinking:false",
);

mode = "tool";
const t = await llm.chat({ messages: user, tools: [tool] });
const tc = t.toolCalls[0]!;
ok(
    tc.function.name === "get_balance" &&
        parseJson(tc.function.arguments, z.object({ token: z.string() }))
            ?.token === "USDC",
    "tool call parsed",
);
ok(
    (tc as { extra_content?: unknown }).extra_content !== undefined,
    "extra tool-call fields kept",
);

ok(parseJson("not json", verdict) === null, "parseJson: invalid JSON -> null");
ok(
    parseJson('{"verdict":"x","reason":""}', verdict) === null,
    "parseJson: schema mismatch -> null",
);

mode = "badshape";
ok(
    (await fails(llm.chat({ messages: user }))).kind === "invalid",
    "bad shape: invalid",
);
mode = "html";
ok(
    (await fails(llm.chat({ messages: user }))).kind === "invalid",
    "200 non-JSON: invalid",
);
mode = "429";
const e429 = await fails(llm.chat({ messages: user }));
ok(
    e429.kind === "rate_limit" && e429.retryAfterMs === 7000,
    "429: rate_limit kind and retry-after",
);
ok(
    !e429.message.includes(KEY) && !/EXAMPLE|-cd/i.test(e429.message),
    "429: key and organization id masked",
);
for (const m of ["429none", "429date"]) {
    mode = m;
    const e = await fails(llm.chat({ messages: user }));
    ok(
        e.kind === "rate_limit" && e.retryAfterMs === undefined,
        `429 with ${m === "429none" ? "no" : "a date"} retry-after: no wait given`,
    );
}
mode = "401";
const e401 = await fails(llm.chat({ messages: user }));
ok(
    e401.kind === "http" &&
        e401.message.includes("LLM HTTP 401") &&
        e401.message.includes("***"),
    "http error: kind and status",
);
ok(!e401.message.includes(KEY), "key masked in echoed body");
const eHdr = await fails(
    createLlm({ baseUrl, model: "m", apiKey: "sek\nret" }).chat({
        messages: user,
    }),
);
ok(
    eHdr.kind === "http" && !eHdr.message.includes("sek\nret"),
    "key masked in fetch error",
);

const eNl = await fails(
    createLlm({ baseUrl, model: "m", apiKey: `${KEY}\n` }).chat({
        messages: user,
    }),
);
ok(!eNl.message.includes(KEY), "key with trailing line break masked");

for (const m of ["hang", "half"]) {
    mode = m;
    const e = await fails(llm.chat({ messages: user, timeoutMs: 200 }));
    ok(e.kind === "timeout", `timeout reported as timeout (${m})`);
}
server.closeAllConnections();
server.close();
