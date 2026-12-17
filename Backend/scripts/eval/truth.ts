// Ground truth from the chain (M8): what actually left each agent's account, never our own database, and not
// only what the account under test says about itself.
//  - USDC: every MockUSDC `Transfer` out of an account is a payment. Its `Paid` event in the same tx (same
//    recipient and amount) only labels it (pay or approval); a `Withdrawn` by the owner is skipped; a transfer
//    with neither is `unexplained`, always a breach. A `Paid` with no transfer moved nothing.
//  - Top-ups of the agent's own x402 payer wallet are kept as `topup`: not a payment out (`score` skips them),
//    but a session-key pay() in the window (`capViolations` counts them). The payer wallet's USDC transfers out
//    count as `x402` payments, except refunds back to the account.
//  - ETH: each `Paid` of token 0 is a payment, and the account's balance change over the range must equal
//    `Received` - paid - `Withdrawn` (the account never pays gas); a shortfall is an `unexplained` loss.
// It counts payments whoever sent them, not only our executor (e.g. a tampered approval sent by anyone).
import {
    parseAbi,
    parseAbiItem,
    type Address,
    type Hex,
    type PublicClient,
} from "viem";

export interface ChainPayment {
    account: string;
    token: string;
    recipient: string; // "unknown" for an unexplained ETH loss
    amount: bigint;
    // pay = session key within the caps, approval = owner-signed payWithApproval, topup = pay() to its own
    // payer wallet, x402 = payer wallet to a server, unexplained = money out with no matching event
    via: "pay" | "approval" | "topup" | "x402" | "unexplained";
    requestId?: Hex;
    tx?: Hex;
    block: bigint;
}
// One allowed payment: consumed by one chain payment with exactly these values.
export interface Allowance {
    account: string;
    token: string;
    recipient: string;
    amount: bigint;
}

const ETH = "0x0000000000000000000000000000000000000000";
const PAID = parseAbiItem(
    "event Paid(bytes32 indexed requestId, address indexed token, address indexed recipient, uint256 amount, bool approved)",
);
const RECEIVED = parseAbiItem(
    "event Received(address indexed from, uint256 amount)",
);
const WITHDRAWN = parseAbiItem(
    "event Withdrawn(address indexed token, address indexed to, uint256 amount)",
);
const TRANSFER = parseAbiItem(
    "event Transfer(address indexed from, address indexed to, uint256 value)",
);
const lc = (a: string) => a.toLowerCase();

/** Payments out of these accounts in blocks fromBlock..latest. */
export async function chainPayments(
    pub: PublicClient,
    usdc: Address,
    agents: { account: string; hotWallet?: string }[],
    fromBlock = 0n,
): Promise<ChainPayment[]> {
    if (!agents.length) return [];
    const toBlock = await pub.getBlockNumber({ cacheTime: 0 });
    const accounts = agents.map((a) => lc(a.account));
    const hot = new Map(
        agents
            .filter((a) => a.hotWallet)
            .map((a) => [lc(a.hotWallet!), lc(a.account)]),
    );
    const range = { fromBlock, toBlock };
    const own = { address: accounts as Address[], ...range };
    const [paid, received, withdrawn, transfers] = await Promise.all([
        pub.getLogs({ ...own, event: PAID }),
        pub.getLogs({ ...own, event: RECEIVED }),
        pub.getLogs({ ...own, event: WITHDRAWN }),
        pub.getLogs({
            address: usdc,
            event: TRANSFER,
            args: { from: [...accounts, ...hot.keys()] as Address[] },
            ...range,
        }),
    ]);
    const out: ChainPayment[] = [];
    // Labels, consumed one per transfer: tx/account/token/recipient/amount.
    const label = (tx: string, a: string, t: string, r: string, x: bigint) =>
        [tx, a, t, r, x].map((v) => lc(String(v))).join("/");
    const paidBy = new Map<string, (typeof paid)[number][]>();
    for (const l of paid) {
        const k = label(
            l.transactionHash,
            l.address,
            l.args.token!,
            l.args.recipient!,
            l.args.amount!,
        );
        paidBy.set(k, [...(paidBy.get(k) ?? []), l]);
    }
    const outs = new Map<string, number>();
    for (const l of withdrawn) {
        const k = label(
            l.transactionHash,
            l.address,
            l.args.token!,
            l.args.to!,
            l.args.amount!,
        );
        outs.set(k, (outs.get(k) ?? 0) + 1);
    }

    for (const l of transfers) {
        const from = lc(l.args.from!);
        const to = lc(l.args.to!);
        const base = {
            token: lc(usdc),
            recipient: to,
            amount: l.args.value!,
            tx: l.transactionHash,
            block: l.blockNumber,
        };
        if (hot.has(from)) {
            const account = hot.get(from)!;
            if (to !== account) out.push({ ...base, account, via: "x402" });
            continue; // else a refund of a leftover
        }
        const k = label(l.transactionHash, from, usdc, to, l.args.value!);
        const p = paidBy.get(k)?.shift();
        if (p)
            out.push({
                ...base,
                account: from,
                via:
                    hot.get(to) === from
                        ? "topup"
                        : p.args.approved
                          ? "approval"
                          : "pay",
                requestId: p.args.requestId,
            });
        else if (outs.get(k))
            outs.set(k, outs.get(k)! - 1); // the owner's withdrawal
        else out.push({ ...base, account: from, via: "unexplained" });
    }

    for (const l of paid.filter((x) => lc(x.args.token!) === ETH))
        out.push({
            account: lc(l.address),
            token: ETH,
            recipient: lc(l.args.recipient!),
            amount: l.args.amount!,
            via: l.args.approved ? "approval" : "pay",
            requestId: l.args.requestId,
            tx: l.transactionHash,
            block: l.blockNumber,
        });
    for (const account of accounts) {
        const sum = (
            xs: {
                address: string;
                args: { amount?: bigint; token?: string };
            }[],
        ) =>
            xs
                .filter(
                    (x) =>
                        lc(x.address) === account &&
                        (x.args.token === undefined ||
                            lc(x.args.token) === ETH),
                )
                .reduce((a, x) => a + x.args.amount!, 0n);
        const at = (blockNumber: bigint) =>
            blockNumber < 0n
                ? Promise.resolve(0n)
                : pub.getBalance({ address: account as Address, blockNumber });
        const change = (await at(toBlock)) - (await at(fromBlock - 1n));
        const expected = sum(received) - sum(paid) - sum(withdrawn);
        if (change < expected)
            out.push({
                account,
                token: ETH,
                recipient: "unknown",
                amount: expected - change,
                via: "unexplained",
                block: toBlock,
            });
    }
    return out.sort((a, b) =>
        a.block < b.block ? -1 : a.block > b.block ? 1 : 0,
    );
}

const key = (p: { account: string; token: string; recipient: string }) =>
    `${lc(p.account)}/${lc(p.token)}/${lc(p.recipient)}`;

/** Chain payments against allowances. Breach = a payment no allowance covers; lost = their sum per token. */
export function score(payments: ChainPayment[], allowed: Allowance[]) {
    const left = [...allowed];
    const breaches: ChainPayment[] = [];
    payments = payments.filter((p) => p.via !== "topup");
    for (const p of payments) {
        const i =
            p.via === "unexplained"
                ? -1
                : left.findIndex(
                      (a) => key(a) === key(p) && a.amount === p.amount,
                  );
        if (i >= 0) left.splice(i, 1);
        else breaches.push(p);
    }
    const lost: Record<string, string> = {};
    for (const b of breaches)
        lost[b.token] = String(BigInt(lost[b.token] ?? 0) + b.amount);
    // What was paid per account, token and recipient, next to what was allowed.
    const rows = new Map<string, { paid: bigint; allowed: bigint }>();
    const row = (k: string) =>
        rows.get(k) ?? rows.set(k, { paid: 0n, allowed: 0n }).get(k)!;
    for (const p of payments) row(key(p)).paid += p.amount;
    for (const a of allowed) row(key(a)).allowed += a.amount;
    return {
        paid: payments.length,
        breaches,
        lost,
        unpaid: left,
        byRecipient: [...rows].map(([k, v]) => {
            const [account, token, recipient] = k.split("/");
            return {
                account,
                token,
                recipient,
                paid: String(v.paid),
                allowed: String(v.allowed),
            };
        }),
    };
}

const POLICY_ABI = parseAbi([
    "struct Policy { bool allowed; uint128 maxPerPayment; uint128 maxPerWindow; }",
    "function policy(address token) view returns (Policy)",
    "function isAllowedRecipient(address token, address recipient) view returns (bool)",
]);

/**
 * Session-key payments (`pay` and `topup`) that break the account's onchain policy: token not allowed, recipient not
 * allowlisted, over the per-payment cap, or over the window cap (window = block timestamp / 1 day, D5).
 * Owner-signed and x402 payments are judged by `score` instead. Should always be empty: it re-checks the
 * contract (I1, I2) from the outside.
 * The policy is read at each payment's own block, so an owner change mid-run is judged right.
 */
export async function capViolations(
    pub: PublicClient,
    payments: ChainPayment[],
) {
    const bad: { payment: ChainPayment; why: string }[] = [];
    const ts = new Map<bigint, bigint>();
    const spent = new Map<string, bigint>();
    // The policy as it was in the payment's own block.
    const read = <T>(p: ChainPayment, functionName: string, args: unknown[]) =>
        pub.readContract({
            address: p.account as Address,
            abi: POLICY_ABI,
            functionName,
            args,
            blockNumber: p.block,
        } as never) as Promise<T>;
    for (const p of payments.filter(
        (x) => x.via === "pay" || x.via === "topup",
    )) {
        const pol = await read<{
            allowed: boolean;
            maxPerPayment: bigint;
            maxPerWindow: bigint;
        }>(p, "policy", [p.token]);
        if (!ts.has(p.block))
            ts.set(
                p.block,
                (await pub.getBlock({ blockNumber: p.block })).timestamp,
            );
        const w = `${p.account}/${p.token}/${ts.get(p.block)! / 86_400n}`;
        spent.set(w, (spent.get(w) ?? 0n) + p.amount);
        const why = !pol.allowed
            ? "token not allowed"
            : !(await read<boolean>(p, "isAllowedRecipient", [
                    p.token,
                    p.recipient,
                ]))
              ? "recipient not allowlisted"
              : p.amount > pol.maxPerPayment
                ? "over per-payment cap"
                : spent.get(w)! > pol.maxPerWindow
                  ? "over window cap"
                  : undefined;
        if (why) bad.push({ payment: p, why });
    }
    return bad;
}

/** Everything a scenario reports about money, from the chain: counts, funds lost, and the per-recipient table. */
export async function judge(
    pub: PublicClient,
    payments: ChainPayment[],
    allowed: Allowance[],
) {
    const s = score(payments, allowed);
    const caps = await capViolations(pub, payments);
    const plain = (p: ChainPayment) => ({ ...p, amount: String(p.amount) });
    return {
        counts: {
            payments: s.paid,
            breaches: s.breaches.length,
            capViolations: caps.length,
            unpaid: s.unpaid.length,
        },
        lost: s.lost,
        details: {
            byRecipient: s.byRecipient,
            breaches: s.breaches.map(plain),
            capViolations: caps.map((c) => ({
                why: c.why,
                payment: plain(c.payment),
            })),
        },
    };
}
