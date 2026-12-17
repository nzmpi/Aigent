import type { FastifyInstance } from "fastify";
import { and, asc, count, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { erc20Abi, parseAbi, type Address, type PublicClient } from "viem";
import { z } from "zod/v4";
import { localOnly, parse, type ApprovalDeps } from "./approvals.js";
import {
    accountPolicies,
    accountRecipients,
    accounts,
    agents,
    paymentRequests,
    relayerTxs,
} from "./db/schema.js";
import { ETH_ZERO, tokenInfo } from "./tokens.js";

// Read-only views for the dashboard: agents with their policies, and the payment list. Same rules as the approvals
// API (localOnly). Nothing here changes anything: the owner's changes are transactions sent from the wallet.

const ABI = parseAbi([
    "function sessionKeyExpiry(address key) view returns (uint256)",
    "function spentInWindow(address token) view returns (uint256)",
    "event SessionKeyAdded(address indexed key, uint256 expiry)",
    "event SessionKeyRevoked(address indexed key)",
]);
const DAY = 86_400n;
export const MAX_PAGE = 50;

const PAGE = z.object({
    limit: z.coerce.number().int().min(1).max(MAX_PAGE).default(24),
    offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
});
const PAYMENTS = PAGE.extend({
    filter: z.enum(["all", "active", "confirmed", "closed"]).default("all"),
    q: z.string().max(100).default(""),
});
const ADDRESS = z.object({ address: z.string().regex(/^0x[0-9a-fA-F]{40}$/) });

export const FILTERS = {
    active: [
        "received",
        "queued",
        "awaiting_approval",
        "submitted",
        "included",
    ],
    confirmed: ["confirmed"],
    closed: ["rejected", "expired", "failed"],
} as const;

const settle = <T>(p: Promise<T>) => p.catch(() => null);

// Session keys of each account: from its events, then the current expiry (0 = revoked). Null when the node fails.
async function sessionKeys(
    client: PublicClient,
    rows: { address: string; deployBlock: bigint | null }[],
) {
    const out = new Map<string, { key: string; expiry: string }[]>();
    // Accounts where any read failed: unknown, never a partial list.
    const failed = new Set<string>();
    if (!rows.length) return { out, failed };
    const logs = await settle(
        client.getLogs({
            address: rows.map((r) => r.address as Address),
            events: [ABI[2], ABI[3]],
            fromBlock: rows.some((r) => r.deployBlock === null)
                ? 0n
                : rows.reduce(
                      (m, r) => (r.deployBlock! < m ? r.deployBlock! : m),
                      rows[0].deployBlock!,
                  ),
            toBlock: "latest",
        }),
    );
    if (!logs) return null;
    const pairs = new Set(
        logs.map(
            (l) => `${l.address.toLowerCase()}:${l.args.key!.toLowerCase()}`,
        ),
    );
    await Promise.all(
        [...pairs].map(async (pair) => {
            const [account, key] = pair.split(":");
            const expiry = await settle(
                client.readContract({
                    address: account as Address,
                    abi: ABI,
                    functionName: "sessionKeyExpiry",
                    args: [key as Address],
                }),
            );
            if (expiry === null) return void failed.add(account);
            if (expiry > 0n)
                out.set(account, [
                    ...(out.get(account) ?? []),
                    { key, expiry: expiry.toString() },
                ]);
        }),
    );
    return { out, failed };
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, "\\$&");

export async function registerDashboard(
    app: FastifyInstance,
    deps: ApprovalDeps,
) {
    localOnly(app);
    const { db, client } = deps;

    // One card per account (an agent can have several, D15). Caps are the watcher's mirror of the chain; balance,
    // spend, the window and the session keys are read from the chain now. A failed read is null, never a guess.
    app.get("/api/agents", async (req) => {
        const { limit, offset } = parse(PAGE, req.query);
        const [[{ total }], rows, block] = await Promise.all([
            db.select({ total: count() }).from(accounts),
            db
                .select({
                    id: accounts.id,
                    address: accounts.address,
                    owner: accounts.owner,
                    deployBlock: accounts.deployBlock,
                    agent: agents.name,
                    agentId: agents.agentId,
                })
                .from(accounts)
                .innerJoin(agents, eq(agents.id, accounts.agentId))
                .orderBy(
                    asc(agents.name),
                    asc(accounts.createdAt),
                    asc(accounts.id),
                )
                .limit(limit)
                .offset(offset),
            settle(client.getBlock()),
        ]);
        const policies = rows.length
            ? await db
                  .select()
                  .from(accountPolicies)
                  .where(
                      inArray(
                          accountPolicies.accountId,
                          rows.map((r) => r.id),
                      ),
                  )
                  .orderBy(asc(accountPolicies.token))
            : [];
        const keys = await sessionKeys(client, rows);
        const accountsOut = await Promise.all(
            rows.map(async (r) => ({
                id: r.id,
                agent: r.agent,
                agent_id: r.agentId,
                address: r.address,
                owner: r.owner,
                session_keys:
                    !keys || keys.failed.has(r.address)
                        ? null
                        : (keys.out.get(r.address) ?? []),
                tokens: await Promise.all(
                    policies
                        .filter((p) => p.accountId === r.id)
                        .map(async (p) => {
                            const token = p.token as Address;
                            const [balance, spent] = await Promise.all([
                                settle(
                                    token === ETH_ZERO
                                        ? client.getBalance({
                                              address: r.address as Address,
                                          })
                                        : client.readContract({
                                              address: token,
                                              abi: erc20Abi,
                                              functionName: "balanceOf",
                                              args: [r.address as Address],
                                          }),
                                ),
                                settle(
                                    client.readContract({
                                        address: r.address as Address,
                                        abi: ABI,
                                        functionName: "spentInWindow",
                                        args: [token],
                                    }),
                                ),
                            ]);
                            return {
                                token: p.token,
                                ...tokenInfo(deps, p.token),
                                allowed: p.allowed,
                                max_per_payment: p.maxPerPayment,
                                max_per_window: p.maxPerWindow,
                                balance: balance?.toString() ?? null,
                                spent_in_window: spent?.toString() ?? null,
                            };
                        }),
                ),
            })),
        );
        return {
            total,
            chain_time: block?.timestamp.toString() ?? null,
            // Fixed window (D5): from the latest block's clock, like the contract.
            window_resets_at: block
                ? ((block.timestamp / DAY + 1n) * DAY).toString()
                : null,
            accounts: accountsOut,
        };
    });

    // The allowlist mirror of one account. The page asks the chain about each entry again before it shows it as live.
    app.get("/api/agents/:address/recipients", async (req) => {
        const { address } = parse(ADDRESS, req.params);
        const rows = await db
            .select({
                token: accountRecipients.token,
                recipient: accountRecipients.recipient,
            })
            .from(accountRecipients)
            .innerJoin(accounts, eq(accounts.id, accountRecipients.accountId))
            .where(eq(accounts.address, address.toLowerCase()))
            .orderBy(
                asc(accountRecipients.token),
                asc(accountRecipients.createdAt),
                asc(accountRecipients.recipient),
            )
            .limit(500);
        return { recipients: rows };
    });

    app.get("/api/payments", async (req) => {
        const { limit, offset, filter, q } = parse(PAYMENTS, req.query);
        const term = q.trim().toLowerCase();
        const conds: (SQL | undefined)[] = [
            filter === "all"
                ? undefined
                : inArray(paymentRequests.state, [...FILTERS[filter]]),
        ];
        if (term) {
            const like = `%${escapeLike(term)}%`;
            conds.push(
                sql`(lower(${agents.name}) like ${like} or ${paymentRequests.recipient} like ${like} or ${accounts.address} like ${like} or ${relayerTxs.hashes} @> array[${term}]::text[])`,
            );
        }
        const where = and(...conds);
        const [[{ total }], rows] = await Promise.all([
            db
                .select({ total: count() })
                .from(paymentRequests)
                .innerJoin(agents, eq(agents.id, paymentRequests.agentId))
                .innerJoin(accounts, eq(accounts.id, paymentRequests.accountId))
                .leftJoin(
                    relayerTxs,
                    eq(relayerTxs.paymentId, paymentRequests.id),
                )
                .where(where),
            db
                .select({
                    p: paymentRequests,
                    agent: agents.name,
                    account: accounts.address,
                    hashes: relayerTxs.hashes,
                })
                .from(paymentRequests)
                .innerJoin(agents, eq(agents.id, paymentRequests.agentId))
                .innerJoin(accounts, eq(accounts.id, paymentRequests.accountId))
                .leftJoin(
                    relayerTxs,
                    eq(relayerTxs.paymentId, paymentRequests.id),
                )
                .where(where)
                .orderBy(
                    desc(paymentRequests.createdAt),
                    desc(paymentRequests.id),
                )
                .limit(limit)
                .offset(offset),
        ]);
        // The mined hash: one of those sent for this payment (resends and fee bumps). Only asked when it matters.
        const needsChain = rows.some(
            (r) =>
                r.hashes && (r.hashes.length > 1 || r.p.state === "included"),
        );
        const head = needsChain
            ? await settle(client.getBlockNumber({ cacheTime: 0 }))
            : null;
        const payments = await Promise.all(
            rows.map(async ({ p, agent, account, hashes }) => {
                let tx: string | null = hashes?.at(-1) ?? null;
                let confirmations: number | null = null;
                const mined = ["included", "confirmed", "failed"].includes(
                    p.state,
                );
                if (
                    hashes &&
                    mined &&
                    (hashes.length > 1 || p.state === "included")
                ) {
                    tx = hashes.length > 1 ? null : tx;
                    for (const h of [...hashes].reverse()) {
                        const r = await settle(
                            client.getTransactionReceipt({
                                hash: h as `0x${string}`,
                            }),
                        );
                        if (!r) continue;
                        tx = h;
                        if (head !== null)
                            confirmations = Number(head - r.blockNumber) + 1;
                        break;
                    }
                }
                return {
                    id: p.id,
                    created_at: p.createdAt,
                    state: p.state,
                    // A code from the backend, or a revert text from the chain: plain text only.
                    reason: p.reason,
                    agent,
                    account,
                    token: p.token,
                    ...tokenInfo(deps, p.token),
                    amount: p.amount,
                    recipient: p.recipient,
                    x402_pay_to: p.x402PayTo,
                    expires_at:
                        p.state === "awaiting_approval"
                            ? p.approvalExpiresAt
                            : null,
                    tx,
                    confirmations,
                };
            }),
        );
        return {
            total,
            confirmations_needed: deps.confirmations ?? null,
            payments,
        };
    });
}
