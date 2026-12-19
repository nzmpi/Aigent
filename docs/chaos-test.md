# Chaos test (M8)

`npm run eval:chaos` in `Backend` (about 2.5 minutes). A 20-agent version (`chaos-small`, about 20 s) runs in `npm test` and fails it unless every check below holds.

- The load test's shape and checks (`docs/load-test.md`): 1,000 agents, 2,650 requests over the real MCP path, no LLM, 0.25 s blocks, 3 confirmations.
- Backend: 2 executor processes, 4 relayers, 1 watcher, 1 MCP server.
- Two settings are shorter than their defaults, to keep the run short:
  - `TX_STUCK_MS` is 3 s (default 30 s). After this time, a tx that a reorg dropped is sent again.
  - `RECEIVED_GRACE_MS` is 5 s (default 30 s). After this time, the sweep finishes a request that an RPC cut left in `received`.

## Faults

Each fault is injected at a fixed time after the start of a load phase. The test runs on while the faults happen.

| Fault | How |
| --- | --- |
| Kill workers | `SIGKILL` executor and/or watcher processes, then start them again after 1-5 s. |
| Cut RPC | The backend reaches anvil through a TCP proxy in the harness. A cut resets open connections and closes new ones at once, for 2-10 s. The harness still reaches anvil directly. |
| Reorg | `anvil_reorg` with depth 2 and no replacement txs. |

`anvil_reorg` exists in anvil 1.5.1, so the test uses it, not `evm_snapshot`/`evm_revert`. It replaces the top blocks with new empty ones. Their txs are dropped, not put back in the mempool (checked by hand: the tx is gone and the txpool is empty). So the executor must send them again.

The depth is 2, below `CONFIRMATIONS` (3). A deeper reorg would undo blocks that the watcher already booked as final. The design does not cover that (D14), so the test does not try it.

Plan of the full run:

| Phase | At | Fault | In flight | Txs reorged out |
| --- | --- | --- | --- | --- |
| ramp | 10 s | kill executor, 3 s | 9 | |
| ramp | 20 s | reorg | 21 | 11 |
| steady | 5 s | cut RPC, 10 s | 21 | |
| steady | 25 s | kill both executors and the watcher, 5 s | 21 | |
| steady | 40 s | reorg | 20 | 8 |
| steady | 50 s | kill watcher, 3 s | 22 | |
| burst | 0.5 s | kill executor, 2 s | 12 | |
| burst | 3 s | cut RPC, 3 s | 979 | |
| burst | 4 s | kill executor-2 and the watcher, 2 s | 968 | |
| burst | 9 s | reorg | 885 | 86 |
| burst | 11 s | reorg | 775 | 0 |

"In flight" is the number of requests in `received`, `queued`, `submitted` or `included` when the fault starts.

## Results

These are from the final run. Two earlier full runs (with the burst reorgs at other times) and four `chaos-small` runs gave the same counts.

| Requests | Paid | Held (`over_payment_cap`) | Rejected (`token_not_allowed`) | Failed | Errors | Unaccounted or stuck |
| --- | --- | --- | --- | --- | --- | --- |
| 2,650 | 2,544 | 53 | 53 | 0 | 0 | 0 |

The checks below are taken from the chain:
- **0 double payments.** There are 2,544 payments on chain, one for each paid request. No request ID was paid twice.
- **0 breaches and 0 cap violations.**
- **0 ledger drift.** Reconcile checked USDC and ETH at the confirmed block.
- **Every request reached its expected state.** Nothing was left in `received`, `queued`, `submitted` or `included`. If a request were stuck, the test would fail and list every stuck request with its state and reason.

Effect on latency:

| Phase | Included p50 / p95 | Confirmed p50 / p95 |
| --- | --- | --- |
| ramp | 286 / 3,034 ms | 1,150 / 3,887 ms |
| steady | 328 / 8,424 ms | 1,407 / 10,381 ms |
| burst | 12,790 / 13,792 ms | 14,531 / 16,314 ms |

- Burst drain: 67 TPS (75 in the earlier runs), against 165 in the 4-executor run of the load test. The cut and the kills hold up the drain for about 8 s.
- While the RPC was cut, the MCP server still answered every request. Intake could not read the chain time, so it saved 191 requests as `received` (logged `intake: chain time failed`). The executor's sweep finished them after the grace time. No agent saw an error.

## Bugs found

None. Each fault is handled by an existing path:
- A killed worker is replaced by the restarted one or the other executor (`SKIP LOCKED`).
- A failed pass is logged, and the next tick tries again.
- After a reorg, the watcher moves `included` back to `submitted` (D9), and `tendRelayers` sends the dropped tx again with the same nonce.

## Not verified

- The MCP server was not killed. Its open agent sessions would end, and that tests the agents, not the payment path.
- No reorg deeper than `CONFIRMATIONS`.
- RPC cut only as resets. A hanging RPC (connections open, no reply) was not tried; viem's request timeout would then hold each pass.
- Postgres was not cut or restarted.
- Fault times are fixed, not random. One machine, anvil only.
