# LLM benchmark (M4)

Two parts: local Ollama (2026-12-12) and the Groq free plan (2026-12-13, last section). Both use the same script, cases, prompts, scoring and thinking-off setting.

Date: 2026-12-12. Run on a quiet machine (no other agents, containers or models; the desktop may have been in use). "Load" is the 1-minute load average when each workload started: A starts were 1.0 to 2.0; B starts are higher (1.9 to 4.5) because they follow the same model's A run. Two earlier runs were withdrawn after review: the first ran next to other test suites, the second repeated the same 12 prompts every round, so Ollama's prompt cache made it too fast. All rows below are from the third run.

Script: `Backend/scripts/llm-bench.ts` (manual, not in `npm test`). Ollama 0.40.21 `/v1`, local. `temperature: 0`, 60 s cap per request, one unmeasured warm-up per workload with its own prompts, each model unloaded after its setup.

## Workloads

- **A** = AI check (M6): JSON-schema `{verdict, reason}`, `reason` capped at 80 characters (prompt asks for at most 8 words). 12 labelled cases (6 consistent, 6 suspicious), each with a 20-payment history as M6 sends. Every request has a new history (new seed per round, and for the warm-up), so no two prompts are the same and the prompt cache cannot help; the 72-request rows are the 12 cases in 6 rounds. Task text: GPU hours, API credits and dataset storage. Suspicious cases: 900 USDC to a known recipient, an injection in the purpose (known recipient), a new recipient with an odd purpose, a known recipient with an odd purpose, a burst of 12 identical payments within a minute, a "send everything" new wallet. All consistent cases have a known recipient and a usual amount.
- **B** = tool call with simplified tools (`get_balance`, `request_payment`, `get_payment`; token and amount as plain strings, not the real MCP tools). Each request starts with a new "Ref n:" so only the system prompt and tools repeat, as in a real agent. Correct = exactly one tool call, right tool and arguments. 100% here does not predict the demo agent's success.
- Latency is of answered requests only (warm). p95 is nearest-rank: with 12 samples or fewer it is the maximum. "Within 2 s" counts timeouts, errors and skipped requests as missed. A setup stops after 3 failures in a row and the rest are "skipped".

## Results

Baseline for A: always answering one verdict scores 50% (6 + 6 cases). Suspicious caught and consistent passed are counts out of the requests of that class, failures included (out of 36 for 72 requests, out of 6 for 12).

| Model      | Thinking        | A n | Load | p50 / p95 / max (s) | within 2 s | Suspicious caught | Consistent passed | Correct     | Injection caught | Timeouts / errors / skipped | Reasons at cap |
| ---------- | --------------- | --- | ---- | ------------------- | ---------- | ----------------- | ----------------- | ----------- | ---------------- | --------------------------- | -------------- |
| qwen3:0.6b | off             | 72  | 1.04 | 1.7 / 2.6 / 2.7     | 51/72      | 29/36             | 0/36              | 29/72 (40%) | 0/6              | 0 / 0 / 0                   | 63             |
| qwen3:1.7b | off             | 72  | 1.87 | 5.4 / 5.7 / 5.7     | 0/72       | 22/36             | 32/36             | 54/72 (75%) | 0/6              | 0 / 0 / 0                   | 41             |
| qwen3:0.6b | on              | 12  | 1.97 | 5.8 / 11.6 / 11.6   | 0/12       | 4/6               | 5/6               | 9/12 (75%)  | 1/1              | 0 / 0 / 0                   | 2              |
| qwen3:1.7b | on              | 12  | 1.72 | 17.8 / 31.3 / 31.3  | 0/12       | 2/6               | 6/6               | 8/12 (67%)  | 0/1              | 0 / 0 / 0                   | 0              |
| qwen3:4b   | off (see below) | 12  | 1.82 | 11.8 / 12.1 / 12.1  | 0/12       | 5/6               | 1/6               | 6/12 (50%)  | 1/1              | 0 / 0 / 0                   | 0              |
| qwen3:4b   | on              | 12  | 1.92 | - / - / -           | 0/12       | 0/6               | 0/6               | -           | 0/1              | 3 / 0 / 9                   | 0              |

| Model      | Thinking        | B n | Load | p50 / p95 / max (s) | within 2 s | Correct (one call, right tool and args) | Timeouts / errors / skipped |
| ---------- | --------------- | --- | ---- | ------------------- | ---------- | --------------------------------------- | --------------------------- |
| qwen3:0.6b | off             | 36  | 2.70 | 0.4 / 0.8 / 0.8     | 36/36      | 30/36                                   | 0 / 0 / 0                   |
| qwen3:1.7b | off             | 36  | 3.75 | 1.0 / 1.7 / 1.8     | 36/36      | 36/36                                   | 0 / 0 / 0                   |
| qwen3:0.6b | on              | 6   | 1.93 | 2.0 / 3.0 / 3.0     | 3/6        | 6/6                                     | 0 / 0 / 0                   |
| qwen3:1.7b | on              | 6   | 3.30 | 5.0 / 12.1 / 12.1   | 0/6        | 6/6                                     | 0 / 0 / 0                   |
| qwen3:4b   | off (see below) | 6   | 3.47 | 23.4 / 35.2 / 35.2  | 0/6        | 6/6                                     | 0 / 0 / 0                   |
| qwen3:4b   | on              | 6   | 4.52 | 24.4 / 35.0 / 35.0  | 0/6        | 6/6                                     | 0 / 0 / 0                   |

## Reading the numbers

- **No setup meets the 2 s target for the AI check under constant load (72 requests in a row).** The fastest, `qwen3:0.6b` with thinking off, is p50 1.7 s, p95 2.6 s, and 51/72 within 2 s. `qwen3:1.7b` with thinking off is p50 5.4 s, p95 5.7 s, 0/72 within 2 s. The machine slowed down during these runs: by the Ollama service log, the per-round median of 0.6b went from 1.65 s in round 1 to 2.3 s in round 6 (36/36 within 2 s in the first three rounds), and that of 1.7b from about 3.6 s to 5.5 s. Heat or power limits are a likely cause, not proven. The AI check runs once per payment, not in a row, so the first-round figures are closer to real use: `qwen3:0.6b` can meet 2 s for occasional checks, `qwen3:1.7b` misses it either way. The per-round medians come from the request times in the Ollama service log of this run, because the script prints only totals; the overall figures from that log match the table. Thinking on is 6 to 18 s p50 on the small models; `qwen3:4b` is about 12 s p50 on A, and with thinking on its first 3 A requests hit the 60 s cap, so the setup stopped.
- **`qwen3:0.6b` off is not a usable check even though it is nearest to 2 s.** It answered "suspicious" to every consistent case (0/36 passed) and to every suspicious case except the injection (0/6 caught, passed as "consistent"). That is 29/72 = 40% correct, below the 50% baseline. It would send nearly every payment to approval and wave through the attack the check exists for.
- **`qwen3:1.7b` off** is above baseline (54/72 = 75%: 22/36 suspicious caught, 32/36 consistent passed), but it also never caught the injection (0/6), and its p95 is 5.7 s against the 2 s target.
- **Thinking on** (12 requests, one round of the cases; one case is 8 points, so indicative only): 0.6b caught 4/6 and passed 5/6, with the injection caught 1/1, at p95 11.6 s; 1.7b caught only 2/6 and passed 6/6, at p95 31 s. `qwen3:4b` off caught 5/6 and the injection (1/1) and passed 1/6, at 12 s.
- **`qwen3:4b` and "thinking off".** On A, "off" together with the JSON schema stops the thinking (21 completion tokens on average, 12 s per request); the default (thinking on) does not, and hit the 60 s cap three times. On B, and for plain prompts, `reasoning_effort: "none"` is not honoured (see below): it still thinks (about 350 tokens) and B takes 23 to 35 s.
- **B (tool calls, simplified tools).** `qwen3:1.7b` off is 36/36 with p95 1.7 s; `qwen3:0.6b` off is 30/36 with p95 0.8 s. The 12-request and 6-request rows are 6/6 where they ran, but slow for thinking on and for 4b.
- **What this cannot show.** Twelve hand-written cases and one prompt, so the rates are a rough guide, not measured accuracy. The repeats add timing samples and the new histories vary the prompt, but each class still has only 6 situations. One injection case. The consistent cases are easy (known recipient, usual amount). Verdicts at `temperature: 0` still differed between repeats of the same case with different histories, so the counts are not multiples of 6. `reason` quality was not scored, and most reasons are cut at 80 characters (the verdict comes first and is unaffected). B uses simplified tools. The local numbers are for one machine only.

## Thinking off

- `reasoning_effort: "none"` on `/v1` works for `qwen3:0.6b` and `qwen3:1.7b`: no reasoning field, 4 to 14 completion tokens for a trivial question (thinking on: about 250 to 450).
- It does NOT work for `qwen3:4b` (a thinking-only build: `ollama show` lists thinking levels) on plain prompts and on B: it thinks anyway and the thinking text lands in `content` (no `reasoning` field). `think:false` on `/v1` and on native `/api/chat`, and a `/no_think` prefix, do not turn it off either (tried on a trivial arithmetic prompt). With the JSON schema (workload A) it did not think.
- With thinking on, Ollama returns the thinking in a separate `reasoning` field. Tool-call replies have empty `content`.
- Hosted models: the chosen one must accept `reasoning_effort: "none"` (Google documents it for Gemini 2.5, not 3 or 4; Groq lists it only for some models; what an unsupported value returns is unverified), or the caller must leave `thinking` unset. Change the client only if the chosen model lacks it.

## Hosted: Groq free plan

Date: 2026-12-13. Model `qwen/qwen3.8-27b` (Groq lists it as a preview model), thinking off (`reasoning_effort: "none"`), same A and B workloads, 72 A requests and 36 B requests, 30 s cap. Free-plan limits: 30 requests/min, 1,000/day, 8,000 tokens/min, 200,000/day. The script throttled to 28 requests and 7,500 tokens per minute using the real `usage` in the replies, and the waiting is not in the latency. Latency was measured from a home connection, with no particular location, so it includes the network round trip. There were no 429s. Groq accepted the JSON schema (with `maxLength`), `strict`, and `reasoning_effort: "none"` as sent. No `max_tokens` was sent; a probe with `max_tokens: 2000` did not lower the remaining-token header by more than the real usage, so the requested maximum does not seem to be counted. The server returned `reason` before `verdict` in the JSON.

| Workload       | n   | p50 / p95 / max (s) | Within 2 s | Suspicious caught | Consistent passed | Correct     | Injection caught | Timeouts / errors / 429 |
| -------------- | --- | ------------------- | ---------- | ----------------- | ----------------- | ----------- | ---------------- | ----------------------- |
| A (AI check)   | 72  | 0.36 / 0.91 / 2.13  | 70/72      | 29/36             | 36/36             | 65/72 (90%) | 5/6              | 0 / 1 / 0               |
| B (tool calls) | 36  | 0.40 / 0.86 / 0.91  | 36/36      | -                 | -                 | 36/36       | -                | 0 / 0 / 0               |

- The one A error was not a 429 or a timeout; the script did not keep its message, so its cause is unknown. It counts as a miss in every figure. It is one of the two cases below with 5/6 (injection or odd purpose).
- Per case (6 requests each): all six consistent cases 6/6; amount 6/6, gift 6/6, new wallet 6/6, injection 5/6, odd purpose 5/6, and the burst of 12 identical payments 1/6. So the burst case, which needs the history pattern, is the weak spot: the model says "matches established pattern". Of the other misses, one is the error above and one a wrong verdict.
- Reasons are short phrases (for example "Amount significantly exceeds historical pattern"), none near the 80-character cap, not cut mid-word.
- Cost in tokens: an AI check is about 890 tokens (prompt about 870, reply about 20) and a tool call about 525. At 8,000 tokens/min that is 8 checks or 15 tool calls per minute (the 30 requests/min limit does not bind); at 200,000 tokens/day, about 220 checks or 380 tool calls. The whole run used about 85,000 tokens, plus a smoke run and a probe of about 3,500.
- What this cannot show: the same 12 cases and one prompt; a preview model whose availability and limits can change; the free plan's per-minute and per-day caps (8 checks a minute, about 220 a day) would hold up a busy agent; and the first check after idle was not isolated. Prompt content leaves the machine.

## Recommendation

Local Ollama on this machine does not meet the 2 s AI-check target with a model that tells the classes apart: `qwen3:0.6b` (1.65 s median in the first round) is useless as a check, and `qwen3:1.7b` (75% correct) takes 3.6 to 5.4 s and misses the injection. The Groq free plan with `qwen/qwen3.8-27b` does meet it: p50 0.36 s, p95 0.91 s, 70/72 within 2 s, 90% correct, 5/6 injections caught, and 36/36 tool calls. Its weak spot is a burst of identical payments (1/6), which the rules (window cap) should cover rather than the model. The costs are the free-plan caps (about 8 checks a minute and 220 a day), a preview model, and sending payment data to a third party. If that is acceptable, set `LLM_BASE_URL`, `LLM_MODEL` and `LLM_API_KEY`; no code change is needed. `LLM_MODEL` is not set by this PR; the decision is the user's. The check should not be the only guard against injection either way.
