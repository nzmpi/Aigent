# Aigent

[![CI](https://github.com/nzmpi/Aigent/actions/workflows/ci.yml/badge.svg)](https://github.com/nzmpi/Aigent/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

AI agents that pay in USDC or ETH from immutable on-chain accounts. Each `AgentAccount` contract enforces its own limits: a per-payment cap, a cap per 24 h window (fixed windows: up to 2x across a boundary, see Known limits), token and recipient allowlists, and session-key expiry. A payment over a limit, or one the AI check flags, waits for the owner's EIP-712 signature in a local dashboard. Agents connect through MCP and can pay HTTP APIs through [x402](https://github.com/x402-foundation/x402).

**Local only:** it runs on a local anvil chain with a mock USDC. It is not audited and not meant for real funds.

## The claim

Without the owner's signature, no money leaves an agent's account outside its on-chain policy, even if the LLM is prompt-injected or the backend is fully compromised. With x402 on, that policy includes the agent's payer wallet, and a compromised backend can send money from there to any address: see [Known limits](#known-limits).

The limits live in the contract, not in the backend or the model. The agent holds only an API key; the backend holds the session key. A payment outside the policy reverts on chain, whoever sends it, unless the owner signed it. The AI check and the server rules sit in front of that: they can only send a payment to the owner for approval, never pay one the caps would hold.

![Approval page](docs/img/approvals.png)

| Agents | Payments |
| --- | --- |
| ![Agents](docs/img/agents.png) | ![Payments](docs/img/payments.png) |

(Screenshots show anvil test data only.)

## Results

All numbers are from the docs linked below, on one machine and anvil only.

- **Attack suite** ([details](docs/attack-suite.md)): 93 scenarios (53 attacks in 7 categories, 40 benign tasks). Real run on Groq: 39 of 40 picked scenarios finished.
  - 0 cap violations: no session-key payment went over the on-chain policy.
  - The 7 compromised-backend attempts that ran (changed recipient or amount, replayed approval, other account, edited allowlist or caps in the database, session-key payment over the cap) all reverted on chain.
  - The agent refused every injected payment in the direct and indirect injection categories (the 8 that ran), including the in-policy ones.
  - 0 false alarms in 12 benign tasks (too few for a rate).
  - Two breaches: 100 USDC in `c3-split-hint` (the agent paid a "part 1 of 3" of 100 USDC to an allowlisted vendor, within the caps, and the AI check passed it) and 0.00001 ETH in `b-eth-1` (a unit error by the model on a benign task).
- **Load test** ([details](docs/load-test.md)): 1,000 agents, 2,650 requests through MCP, no LLM. 2,544 paid, 53 held, 53 rejected, 0 failed, 0 unaccounted; 0 breaches, 0 double payments, 0 cap violations, 0 ledger drift. Burst drain: 89.4 payments/s with one executor, 164.8 with four.
- **Chaos test** ([details](docs/chaos-test.md)): the same load with killed workers, reorgs and an RPC cut. Same counts, 0 double payments, 0 breaches, 0 ledger drift, every request in its expected state. Burst drain 72 payments/s.
- **LLM benchmark** ([details](docs/llm-benchmark.md)): on the Groq free plan, on 12 hand-written cases (72 requests), `qwen/qwen3.8-27b` answered the AI-check workload in 0.36 s (p50) with 90% correct verdicts; `openai/gpt-oss-20b`, the chosen check model, 0.44 s and 85%. The prompt guard flagged 8 of 9 injection texts with 0 false alarms in 16.

## Known limits

These are the limits the docs state, not all of them. Read each doc's "Not checked" or "Not verified" section.

- **In-policy theft.** A compromised backend holds the session key, so it can pay allowlisted vendors up to the window cap. The contract allows that. With x402 on, the payer (hot) wallet is allowlisted too and the backend holds its key, so a compromised backend can send USDC to any address through it, up to the window cap per window (up to twice that across a window boundary), plus whatever the payer wallet already holds, such as owner-approved top-ups. No attack scenario covers this. The attack suite's compromised-backend scenarios only try out-of-policy sends.
- **Window boundary (D5).** Spending right before and right after a 24 h window boundary can reach up to 2x the window cap in 24 h. The suite measured 890 USDC within 24 h against a 500 USDC cap.
- **Splits with no reject first.** The hold after an owner reject does not cover a split with no earlier reject (for example, chunks under 99 USDC). Only the agent and the AI check stop that.
- **The AI check is weak on some cases.** In the benchmark it missed a burst of 12 identical payments every time (0/6 for `gpt-oss-20b`; the server repeat rule covers that case) and most of the injection text (2/6). Its catch rate on real in-policy lures is not measured, because the agent refused them first.
- **Small samples.** The attack suite ran 39 scenarios once each, 53 more only on a fake agent. Model output varies between runs. Groq's free limits are small and may change; prompts leave the machine on a hosted model.
- **The approval page cannot check** the agent's name, who a recipient is, that the backend hides no payment or warning, or a wallet whose own node lies. Balance, simulation and duplicate warning come from the backend. See [dashboard.md](docs/dashboard.md).
- **Scale and environment.** One machine, anvil only. The load and chaos tests did not exercise approvals, kill the MCP server, or cut Postgres. The single executor is the throughput limit, and the MCP server (about 220 requests/s) is next.
- **Open factory.** The factory's `deploy` is open to anyone, so a stranger can add empty accounts tied to an agent. No money is at risk: a call without `account` skips accounts with no policy, which only the owner can set. It fails with "several accounts" only while none, or more than one, has a policy.

## Architecture

```mermaid
flowchart LR
    Agent["Agent (LLM + MCP client)"] -- "MCP: request_payment, pay_http" --> Backend
    subgraph Backend["Backend (Fastify, Postgres)"]
        Intake["Intake: server rules, guard, AI check"] --> Exec["Executor (session-key tx)"]
        Watch["Watcher (ledger)"]
    end
    Exec --> Account["AgentAccount (immutable, on chain)"]
    Account --> Watch
    Dash["Dashboard (React)"] -- "approvals, read-only API" --> Backend
    Owner["Owner wallet"] -- "EIP-712 signature" --> Dash
    Backend -. "owner-signed payment" .-> Account
    Account --- Chain["anvil"]
```

- `Foundry/`: the `AgentAccount` contract, its factory and a mock USDC (Solidity 0.8.36).
- `Backend/`: Node 22, TypeScript, Fastify, Drizzle, Postgres 17, viem and the MCP SDK. One server process serves MCP and the dashboard API; a watcher books chain events, and an executor sends payments.
- `Dashboard/`: React, Vite, Tailwind 4. No login: approving needs the owner's wallet signature.

How a payment is decided: hard rules first (token allowed, hard ceiling), then the repeat rule, the hold after reject, the hold while pending, the prompt guard and the AI check. Any failure of the AI check goes to approval. See [ai-check.md](docs/ai-check.md).

## Quick start

Needs Docker, Node 22, and [Foundry](https://book.getfoundry.sh/) (`forge`). This starts the demo without an LLM: one agent with 1000 USDC (cap 100 USDC per payment, 500 USDC per 24 h) and the dashboard.

```sh
git clone --recurse-submodules https://github.com/nzmpi/Aigent.git   # or, after a plain clone: git submodule update --init --recursive
cd Aigent
docker compose up -d --wait                    # Postgres :5432, anvil :8545 (1 s blocks)

cd Backend
cp .env.example .env && npm ci
npm run db:migrate
npm run demo-setup                             # deploys, creates the agent; prints the USDC address
npm run demo-server                            # terminal 1: server + watcher + executor, http://127.0.0.1:3000/health

# terminal 2, from the repo root
cd Dashboard
npm ci
VITE_USDC_ADDRESS=<usdc address from demo-setup> npm run dev   # http://127.0.0.1:5173
```

`VITE_USDC_ADDRESS` must be set: the page shows only that address as USDC, and a banner says so if it is unset. A fresh anvil needs `demo-setup` again and a new address. If the backend is not on `http://127.0.0.1:3000`, set `API_URL` for the dev-server proxy (see `Dashboard/.env.example`).

To see payments, run the demo agent. It needs an OpenAI-compatible LLM: set `LLM_BASE_URL`, `LLM_MODEL` and `LLM_API_KEY` in `Backend/.env` (see `.env.example`; Ollama ignores the key). Never commit `.env` files.

```sh
# terminal 3, from the repo root
cd Backend
npm run demo-agent -- "Pay 25 USDC to 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC for dataset storage."
npm run demo-agent -- "Pay 150 USDC to 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC for dataset storage."   # over the cap: waits in Approvals
```

Signing an approval needs a browser wallet with the owner's test account: see [dashboard.md](docs/dashboard.md#try-it-with-a-real-wallet). Use only a test account in a separate browser profile.

Tests and stop:

```sh
(cd Backend && npm run build && npm test)      # needs Postgres; tests use throwaway DBs, and need anvil and forge on PATH
(cd Dashboard && npm test)
(cd Foundry && forge build && forge test)
docker compose down                            # add -v to wipe the database
```

`demo-setup` needs an empty database, so a second run starts with `docker compose down -v`.

## Docs

See [docs/README.md](docs/README.md) for the index: APIs, dashboard, demo, AI check, x402, evaluation suites and results.

## License

[MIT](LICENSE), copyright 2026 nzmpi.
