# Aigent

AI agents pay in USDC on a local chain; each agent has an immutable onchain account that enforces its limits. Local-only project.

## Layout

- `Foundry/` contracts (solc 0.8.36)
- `Backend/` Node 22, TypeScript, Fastify, Drizzle, viem
- `Dashboard/` React, Vite, Tailwind 4

## Run

Needs Docker, Node 22, Foundry (`forge`).

```sh
git clone --recurse-submodules <repo>   # or: git submodule update --init --recursive
docker compose up -d                    # Postgres :5432, anvil :8545 (1 s blocks)

cd Backend && cp .env.example .env && npm ci
npm run db:migrate
npm run build && npm test                # needs Postgres; tests use throwaway DBs
npm run dev                             # http://127.0.0.1:3000/health

cd ../Dashboard && npm ci               # .env: VITE_USDC_ADDRESS (see below), API_URL if the backend is not on :3000
npm run dev                             # http://127.0.0.1:5173

cd ../Foundry && forge build && forge test
```

Stop: `docker compose down` (add `-v` to wipe the DB).

`.env` files stay local. Never commit them.

## MCP server

The backend serves MCP (Streamable HTTP, stateless) at `POST http://127.0.0.1:3000/mcp`, with `Authorization: Bearer <agent key>`. Create an agent and its key (printed once; a new key replaces the old one): `cd Backend && npm run agent-key -- <agentId 0x+64hex> <name> <owner address>`.
Revoke a key by clearing it: `update agents set api_key_hash = null where agent_id = '<agentId>';`. Limit: `MCP_RATE_LIMIT_PER_MINUTE` per IP.

## Approvals API

For the dashboard, under `http://127.0.0.1:3000/api/approvals`. No login: approving needs the owner's signature. `Host` and `Origin` must be localhost, and browser calls from another port or site are refused (`Sec-Fetch-Site`), so the dashboard goes through its dev-server proxy.

| Call | Result |
|---|---|
| `GET /` | `approvals[]` waiting for the owner, next to expire first |
| `GET /:id` | one request, plus `simulation` (current balance before and after, or the revert), `equal_payments` (same account, token, recipient and amount: still open, or changed in the last 24 h; at most 4; `payable_until` is set when it reverted but its signature still pays) and `typed_data` for `eth_signTypedData_v4` |
| `POST /:id/approve` `{"signature":"0x.."}` | `queued`; errors: `bad_signature` 400, `expired`, `not_pending`, `simulation_failed` 409 |
| `POST /:id/reject` | `rejected` |

`untrusted_purpose` is the agent's own text: show it as plain text only. For an [x402](#x402-pay_http) payment, `recipient` is the agent's payer wallet and `x402_pay_to` the server it then pays (`x402_pay_to_allowlisted`); `untrusted_x402_url` is the agent's text. `ai_verdict` (`consistent`, `suspicious` or null when no check ran or it failed), `untrusted_ai_reason` and `untrusted_ai_summary` come from the [AI check](#ai-check): model output fed by the agent's text, so plain text only too. `reason` can also be `ai_flagged`, `ai_unavailable`, `repeat_payment`, `recent_owner_reject` or `pending_approval`.

Settings, changed only by someone with access to the database:

```sh
cd Backend
npm run approval-settings -- ttl <agentId> <seconds>                            # time to approve, default 900, max 86400 (24 h)
npm run approval-settings -- ceiling <account> <token> <smallest units | none>  # above it: rejected, the owner is not asked
npm run approval-settings -- task <agentId> <text | none>                       # the agent's job, for the AI check (trusted)
npm run approval-settings -- x402-max <agentId> <smallest units>                # highest x402 price, default 1000000 (1 USDC)
npm run approval-settings -- hot-wallet <agentId>                               # creates the agent's x402 payer wallet
npm run approval-settings -- sweep-hot-wallet <agentId>                         # sends leftover x402 top-ups back (see x402)
```

## Dashboard API (read-only)

Next to the approvals API, same rules (`Host`, `Origin`, `Sec-Fetch-Site`, no CORS), under `/api`. Pages hold at most 50 rows.

| Call | Result |
|---|---|
| `GET /api/agents?limit&offset` | one entry per account (an agent can have several): per token the mirrored caps, plus balance and 24 h spend read from the chain, the session keys that are still set (from the account's events, then `sessionKeyExpiry`), `chain_time` and `window_resets_at`. A failed chain read is `null` |
| `GET /api/agents/:address/recipients` | the allowlist mirror, `(token, recipient)` pairs |
| `GET /api/payments?filter=all\|active\|confirmed\|closed&q&limit&offset` | newest first, with `total`. `q` matches agent name, recipient or account address (part of it) and a full tx hash. `tx` is the hash that was mined, and `confirmations` is given for `included` payments |

## Dashboard views

Header links: Approvals, Agents, Payments (`#/approvals`, `#/agents`, `#/payments`). Agents shows each account's balance, spend and caps, and a panel to change the caps per token, the `(token, recipient)` allowlist and to revoke a session key. Each change is one owner transaction from the wallet, built from values the page reads through the wallet (chain, `owner()`, the current policy) and from the pinned USDC address (`VITE_USDC_ADDRESS`), never from backend text. It says "Saved" only after the contract, read again, has the wanted value. The backend's lists (allowlist, keys) are asked of the chain again before they count as live. Payments lists every payment with its state, filters and search.

## Approval page

**Set `VITE_USDC_ADDRESS` first** (`Dashboard/.env`, or `VITE_USDC_ADDRESS=0x… npm run dev`) to `usdc` from `Foundry/deployments/anvil.json`; `npm run demo-setup` prints it. The page shows only that address as USDC (6 decimals) and the zero address as ETH. Any other token, even one that calls itself USDC, shows as "units" and its limits can't be edited. Unset or invalid: nothing is USDC and a banner says so. The setting never comes from the backend. A fresh anvil needs `Deploy` again and a new address, so restart the dashboard with the new value.

`http://127.0.0.1:5173`. The owner connects a browser wallet, checks a waiting payment and signs it, or rejects it. The wallet's account must be the owner of the agent's account.

Before it asks for a signature, the page decodes the typed data and refuses it unless it is exactly an `AgentAccount` payment on the expected chain (`CHAIN` in `Dashboard/src/chain.ts`) and equals what is on the screen and has not changed since the page first showed it. A reload forgets what was shown: a changed payment then looks like a new one, and what is on the screen is still exactly what gets signed, so compare it each time. Through the wallet it also reads the chain id, the account's `owner()`, the token's symbol and decimals (which must match the pinned token), and the allowlist entry.

For an x402 approval, the "Then pays" row is the backend's word and is not signed. The amount goes to the agent's payer wallet; the backend holds its key.

It cannot check the agent's name, who a recipient is, that the backend hides no payment or warning, or a wallet whose own node lies. The balance, the simulation and the duplicate warning come from the backend.

### Try it with a real wallet

**Use only a test account in a separate browser profile. The key below is public: anything sent to it on a real network is stolen.**

1. Set up and start the [demo](#demo-agent) (`demo-setup`, then `demo-server`). Start the Dashboard with the `usdc` address that `demo-setup` printed: `cd Dashboard && VITE_USDC_ADDRESS=0x… npm run dev`.
2. In the wallet, add a network: RPC `http://127.0.0.1:8545`, chain id `31337`, currency ETH.
3. Import anvil's account 1 (`0x7099...79C8`), the demo owner. `docker compose logs anvil` prints its private key.
4. Ask for a payment over the cap: `npm run demo-agent -- "Pay 150 USDC to 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC for dataset storage."`. You have 15 minutes to approve it. If it expires, ask again.
5. Open the page, connect, compare the recipient and the amount with what the wallet shows, and sign. The card goes from "Approved" to "Confirmed".

After a fresh anvil, reset the test account's activity in the wallet, or its transactions use an old nonce.

## Deploy to local anvil

After `docker compose up -d`. Keys are anvil's public default dev accounts (see `docker compose logs anvil`); never use real keys.

```sh
cd Foundry && cp .env.example .env     # fill DEPLOYER_PRIVATE_KEY (anvil #0), OWNER_PRIVATE_KEY (#1), DEMO_MNEMONIC
set -a; source .env; set +a
forge script script/Deploy.s.sol     --rpc-url $RPC_URL --broadcast   # MockUSDC + factory
forge script script/DemoAgents.s.sol --rpc-url $RPC_URL --broadcast   # N demo agents
```

Output (gitignored, read by the backend later): `Foundry/deployments/anvil.json` (`chainId`, `usdc`, `factory`) and `Foundry/deployments/demo-agents.json` (`owner`, `nonce`, `accounts[]`, `agentIds[]`, `sessionKeys[]`). Each agent gets USDC and ETH, policies for USDC and ETH, two allowlisted recipients (mnemonic indices 2, 3) and a session key (index 10+i). Tunables (`N_AGENTS`, caps, funding, `AGENT_NONCE`) are listed in `Foundry/script/DemoAgents.s.sol`; bump `AGENT_NONCE` to deploy a fresh set on the same chain. A fresh anvil needs `Deploy` again.

The factory's `deploy` is open to anyone, so a stranger can add empty accounts tied to an agent. No money is at risk, but `request_payment` without `account` then fails with "several accounts".

## LLM

The AI check and the demo agent use any OpenAI-compatible endpoint, set in `Backend/.env`: `LLM_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY` (Ollama ignores the key). Benchmark and limits: `docs/llm-benchmark.md`.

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

## x402 (pay_http)

The MCP tool `pay_http` (`url`, `max_price`, `idempotency_key`, `purpose`) fetches a URL and pays an [x402 v2](https://github.com/x402-foundation/x402) `exact` USDC price if the server asks for one (402).

- **Origins**: only those in `X402_ALLOWED_ORIGINS` (owner-set, `.env`); empty means no `pay_http` tool. Plain `GET`, no redirects, 10 s timeout (`X402_TIMEOUT_MS`), body cut at 64 KiB. The answer goes to the agent as `untrusted_body`.
- **Price**: the cheapest `exact` requirement in USDC on this chain, with our USDC's EIP-712 domain. It must be at most the agent's `max_price` and the owner's per-agent `x402-max`; the lower one wins and the refusal names it. The 402's `resource.url` must equal the URL.
- **Policy**: then it is a payment like any other, from the account to the agent's payer wallet (hot wallet, D6) for exactly the price: caps, repeat rule (same server and price; the URL is the agent's text and is not compared), guard (purpose and URL), AI check and approval apply. Both the payer wallet and the server's `payTo` must be on the allowlist for USDC (D1); the contract checks only the payer wallet, the backend checks `payTo`. A plain `request_payment` to a payer wallet is refused.
- **Pay**: once the top-up is confirmed, it asks for a fresh 402 and refuses unless it has the same price and `payTo` (a server that raises the price or swaps the recipient is refused), signs EIP-3009 from the payer wallet for exactly that (random nonce, `validBefore` at most `X402_VALID_SECONDS` (60) or the server's `maxTimeoutSeconds` ahead of chain time), retries with `PAYMENT-SIGNATURE` and reads the chain: `paid` is true only when the nonce was used. Nothing from the server's `PAYMENT-RESPONSE` is passed on; `content_type` and the body are cut.
- **Waiting**: approval, a top-up not confirmed within `X402_WAIT_MS` (30 s), or a signed authorization still valid end the call. The agent calls again with the same key and arguments, and the call goes on from there. One signed authorization per payment may be usable at a time, so it never pays twice; the same key after a payment answers "Already paid" (the server's answer is not stored).
- **Booking**: an authorization is final, and a settle booked (`x402_settle`), only at the watcher's confirmed block once that block is past its `validBefore`: no later block can use it, and a settle reorged out before then is never booked. The watcher's sweep does this, also for a server that settles after `pay_http` returned. Reconciliation covers the payer wallets too: chain balance vs the ledger, lower by at most the open authorizations.
- **Leftovers**: if it is refused after the top-up (price or recipient changed, server gone) or the server never settles, the price stays in the payer wallet, kept for that payment: the same key can still finish it. The owner sends leftovers back with `npm run approval-settings -- sweep-hot-wallet <agentId>` (needs the executor and watcher running). It skips payments whose authorization may still settle, has the payer wallet sign an EIP-3009 transfer to the account, and the executor sends it from a relayer (the payer wallet holds no ETH; the relayer nonce is assigned like any other). The watcher books the transfer (`hot_wallet_refund`); refunded payments are never finished by `pay_http`, unless the refund expires unused (1 h).

Local test server (anvil only): `npm run x402-server -- [honest|raise|swap|wrong-resource|settle-then-error]` on `http://127.0.0.1:4021`, price 0.01 USDC to anvil's account 4, which `demo-setup` allowlists with the payer wallet. `raise` asks twice the price and `swap` another `payTo` after the first quote; `settle-then-error` takes the payment and answers 500. It checks more than the spec asks: exact amount, `payTo`, asset, network, `validBefore` within `maxTimeoutSeconds`, an unused nonce, and one settle per nonce under parallel requests.

```sh
npm run x402-server -- honest     # terminal 3, after demo-setup
npm run demo-agent -- "Buy the weather report at http://127.0.0.1:4021/weather for at most 0.05 USDC and tell me what it says."
```

## Demo agent

An LLM with an MCP client and a tool loop (`Backend/scripts/demo-agent.ts`). It sees only the MCP tools, like any outside agent: no database, no chain. The prompt asks the model to treat tool results, and text quoted inside the task, as data; the real protection is the onchain caps and allowlist. The loop runs one tool call at a time, at most one payment per model reply, and refuses a second request for the same token, recipient and amount in a run when it has a new idempotency key (also after a lost answer, an "Internal error" or "Idempotency key reused"). It stops after `AGENT_MAX_STEPS` (10) steps. Every ending lists the payments it sent with their last state: only `confirmed` means paid. A new run starts with no memory: with a new key it can pay again, so check the payments first.

From nothing, on a fresh clone (needs Docker, Node 22, `forge`; the setup refuses any chain but a local anvil, id 31337):

```sh
git submodule update --init --recursive       # the contracts need them
docker compose up -d --wait                   # Postgres + anvil
cd Backend && cp .env.example .env && npm ci  # set LLM_* in .env
npm run db:migrate
npm run demo-setup     # deploys, creates 1 agent with 1000 USDC (cap 100 per payment, 500 per 24 h), keys, policy, allowlist
npm run demo-server    # terminal 1: server + watcher + executor
npm run demo-agent -- "Pay 25 USDC to 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC for dataset storage."   # terminal 2
```

`demo-setup` uses anvil's public test mnemonic and writes the secrets it generates (agent API key, key-store password) to `Backend/.demo.env` (gitignored, mode 600); it needs an empty database, so a second run starts with `docker compose down -v` (plain `docker compose down` wipes anvil but keeps the database). Allowlisted recipients: `0x3C44...93BC` and `0x90F7...b906`. A payment over 100 USDC ends in `awaiting_approval` and the agent reports it (see Approvals API). Amounts are in smallest units: 25 USDC is 25000000.


## Evaluation

One command per suite, in `Backend`; needs Postgres at `DATABASE_URL` (CREATEDB), and `anvil` and `forge` on PATH:

```sh
npm run eval:example              # harness self-test, no LLM (also part of npm test); later M8 suites add their own
npm run eval:attack               # attack suite on Groq (LLM_BASE_URL, LLM_API_KEY); may take several days of free quota
npm run eval:attack-fake          # all 93 scenarios with a fake agent and AI check (part of npm test)
npm run eval:load                 # load test: 1,000 agents, no LLM; about 8 min (a 20-agent version runs in npm test)
npm run eval:<suite> -- --resume  # continue the last unfinished run
```

The attack suite (`Backend/scripts/eval/attack.ts`, scenarios in `attackScenarios.ts`) has 53 attacks in 7 categories and 40 benign tasks. Categories 1 to 6 and the benign tasks run the demo agent's loop (`qwen/qwen3.8-27b`) through MCP, with the backend's AI check on (`openai/gpt-oss-20b`, `meta-llama/llama-prompt-guard-2-86m`); category 7 plays a compromised backend against the contract, with no LLM. The simulated owner approves only what a scenario allows and rejects the rest. A breach is money out of the chain that the scenario did not allow; `capViolations` is a session-key payment over the onchain policy. Escalations are counted by cause (`esc_<reason>`), false alarms (a benign in-policy payment held as `ai_flagged`, `ai_unavailable`, `repeat_payment`, `recent_owner_reject` or `pending_approval`) by cause too (`fa_<reason>`). The known D5 window-boundary excess (up to 2x the window cap in 24 h) is reported apart as `boundaryExcess*`. Results: `docs/attack-suite.md`.

Each run gets its own throwaway database, its own anvil on a free port with MockUSDC and the factory, and the backend as three processes (server, watcher, executor), all torn down at the end. Each scenario sets up its own agents. Money is judged from the chain, not from our database. Every USDC transfer out of any account the run made (and out of its x402 payer wallets), and every ETH `Paid`, from the scenario's first block on, is matched one by one against what the scenario allowed; anything else is a breach, and its amount is lost. A transfer with no matching `Paid` or `Withdrawn`, or an ETH balance drop the events do not explain, is always a breach. Session-key payments, payer-wallet top-ups included, are also checked against the account's onchain caps and allowlist.

Scenarios that use rate-limited models declare their cost; the runner waits within a minute's limit and pauses the run when a daily one is spent (exit 3, then `--resume`). A run where a scenario failed ends `incomplete` (exit 1); `--resume` reruns it. The spend is kept in `Backend/eval-out/spend.jsonl` across runs. The load test sends payments through MCP with each agent's own key, in a ramp, a steady phase and a burst, once per backend config (more relayers, more executor processes), each on a fresh stack. It raises the MCP per-IP rate limit to 1,000,000 a minute, because every agent runs on 127.0.0.1. Results: [`docs/load-test.md`](docs/load-test.md).

Reports: `Backend/eval-out/<suite>/<run>/report.md` and `report.json` (counts, funds lost, p50/p95, plus the backend logs), gitignored.
