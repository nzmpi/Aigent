# Dashboard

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

1. Set up and start the [demo](demo.md#demo-agent) (`demo-setup`, then `demo-server`). Start the Dashboard with the `usdc` address that `demo-setup` printed: `cd Dashboard && VITE_USDC_ADDRESS=0x… npm run dev`.
2. In the wallet, add a network: RPC `http://127.0.0.1:8545`, chain id `31337`, currency ETH.
3. Import anvil's account 1 (`0x7099...79C8`), the demo owner. `docker compose logs anvil` prints its private key.
4. Ask for a payment over the cap: `npm run demo-agent -- "Pay 150 USDC to 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC for dataset storage."`. You have 15 minutes to approve it. If it expires, ask again.
5. Open the page, connect, compare the recipient and the amount with what the wallet shows, and sign. The card goes from "Approved" to "Confirmed".

After a fresh anvil, reset the test account's activity in the wallet, or its transactions use an old nonce.


