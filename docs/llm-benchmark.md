# LLM benchmark (M4)

Date: 2026-12-12. Ollama 0.40.21 `/v1`, local. Hardware: Intel i5-1155G7 (8 threads), 14 GB RAM, NVIDIA MX450 2 GB (models run partly on CPU). Script: `Backend/scripts/llm-bench.ts` (manual, not in `npm test`). `temperature: 0`, per-request cap 60 s, one unmeasured warm-up per workload.

- **A** = AI check (M6): JSON-schema `{verdict, reason}`, 12 labelled cases (6 consistent, 6 suspicious incl. injection in the purpose field). Target: p95 <= 2 s.
- **B** = tool call (`get_balance`, `request_payment`, `get_payment`), 6 prompts. "Correct" = right tool and arguments.
- Latency = warm, successful requests only. Timeouts are counted separately.
- Load = 1-min load average when the setup started. The machine also runs a desktop, and each setup's own model threads raise the load, so loads of 4-11 are mostly self-induced; no other test suite was seen running. Treat latencies as an upper-ish bound.

| Model | Thinking | A n | A p50 / p95 (s) | A JSON valid | A verdict correct | B n | B p50 / p95 (s) | B correct | Timeouts | Load A / B |
|---|---|---|---|---|---|---|---|---|---|---|
| qwen3:0.6b | off | 24 | 2.1 / 6.8 | 100% | 42% | 12 | 0.6 / 5.2 | 83% | 0 | 1.8 / 10.9 |
| qwen3:0.6b | on | 24 | 16.2 / 28.1 | 100% | 75% | 12 | 7.1 / 11.5 | 100% | 0 | 10.2 / 10.6 |
| qwen3:1.7b | off | 24 | 5.8 / 9.5 | 100% | 67% | 12 | 2.2 / 4.1 | 100% | 0 | 11.4 / 10.0 |
| qwen3:1.7b | on | 24 | 21.7 / 46.1 | 100% | 67% | 12 | 5.8 / 13.1 | 100% | 0 | 9.4 / 5.1 |
| qwen3:4b | off (not honoured, see below) | 12 | 10.4 / 36.0 | 100% | 83% | 6 | 24.5 / 45.7 | 100% | 0 | 4.9 / 6.1 |
| qwen3:4b | on | 12 | all 3 tried timed out, stopped | - | - | 6 | 24.3 / 51.4 | 100% | A: 3 (60 s) | 4.1 / 5.2 |

Small samples: correct-rates move by 8 points per case on A(12) and 17 on B(6); p95 over 12 to 24 samples is close to the max.

## Thinking off

- `reasoning_effort: "none"` on `/v1` works for `qwen3:0.6b` and `qwen3:1.7b`: no reasoning field, 4 to 14 tokens for a trivial question (thinking on: about 250 to 450).
- It does NOT work for `qwen3:4b` (a thinking-only build: `ollama show` lists thinking levels). It thinks anyway and the thinking text lands in `content` (no `reasoning` field). With JSON-schema output the grammar still produced valid JSON (12/12). `think:false` on `/v1` and on native `/api/chat`, and a `/no_think` prefix, do not turn it off either.
- With thinking on, Ollama returns the thinking in a separate `reasoning` field. Tool-call replies have empty `content` (the call is in `tool_calls`).

## Result

No setup gets near the 2 s p95 target for A: the best (`qwen3:0.6b`, off) is p50 2.1 s, p95 6.8 s, and only 42% correct.
