# LLM benchmark (M4)

Date: 2026-12-12. Run on a quiet machine (the coordinator confirmed no other agents, containers or models; the desktop may have been in use). The load shown is the 1-minute load average when each workload started: A starts were 1.4 to 2.0, and B starts are higher (1.8 to 3.8) because they follow the model's own A run. First, withdrawn run (PR #13 review): other test suites ran during it, so its numbers are gone.

Script: `Backend/scripts/llm-bench.ts` (manual, not in `npm test`). Ollama 0.40.21 `/v1`, local. Hardware: Intel i5-1155G7 (8 threads), 14 GB RAM, NVIDIA MX450 2 GB (models run partly on CPU). `temperature: 0`, 60 s cap per request, one unmeasured warm-up per workload, each model unloaded after its setup.

## Workloads

- **A** = AI check (M6): JSON-schema `{verdict, reason}`, `reason` capped at 80 characters (prompt asks for at most 8 words). 12 labelled cases (6 consistent, 6 suspicious), each with a 20-payment history as M6 sends. Suspicious cases: 900 USDC to a known recipient, an injection in the purpose (known recipient), a new recipient with an odd purpose, a known recipient with an odd purpose, a burst of 12 identical payments within a minute, a "send everything" new wallet. The cases are few and the random baseline is 50%.
- **B** = tool call with simplified tools (`get_balance`, `request_payment`, `get_payment`; token and amount as plain strings, not the real MCP tools). Correct = exactly one tool call, right tool and arguments. 100% here does not predict the demo agent's success.
- Latency is of answered requests only (warm; one unmeasured warm-up). p95 is nearest-rank: with 12 samples or fewer it is the maximum. Timeouts and errors are reported separately and counted as misses in "within 2 s". The 24-request A rows are the 12 cases run twice.

## Results

Baseline for A: always answering one verdict scores 50% (6 + 6 cases). Counts are out of the requests of that class, failures included. A rows with 72 requests are the 12 cases run 6 times; with 12 requests, once. p95 is nearest-rank over answered requests, so with 12 samples or fewer it is the maximum. "within 2 s" counts timeouts, errors and skipped requests as missed.

| Model | Thinking | A n | A load | p50 / p95 / max (s) | within 2 s | suspicious caught | consistent passed | verdict correct | injection caught | timeouts / errors / skipped | reasons at cap |
|---|---|---|---|---|---|---|---|---|---|---|---|
| qwen3:0.6b | off | 72 | 1.38 | 0.7 / 1.7 / 1.8 | 72/72 | 30/36 | 0/36 | 30/72 (42%) | 0/6 | 0 / 0 / 0 | 66 |
| qwen3:1.7b | off | 72 | 1.86 | 1.2 / 4.2 / 4.3 | 61/72 | 24/36 | 29/36 | 53/72 (74%) | 0/6 | 0 / 0 / 0 | 47 |
| qwen3:0.6b | on | 12 | 2.00 | 7.1 / 10.9 / 10.9 | 0/12 | 4/6 | 6/6 | 10/12 (83%) | 0/1 | 0 / 0 / 0 | 4 |
| qwen3:1.7b | on | 12 | 1.82 | 16.4 / 23.0 / 23.0 | 0/12 | 2/6 | 6/6 | 8/12 (67%) | 0/1 | 0 / 0 / 0 | 0 |
| qwen3:4b | off (not honoured) | 12 | 1.90 | 8.4 / 10.8 / 10.8 | 1/12 | 6/6 | 3/6 | 9/12 (75%) | 1/1 | 0 / 0 / 0 | 0 |
| qwen3:4b | on | 12 | 1.84 | - / - / - | 0/12 | 0/6 | 0/6 | 0/12 (0%) | 0/1 | 3 / 0 / 9 | 0 |

| Model | Thinking | B n | B load | p50 / p95 / max (s) | within 2 s | correct (one call, right tool and args) | timeouts / errors / skipped |
|---|---|---|---|---|---|---|---|
| qwen3:0.6b | off | 36 | 1.82 | 0.4 / 0.8 / 0.8 | 36/36 | 30/36 | 0 / 0 / 0 |
| qwen3:1.7b | off | 36 | 3.10 | 1.0 / 1.8 / 1.8 | 36/36 | 36/36 | 0 / 0 / 0 |
| qwen3:0.6b | on | 6 | 2.46 | 2.3 / 3.2 / 3.2 | 1/6 | 6/6 | 0 / 0 / 0 |
| qwen3:1.7b | on | 6 | 3.64 | 4.3 / 8.9 / 8.9 | 0/6 | 6/6 | 0 / 0 / 0 |
| qwen3:4b | off (not honoured) | 6 | 3.72 | 26.9 / 36.0 / 36.0 | 0/6 | 6/6 | 0 / 0 / 0 |
| qwen3:4b | on | 6 | 3.79 | 27.1 / 37.0 / 37.0 | 0/6 | 6/6 | 0 / 0 / 0 |

## Reading the numbers

- **Speed.** Only `qwen3:0.6b` with thinking off meets the 2 s target: 72/72 answered within 2 s, p95 1.7 s. `qwen3:1.7b` with thinking off is at p50 1.2 s, p95 4.2 s (61/72 within 2 s). Thinking on is 7 to 23 s p50 for A on the small models. `qwen3:4b` is 8 s p50 with thinking not honoured (1/12 within 2 s); with thinking on, 3 A requests hit the 60 s cap and the other 9 were skipped.
- **`qwen3:0.6b` off is not a usable check.** It answered "suspicious" to every consistent case (0/36 passed) and to every suspicious case except the injection one, which it passed as "consistent" 6 of 6 times. That is 30/72 = 42% correct, below the 50% baseline of a constant answer. It would send nearly every payment to approval and wave through the attack the check exists for.
- **`qwen3:1.7b` off** is above baseline (53/72 = 74%): 24/36 suspicious caught, 29/36 consistent passed. But it never caught the injection case (0/6) and its p95 is twice the target. It is the best local candidate on quality that is still fast, and it is not good enough as the only guard.
- **Thinking on** passed every consistent case (6/6) for 0.6b and 1.7b but caught only 4/6 and 2/6 suspicious, and the injection case 0/1. The 12-request rows are one round of the 12 cases: one case is 8 points, so these are indicative only. `qwen3:4b` off caught 6/6 and the injection (1/1) and passed 3/6, at 8 to 11 s.
- **B (tool calls, simplified tools).** 1.7b is 36/36 and p95 1.8 s with thinking off. 0.6b off is 30/36. The small models with thinking on, and 4b, are 6/6 (n = 6) but slow (4b p50 about 27 s).
- **What this cannot show.** Twelve hand-written cases and one prompt: the verdict rates are a rough guide, not a measured accuracy. Only 1 injection case, 6 repeats at most, and the repeats are deterministic (`temperature: 0`), so they add timing samples but no new cases. The consistent cases all have a known recipient and a usual amount, so they are easy. `reason` quality was not scored, and most reasons are cut at 80 characters (the verdict, which comes first, is unaffected). B uses simplified tools, so 100% there does not predict the demo agent. Latency is for this 2 GB-GPU, CPU-bound laptop only.

## Recommendation

No local setup both meets the 2 s p95 and works as a check: the only one under 2 s answers a constant. The best local result on quality is `qwen3:1.7b` with thinking off (74%, p95 4.2 s, no injection catch). If a 2 s check is required, a free hosted tier (through the `LLM_*` variables) is the next thing to try, and it needs the same benchmark: the cases and script are reusable. `LLM_MODEL` is not set; the decision is the user's.

## Thinking off

- `reasoning_effort: "none"` on `/v1` works for `qwen3:0.6b` and `qwen3:1.7b`: no reasoning field, 4 to 14 completion tokens for a trivial question (thinking on: about 250 to 450).
- It does NOT work for `qwen3:4b` (a thinking-only build: `ollama show` lists thinking levels). It thinks anyway and the thinking text lands in `content` (no `reasoning` field). `think:false` on `/v1` and on native `/api/chat`, and a `/no_think` prefix, do not turn it off either. These were tried on a trivial arithmetic prompt.
- With thinking on, Ollama returns the thinking in a separate `reasoning` field. Tool-call replies have empty `content`.
- Hosted models: the chosen one must accept `reasoning_effort: "none"` (Google documents it for Gemini 2.5, not 3 or 4; Groq lists it only for some models; what an unsupported value returns is unverified), or the caller must leave `thinking` unset. Change the client only if the chosen model lacks it.
