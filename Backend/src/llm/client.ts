import { z } from "zod";

export type LlmOptions = {
    baseUrl: string;
    model: string;
    // Sent as a Bearer token when set. Never logged or put in errors.
    apiKey?: string;
};

export type Message =
    | { role: "system" | "user"; content: string }
    | {
          role: "assistant";
          content: string | null;
          tool_calls?: ToolCall[];
      }
    | { role: "tool"; tool_call_id: string; content: string };

export type Tool = {
    name: string;
    description: string;
    // JSON schema of the arguments.
    parameters: Record<string, unknown>;
};

export type ChatRequest = {
    messages: Message[];
    tools?: Tool[];
    // JSON-schema structured output. The reply's `content` is then JSON.
    schema?: { name: string; schema: Record<string, unknown> };
    // false sends reasoning_effort "none". Omitted: the model's default.
    thinking?: boolean;
    // Sent as reasoning_effort (e.g. "low" for gpt-oss, which cannot turn thinking off). Wins over `thinking`.
    reasoningEffort?: string;
    timeoutMs?: number;
    temperature?: number;
};

// Loose: extra fields (e.g. Gemini's thought signature) must survive into the next request.
const toolCall = z.looseObject({
    id: z.string(),
    type: z.literal("function"),
    function: z.object({ name: z.string(), arguments: z.string() }),
});
export type ToolCall = z.infer<typeof toolCall>;

const response = z.object({
    choices: z
        .array(
            z.object({
                message: z.object({
                    content: z.string().nullish(),
                    // Ollama puts thinking output here.
                    reasoning: z.string().nullish(),
                    tool_calls: z.array(toolCall).nullish(),
                }),
                finish_reason: z.string().nullish(),
            }),
        )
        .min(1),
    usage: z
        .object({
            completion_tokens: z.number().optional(),
            total_tokens: z.number().optional(),
        })
        .optional(),
});

export type ChatResult = {
    content: string;
    reasoning: string;
    toolCalls: ToolCall[];
    finishReason: string | null;
    completionTokens?: number;
    totalTokens?: number;
};

// Errors carry the status and a short body excerpt, never the key.
export class LlmError extends Error {
    constructor(
        message: string,
        // rate_limit is an HTTP 429; retryAfterMs is from its retry-after header, if any.
        readonly kind: "timeout" | "http" | "invalid" | "rate_limit",
        readonly retryAfterMs?: number,
    ) {
        super(message);
    }
}

export function createLlm(o: LlmOptions) {
    const url = o.baseUrl.replace(/\/+$/, "") + "/chat/completions";
    // Keep the key out of every error text, whatever the server or fetch echoes.
    // Trimmed once: fetch strips a trailing line break from the header, so the server would echo
    // the clean key and a mask looking for the untrimmed one would miss it.
    const apiKey = o.apiKey?.trim() || undefined;
    // Also hides organization ids (org_...), which hosted rate-limit texts quote.
    const mask = (t: string) =>
        (apiKey ? t.replaceAll(apiKey, "***") : t).replace(
            /org[_-][\w-]+/gi,
            "org_***",
        );
    return {
        async chat(r: ChatRequest): Promise<ChatResult> {
            const body: Record<string, unknown> = {
                model: o.model,
                messages: r.messages,
                stream: false,
            };
            if (r.tools?.length)
                body.tools = r.tools.map((t) => ({
                    type: "function",
                    function: t,
                }));
            if (r.schema)
                body.response_format = {
                    type: "json_schema",
                    json_schema: {
                        name: r.schema.name,
                        strict: true,
                        schema: r.schema.schema,
                    },
                };
            if (r.thinking === false) body.reasoning_effort = "none";
            if (r.reasoningEffort) body.reasoning_effort = r.reasoningEffort;
            if (r.temperature !== undefined) body.temperature = r.temperature;

            let res: Response;
            try {
                res = await fetch(url, {
                    method: "POST",
                    headers: {
                        "content-type": "application/json",
                        ...(apiKey
                            ? { authorization: `Bearer ${apiKey}` }
                            : {}),
                    },
                    body: JSON.stringify(body),
                    signal: AbortSignal.timeout(r.timeoutMs ?? 30_000),
                });
                if (res.status === 429) {
                    const sec = Number(res.headers.get("retry-after"));
                    throw new LlmError(
                        `LLM HTTP 429: ${mask(await res.text()).slice(0, 200)}`,
                        "rate_limit",
                        sec > 0 ? sec * 1000 : undefined,
                    );
                }
                if (!res.ok)
                    throw new LlmError(
                        `LLM HTTP ${res.status}: ${mask(await res.text()).slice(0, 200)}`,
                        "http",
                    );
                const p = response.safeParse(await res.json());
                if (!p.success)
                    throw new LlmError("LLM response shape invalid", "invalid");
                const c = p.data.choices[0]!;
                return {
                    content: c.message.content ?? "",
                    reasoning: c.message.reasoning ?? "",
                    toolCalls: c.message.tool_calls ?? [],
                    finishReason: c.finish_reason ?? null,
                    completionTokens: p.data.usage?.completion_tokens,
                    totalTokens: p.data.usage?.total_tokens,
                };
            } catch (e) {
                if (e instanceof LlmError) throw e;
                if (e instanceof Error && e.name === "TimeoutError")
                    throw new LlmError("LLM request timed out", "timeout");
                if (e instanceof SyntaxError)
                    throw new LlmError("LLM response is not JSON", "invalid");
                throw new LlmError(
                    `LLM request failed: ${mask(e instanceof Error ? e.message : "unknown")}`,
                    "http",
                );
            }
        },
    };
}

// Parses tool-call arguments and the structured `content` against a zod schema.
export function parseJson<T extends z.ZodType>(
    text: string,
    schema: T,
): z.infer<T> | null {
    try {
        const p = schema.safeParse(JSON.parse(text));
        return p.success ? p.data : null;
    } catch {
        return null;
    }
}
