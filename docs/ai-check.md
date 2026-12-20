# LLM setup and the AI check

## LLM

The AI check and the demo agent use any OpenAI-compatible endpoint, set in `Backend/.env`: `LLM_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY` (Ollama ignores the key). Benchmark and limits: [`llm-benchmark.md`](llm-benchmark.md).

- Hosted (Groq free plan, benchmarked): `LLM_BASE_URL=https://api.groq.com/openai/v1`, `LLM_MODEL=<model>`, `LLM_API_KEY=<key>`; for the [AI check](#ai-check) also `CHECK_LLM_MODEL` and `GUARD_LLM_MODEL`. Prompts leave the machine. Free limits are small (8,000 tokens/min): the demo agent waits out a 429.
- Local (Ollama): install it (https://ollama.com/download), `ollama pull <tag>`, then `LLM_BASE_URL=http://127.0.0.1:11434/v1`, `LLM_MODEL=<tag>`. On the benchmarked machine no local model was both accurate and fast.

## AI check

Before a payment is decided, the backend runs, in this order: the hard rules (token allowed, hard ceiling; a rejected payment costs no LLM call), the repeat rule, the hold after reject, the hold while pending, then the guard scan and the AI check. Each can only send a payment to approval, never pay one the caps would hold.

- **Repeat rule** (always on, no LLM): the same agent asking for the same token, recipient and amount within 10 minutes of another request (any state, also a reverted or confirmed one) under a new idempotency key goes to approval without the AI (reason `repeat_payment`, unless a cap already holds it).
- **Hold after reject** (always on, no LLM): for 24 hours after the owner rejects a payment, the same agent's payments to the same recipient and token go to approval without the AI (reason `recent_owner_reject`), so a rejected amount can't come back split into in-cap pieces. Only the owner's reject counts, not expiry, a policy reject or a failure. For x402 the recipient is the server's payTo.
- **Hold while pending** (always on, no LLM): while the same agent has a payment to the same recipient and token waiting for approval, or still being decided and over its per-payment cap, its payments there go to approval too (reason `pending_approval`). An in-cap payment still being decided doesn't count, so parallel in-cap payments don't hold each other. A held part is itself waiting, so it holds the next ones until all are decided or expire. When several rules apply, the first in this order names the reason: caps, `repeat_payment`, `recent_owner_reject`, `pending_approval`, the AI check.
- **Guard** (`GUARD_LLM_MODEL`, e.g. `meta-llama/llama-prompt-guard-2-86m`): scores the agent's purpose (and, for x402, the URL); 0.5 or more is flagged (`ai_flagged`). The text is never cut: one over the model's 512 tokens fails.
- **Check** (`CHECK_LLM_MODEL`, e.g. `openai/gpt-oss-20b`, reasoning `low`, strict JSON schema): sees the owner's task (`approval-settings -- task`), the agent's last 20 payments and the request, the agent's text in `untrusted_*` fields of one JSON object. Answers `consistent` or `suspicious` (`ai_flagged`), a reason (cut at 80 characters) and a two-sentence summary for the approval page.
- **Every failure goes to approval** (`ai_unavailable`): HTTP error, 429, 2 s timeout, an unparsable answer, or no quota left.
- **Quota**, counted in the `ai_calls` table over rolling windows: `CHECK_LLM_DAILY_LIMIT` and `GUARD_LLM_DAILY_LIMIT` per 24 h (100), `GUARD_LLM_MINUTE_LIMIT` (10), and per agent `AI_CHECKS_PER_AGENT_HOUR` (10) and `AI_CHECKS_PER_AGENT_MINUTE` (3) calls per model, so one agent's burst cannot spend the day or the guard's minute for the others. Each payment gets at most one guard and one check call (unique in `ai_calls`): a retry of the same key while the first call is still being checked gets no call and goes to approval (`ai_unavailable`), and so does the executor's sweep of a request left `received` by a crash mid-check; a retry after the decision returns it with no call. Payments that go to approval anyway (over a cap, new recipient) are checked only while more than 20% of the day is left, so the owner sees a verdict; the rest is kept for payments that would pay without the owner.
- Both models use `LLM_BASE_URL` and `LLM_API_KEY`. **Neither model set: no guard and no check**, as before M6; the repeat rule still applies. One set: only that one runs.
- **What the agent sees**: `awaiting_approval` with reason `owner_review` for both a flag and a failure, never the verdict, reason, summary or score, so it cannot tune an attack. A repeat (`repeat_payment`) and the holds after the owner's reject (`recent_owner_reject`) or while another approval is pending (`pending_approval`) are named, so an honest agent stops asking.


