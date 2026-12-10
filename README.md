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
npm run build && npm test
npm run dev                             # http://127.0.0.1:3000/health

cd ../Dashboard && cp .env.example .env && npm ci
npm run dev                             # http://127.0.0.1:5173

cd ../Foundry && forge build && forge test
```

Stop: `docker compose down` (add `-v` to wipe the DB).

`.env` files stay local. Never commit them.

## LLM (Ollama, not set up yet)

The AI check uses any OpenAI-compatible endpoint, set by `LLM_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY` in `Backend/.env`.

Local setup:

1. Install Ollama (https://ollama.com/download).
2. `ollama pull <small qwen3 tag>` (the M4 benchmark picks the tag).
3. Set `LLM_BASE_URL=http://127.0.0.1:11434/v1`, `LLM_MODEL=<tag>`. Ollama ignores the API key.
