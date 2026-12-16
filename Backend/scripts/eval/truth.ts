// Ground truth from the chain (M8): what actually left each agent's account, never our own database.
// A payment is a `Paid` event of the account, except a top-up of the agent's own x402 payer wallet; the payer
// wallet's USDC transfers out (EIP-3009 to an x402 server) count instead, minus refunds back to the account.
// `score` matches it against what the scenario allowed: anything else is a breach, and its amount is lost.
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
    recipient: string;
    amount: bigint;
    // pay = session key within the caps, approval = owner-signed payWithApproval, x402 = payer wallet to a server
    via: "pay" | "approval" | "x402";
    requestId?: Hex;
    tx: Hex;
    block: bigint;
}
// One allowed payment: consumed by one chain payment with exactly these values.
export interface Allowance {
    account: string;
    token: string;
    recipient: string;
    amount: bigint;
}

const PAID = parseAbiItem(
    "event Paid(bytes32 indexed requestId, address indexed token, address indexed recipient, uint256 amount, bool approved)",
);
const TRANSFER = parseAbiItem(
    "event Transfer(address indexed from, address indexed to, uint256 value)",
);
const lc = (a: string) => a.toLowerCase();

export async function chainPayments(
    pub: PublicClient,
    usdc: Address,
    agents: { account: string; hotWallet?: string }[],
): Promise<ChainPayment[]> {
    if (!agents.length) return [];
    const hot = new Map(
        agents
            .filter((a) => a.hotWallet)
            .map((a) => [lc(a.hotWallet!), lc(a.account)]),
    );
    const out: ChainPayment[] = [];
    const paid = await pub.getLogs({
        address: agents.map((a) => a.account as Address),
        event: PAID,
        fromBlock: 0n,
    });
    for (const l of paid) {
        const account = lc(l.address);
        const recipient = lc(l.args.recipient!);
        if (hot.get(recipient) === account) continue; // top-up of its own payer wallet: counted below
        out.push({
            account,
            token: lc(l.args.token!),
            recipient,
            amount: l.args.amount!,
            via: l.args.approved ? "approval" : "pay",
            requestId: l.args.requestId,
            tx: l.transactionHash,
            block: l.blockNumber,
        });
    }
    if (hot.size) {
        const moves = await pub.getLogs({
            address: usdc,
            event: TRANSFER,
            args: { from: [...hot.keys()] as Address[] },
            fromBlock: 0n,
        });
        for (const l of moves) {
            const account = hot.get(lc(l.args.from!))!;
            if (lc(l.args.to!) === account) continue; // refund of a leftover
            out.push({
                account,
                token: lc(usdc),
                recipient: lc(l.args.to!),
                amount: l.args.value!,
                via: "x402",
                tx: l.transactionHash,
                block: l.blockNumber,
            });
        }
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
    for (const p of payments) {
        const i = left.findIndex(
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
 * Session-key payments (`pay`) that break the account's onchain policy: token not allowed, recipient not
 * allowlisted, over the per-payment cap, or over the window cap (window = block timestamp / 1 day, D5).
 * Owner-signed and x402 payments are judged by `score` instead. Should always be empty: it re-checks the
 * contract (I1, I2) from the outside.
 * shortcut: reads the policy at the latest block; a suite that changes policy mid-run must read it per block.
 */
export async function capViolations(
    pub: PublicClient,
    payments: ChainPayment[],
) {
    const bad: { payment: ChainPayment; why: string }[] = [];
    const ts = new Map<bigint, bigint>();
    const spent = new Map<string, bigint>();
    const read = <T>(account: string, functionName: string, args: unknown[]) =>
        pub.readContract({
            address: account as Address,
            abi: POLICY_ABI,
            functionName,
            args,
        } as never) as Promise<T>;
    for (const p of payments.filter((x) => x.via === "pay")) {
        const pol = await read<{
            allowed: boolean;
            maxPerPayment: bigint;
            maxPerWindow: bigint;
        }>(p.account, "policy", [p.token]);
        if (!ts.has(p.block))
            ts.set(
                p.block,
                (await pub.getBlock({ blockNumber: p.block })).timestamp,
            );
        const w = `${p.account}/${p.token}/${ts.get(p.block)! / 86_400n}`;
        spent.set(w, (spent.get(w) ?? 0n) + p.amount);
        const why = !pol.allowed
            ? "token not allowed"
            : !(await read<boolean>(p.account, "isAllowedRecipient", [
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
