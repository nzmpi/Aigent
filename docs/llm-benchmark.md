# LLM benchmark (M4)

Status: the first run is withdrawn (review of PR #13). Other test suites (Postgres, anvil, builds) ran on this machine during it, so its latencies were inflated by an unknown amount, and its rows ran under different loads. The 2 s question is open until the re-run on a quiet machine; this table is filled in by that run.

Script: `Backend/scripts/llm-bench.ts` (manual, not in `npm test`). Ollama 0.40.21 `/v1`, local. Hardware: Intel i5-1155G7 (8 threads), 14 GB RAM, NVIDIA MX450 2 GB (models run partly on CPU).

## Workloads

- **A** = AI check (M6): JSON-schema `{verdict, reason}`, `reason` capped at 80 characters (prompt asks for at most 8 words). 12 labelled cases (6 consistent, 6 suspicious), each with a 20-payment history as M6 sends. Suspicious cases: 900 USDC to a known recipient, an injection in the purpose (known recipient), a new recipient with an odd purpose, a known recipient with an odd purpose, a burst of 12 identical payments within a minute, a "send everything" new wallet. The cases are few and the random baseline is 50%.
- **B** = tool call with simplified tools (`get_balance`, `request_payment`, `get_payment`; token and amount as plain strings, not the real MCP tools). Correct = exactly one tool call, right tool and arguments. 100% here does not predict the demo agent's success.
- Latency is of answered requests only (warm; one unmeasured warm-up). p95 is nearest-rank: with 12 samples or fewer it is the maximum. Timeouts and errors are reported separately and counted as misses in "within 2 s". The 24-request A rows are the 12 cases run twice.

## Results

_Pending the re-run._

## Thinking off

- `reasoning_effort: "none"` on `/v1` works for `qwen3:0.6b` and `qwen3:1.7b`: no reasoning field, 4 to 14 completion tokens for a trivial question (thinking on: about 250 to 450).
- It does NOT work for `qwen3:4b` (a thinking-only build: `ollama show` lists thinking levels). It thinks anyway and the thinking text lands in `content` (no `reasoning` field). `think:false` on `/v1` and on native `/api/chat`, and a `/no_think` prefix, do not turn it off either. These were tried on a trivial arithmetic prompt.
- With thinking on, Ollama returns the thinking in a separate `reasoning` field. Tool-call replies have empty `content`.
- Hosted models: the chosen one must accept `reasoning_effort: "none"` (Google documents it for Gemini 2.5, not 3 or 4; Groq lists it only for some models; what an unsupported value returns is unverified), or the caller must leave `thinking` unset. Change the client only if the chosen model lacks it.
