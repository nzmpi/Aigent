# APIs: MCP, approvals, dashboard

## MCP server

The backend serves MCP (Streamable HTTP, stateless) at `POST http://127.0.0.1:3000/mcp`, with `Authorization: Bearer <agent key>`. Create an agent and its key (printed once; a new key replaces the old one): `cd Backend && npm run agent-key -- <agentId 0x+64hex> <name> <owner address>`.
Revoke a key: `npm run agent-key -- --revoke <agentId>`. Limits: `MCP_RATE_LIMIT_PER_MINUTE` (120) per agent and `MCP_IP_RATE_LIMIT_PER_MINUTE` (6000) per IP.

## Approvals API

For the dashboard, under `http://127.0.0.1:3000/api/approvals`. No login: approving needs the owner's signature. `Host` and `Origin` must be localhost, and browser calls from another port or site are refused (`Sec-Fetch-Site`), so the dashboard goes through its dev-server proxy.

With no login, any program on the same machine, including an agent with shell or HTTP access, can read all approvals and payments, including why the AI check held a payment (the MCP tools hide that from the agent). It can also reject approvals, which starts the 24 h hold for that recipient and token. It cannot approve: that needs the owner's signature.

| Call | Result |
|---|---|
| `GET /` | `approvals[]` waiting for the owner, next to expire first |
| `GET /:id` | one request, plus `simulation` (current balance before and after, or the revert), `equal_payments` (same account, token, recipient and amount: still open, or changed in the last 24 h; at most 4; `payable_until` is set when it reverted but its signature still pays) and `typed_data` for `eth_signTypedData_v4` |
| `POST /:id/approve` `{"signature":"0x.."}` | `queued`; errors: `bad_signature` 400, `expired`, `not_pending`, `simulation_failed` 409 |
| `POST /:id/reject` | `rejected` |

`untrusted_purpose` is the agent's own text: show it as plain text only. For an [x402](x402.md) payment, `recipient` is the agent's payer wallet and `x402_pay_to` the server it then pays (`x402_pay_to_allowlisted`); `untrusted_x402_url` is the agent's text. `ai_verdict` (`consistent`, `suspicious` or null when no check ran or it failed), `untrusted_ai_reason` and `untrusted_ai_summary` come from the [AI check](ai-check.md): model output fed by the agent's text, so plain text only too. `reason` can also be `ai_flagged`, `ai_unavailable`, `repeat_payment`, `recent_owner_reject` or `pending_approval`.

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


