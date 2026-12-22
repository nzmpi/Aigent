# Local demo: anvil deploy and demo agent

## Deploy to local anvil

After `docker compose up -d`. Keys are anvil's public default dev accounts (see `docker compose logs anvil`); never use real keys.

```sh
cd Foundry && cp .env.example .env     # fill DEPLOYER_PRIVATE_KEY (anvil #0), OWNER_PRIVATE_KEY (#1), DEMO_MNEMONIC
set -a; source .env; set +a
forge script script/Deploy.s.sol     --rpc-url $RPC_URL --broadcast   # MockUSDC + factory
forge script script/DemoAgents.s.sol --rpc-url $RPC_URL --broadcast   # N demo agents
```

Output (gitignored, read by the backend later): `Foundry/deployments/anvil.json` (`chainId`, `usdc`, `factory`) and `Foundry/deployments/demo-agents.json` (`owner`, `nonce`, `accounts[]`, `agentIds[]`, `sessionKeys[]`). Each agent gets USDC and ETH, policies for USDC and ETH, two allowlisted recipients (mnemonic indices 2, 3) and a session key (index 10+i). Tunables (`N_AGENTS`, caps, funding, `AGENT_NONCE`) are listed in `Foundry/script/DemoAgents.s.sol`; bump `AGENT_NONCE` to deploy a fresh set on the same chain. A fresh anvil needs `Deploy` again.

The factory's `deploy` is open to anyone, so a stranger can add empty accounts tied to an agent. No money is at risk: a call without `account` skips accounts with no policy, which only the owner can set. It fails with "several accounts" only while none, or more than one, has a policy.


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

`demo-setup` uses anvil's public test mnemonic and writes the secrets it generates (agent API key, key-store password) to `Backend/.demo.env` (gitignored, mode 600); it needs an empty database, so a second run starts with `docker compose down -v` (plain `docker compose down` wipes anvil but keeps the database). Allowlisted recipients: `0x3C44...93BC` and `0x90F7...b906`. A payment over 100 USDC ends in `awaiting_approval` and the agent reports it (see [Approvals API](api.md#approvals-api)). Amounts are in smallest units: 25 USDC is 25000000.



