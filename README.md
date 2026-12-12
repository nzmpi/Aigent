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

cd ../Dashboard && cp .env.example .env && npm ci
npm run dev                             # http://127.0.0.1:5173

cd ../Foundry && forge build && forge test
```

Stop: `docker compose down` (add `-v` to wipe the DB).

`.env` files stay local. Never commit them.

## MCP server

The backend serves MCP (Streamable HTTP, stateless) at `POST http://127.0.0.1:3000/mcp`, with `Authorization: Bearer <agent key>`. Create an agent and its key (printed once; a new key replaces the old one): `cd Backend && npm run agent-key -- <agentId 0x+64hex> <name> <owner address>`.
Revoke a key by clearing it: `update agents set api_key_hash = null where agent_id = '<agentId>';`. Limit: `MCP_RATE_LIMIT_PER_MINUTE` per IP.

## Deploy to local anvil

After `docker compose up -d`. Keys are anvil's public default dev accounts (see `docker compose logs anvil`); never use real keys.

```sh
cd Foundry && cp .env.example .env     # fill DEPLOYER_PRIVATE_KEY (anvil #0), OWNER_PRIVATE_KEY (#1), DEMO_MNEMONIC
set -a; source .env; set +a
forge script script/Deploy.s.sol     --rpc-url $RPC_URL --broadcast   # MockUSDC + factory
forge script script/DemoAgents.s.sol --rpc-url $RPC_URL --broadcast   # N demo agents
```

Output (gitignored, read by the backend later): `Foundry/deployments/anvil.json` (`chainId`, `usdc`, `factory`) and `Foundry/deployments/demo-agents.json` (`owner`, `nonce`, `accounts[]`, `agentIds[]`, `sessionKeys[]`). Each agent gets USDC and ETH, policies for USDC and ETH, two allowlisted recipients (mnemonic indices 2, 3) and a session key (index 10+i). Tunables (`N_AGENTS`, caps, funding, `AGENT_NONCE`) are listed in `Foundry/script/DemoAgents.s.sol`; bump `AGENT_NONCE` to deploy a fresh set on the same chain. A fresh anvil needs `Deploy` again.

## LLM (Ollama, not set up yet)

The AI check uses any OpenAI-compatible endpoint, set by `LLM_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY` in `Backend/.env`.

Local setup:

1. Install Ollama (https://ollama.com/download).
2. `ollama pull <small qwen3 tag>` (the M4 benchmark picks the tag).
3. Set `LLM_BASE_URL=http://127.0.0.1:11434/v1`, `LLM_MODEL=<tag>`. Ollama ignores the API key.
