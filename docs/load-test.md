# Load test (M8)

`npm run eval:load` in `Backend` (about 8 minutes). A 20-agent version (`load-small`, about 20 s) runs in `npm test` and fails it unless every check below holds.

- 1,000 agents on anvil (0.25 s blocks, 3 confirmations). Each agent has its own account, API key and MCP session, and calls `request_payment` over the real MCP path.
- **No LLM.** The backend runs without the AI check (no `CHECK_LLM_MODEL` or `GUARD_LLM_MODEL`), so these numbers leave out the AI check's latency and quota.
- **Rate limits.** `MCP_RATE_LIMIT_PER_MINUTE` (per agent, default 120) and `MCP_IP_RATE_LIMIT_PER_MINUTE` (per IP, default 6,000) are raised to 1,000,000 for the run. All agents share one IP (127.0.0.1), and the peak load was about 4,000 `/mcp` requests in 60 s (session setup plus tool calls); the per-IP default is set above that. The results below are from before the limit was split in two: then the one limit was per IP.
- Each config runs on a fresh stack: its own database, anvil and backend processes.

## Load shape

| Phase | Shape | Requests |
| --- | --- | --- |
| Ramp | 0 to 30 requests/s over 30 s | 450 |
| Steady | 20 requests/s for 60 s | 1,200 |
| Burst | one request from each of the 1,000 agents, at once | 1,000 |

Why these sizes:
- The ramp and the steady phase stay below what one executor drains (about 90/s), so they show the latency of a stack that keeps up.
- The burst fills the queue, so it shows the drain rate, which is the throughput limit.
- One config takes about 2.5 minutes with setup.

Mix of requests:
- 2% are over the 100 USDC per-payment cap, and must be held for approval.
- 2% are in ETH, which the agents may not use, and must be rejected.
- The rest are in-cap USDC payments, and must be paid.
- Every amount is different, so the repeat rule (D29) holds none of them.

The chaos test reuses this shape. `prepare`, `drive` (with a hook at each phase start) and `settle` are exported from `Backend/scripts/eval/load.ts`, and the env can run several executor processes.

## Setup at scale

Setup makes 5,000 owner transactions for 1,000 agents: deploy, mint, policies, recipients and session key.
- Database rows go in with one insert. Keys and predicted addresses are made 100 at a time.
- Transactions are signed locally with the harness's own nonce counter.
- They are sent in waves, each holding at most one block's gas (counted by gas limit). Before waves were added, one 20-agent setup lost transactions: the sender's nonce stopped at 56 of 100. The cause is not confirmed: a plain over-full queue (100 and 300 transactions, full blocks) did not reproduce it on anvil 1.5.1. The waves cost little, and a lost transaction still fails setup loudly (the wait on the wave's last transaction times out after 2 minutes).
- Gas limits are about 1.1 to 2 times the gas used, so a wave fits more transactions.
- Fees are twice the estimate for each wave, because the base fee rises 12.5% per full block during setup.

| | Time |
| --- | --- |
| 1,000 agents deployed, funded and configured, and booked by the watcher | 26.4-27.3 s |
| 1,000 MCP sessions opened | 2.3-2.5 s |
| 20 agents, old serial setup / new setup (dev run) | 4.6 s / 1.5 s |

## Results

These are from the final run. No other test or eval stack was running during it (checked every 5 s); only desktop apps were open. Latency is measured from just before the agent's call. Inclusion time is when the block was first seen (the block number is polled every 25 ms). Confirmed time is when the backend marked the payment confirmed.

| Config | Burst drain TPS | Best 5 s TPS | Burst drain time | Included p50 / p95 | Confirmed p50 / p95 | Steady-phase included p50 / p95 |
| --- | --- | --- | --- | --- | --- | --- |
| baseline: 1 executor, 2 relayers | 89.4 | 132.2 | 10.7 s | 344 / 9,487 ms | 1,238 / 10,437 ms | 255 / 404 ms |
| relayers-8: 1 executor, 8 relayers | 87.9 | 125.6 | 10.9 s | 348 / 9,908 ms | 1,193 / 11,086 ms | 260 / 408 ms |
| executors-4: 4 executor processes, 4 relayers | **164.8** | **192.2** | **5.8 s** | 294 / 5,298 ms | 1,168 / 8,129 ms | 221 / 341 ms |

- Overall p50 and p95 are taken over all 2,544 paid requests. The burst is 38% of them, so it sets the p95.
- The ramp and steady phases keep up in every config: inclusion p95 is about 0.4 s, and confirmation p95 is about 1.3 s.
- Burst drain TPS is the burst's paid requests divided by the time from the burst's start to its last inclusion.
- An earlier run, also with no other stack running, gave a burst drain TPS of 68 for both baseline and relayers-8 (89 and 88 here). Its executors-4 part overlapped another test suite and is left out.

## Accounting (every config, every run)

| Requests | Paid | Held (`over_payment_cap`) | Rejected (`token_not_allowed`) | Failed | Errors | Unaccounted |
| --- | --- | --- | --- | --- | --- | --- |
| 2,650 | 2,544 | 53 | 53 | 0 | 0 | 0 |

The checks below are taken from the chain, not from our database:
- 2,544 payments on chain, one for each paid request.
- 0 breaches and chain payments = paid requests: no transfer without a matching paid request. 0 double payments: the contract's `used[requestId]` blocks a repeat.
- 0 cap violations: every session-key payment was within the account's onchain policy at its own block.
- 0 paid requests missing on chain.
- 0 ledger drift: reconcile, USDC and ETH, at the confirmed block.

## Bottleneck

1. **One executor process signs and submits one payment at a time.**
   - Each claim is one DB transaction plus two signatures (intent and transaction) and a broadcast. The cost is inferred, not timed: about 11-15 ms per payment (1 / burst drain rate, 89 and 68 payments/s in the two clean runs). It includes pass overhead: at most 50 claims per pass, then the next 200 ms tick, and a session-key cache entry older than 60 s adds a DB read and a chain read to the claim.
   - The burst queues 1,000 payments faster than that.
   - **Not the limit:**
     - Relayer count: 8 relayers changed nothing, because one executor uses one relayer per claim.
     - DB pool: the serial executor holds one connection at a time.
     - Block space: in the best 5 s, about 48 payments per 0.25 s block, against room for at least 100 by `PAY_GAS`.
     - Block time: it sets the unloaded inclusion latency (p50 about 1 block), not throughput.
2. **Four executor processes** (a deployment change; `SKIP LOCKED` already supports it) raise burst throughput to 165/s and about halve the drain time: 1.8 times baseline in the same run (one run; against the other clean run's 68/s it would be 2.4 times). The limits then move to:
   - **The MCP server.** It is one Node process, and it ran at 100% of one core while it took in the burst (CPU sampled once a second in a separate diagnostic run). It answered the 1,000 burst calls over about 4.5 s (call p95 3.5-4.8 s), so intake now limits the burst at about 220 requests/s.
   - **The watcher.** It applies final events one at a time. In the burst, confirmation trails inclusion by about 2.5 s (p50), against about 0.9 s when it keeps up. Its reconcile pass over 1,000 accounts takes about 1.9 s every `RECONCILE_INTERVAL_MS` (60 s), and it confirms nothing during that time.
3. **Product code is unchanged.** Running several executors needs no code. The next steps, if more throughput is ever needed, are several server processes behind one port, batched event handling in the watcher, and a reconcile that runs beside the watcher loop. None of them is needed for the demo's load.

## Not verified

- One machine, anvil only. Real chains add RPC latency, mempool competition and their own block times.
- Approvals were not exercised: held payments stay held.
- The 4-executor gain is measured with 4 relayers only. More executors than relayers would wait on relayer locks; this was not tested.
