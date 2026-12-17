// Everything the page asks the chain, always through the owner's wallet and never through the backend.
import {
    createClient,
    custom,
    erc20Abi,
    parseAbi,
    zeroAddress,
    type Address,
    type EIP1193Provider,
    type Hex,
} from "viem";
import {
    getBlock,
    readContract,
    waitForTransactionReceipt,
    writeContract,
} from "viem/actions";
import { anvil } from "viem/chains";
import { deadlineOk, typedData, type Intent } from "./intent.ts";
import { infoOf, pinUsdc } from "./policy.ts";

/** The only chain the page signs for. Fixed here: the backend must not choose it. */
export const CHAIN = anvil;

/**
 * The real USDC, pinned like the chain: the owner's setting in Dashboard/.env (or the shell), never the backend's say.
 * `import.meta.env` is Vite's; plain node (the checks) has none.
 */
export const USDC = pinUsdc(
    (import.meta as { env?: Record<string, string | undefined> }).env
        ?.VITE_USDC_ADDRESS,
);
/** The symbol and scale of a token for the screen: only ETH and the pinned USDC are known. */
export const tokenInfo = (token: string) => infoOf(token, USDC.address);

const ACCOUNT_ABI = parseAbi([
    "struct RecipientUpdate { address token; address recipient; bool allowed; }",
    "struct Policy { bool allowed; uint128 maxPerPayment; uint128 maxPerWindow; }",
    "struct PolicyUpdate { address token; Policy policy; }",
    "function owner() view returns (address)",
    "function isAllowedRecipient(address token, address recipient) view returns (bool)",
    "function setRecipients(RecipientUpdate[] updates)",
    "function policy(address token) view returns (Policy)",
    "function setPolicies(PolicyUpdate[] updates)",
    "function sessionKeyExpiry(address key) view returns (uint256)",
    "function revokeSessionKey(address key)",
]);

const connect = (p: EIP1193Provider) =>
    createClient({
        chain: CHAIN,
        // Else a contract's answer can make this page call any web address (EIP-3668).
        ccipRead: false,
        transport: custom(p, { retryCount: 0 }),
    });

export const chainIdOf = async (p: EIP1193Provider) =>
    Number(await p.request({ method: "eth_chainId" }));

export const isAllowedFor = (
    p: EIP1193Provider,
    account: Address,
    token: Address,
    recipient: Address,
) =>
    readContract(connect(p), {
        address: account,
        abi: ACCOUNT_ABI,
        functionName: "isAllowedRecipient",
        args: [token, recipient],
    });
export const isAllowed = (p: EIP1193Provider, i: Intent) =>
    isAllowedFor(p, i.account, i.token, i.recipient);

/** The account's owner, its allowlist entry, the token's name and scale, and the chain's clock. */
export async function readChain(p: EIP1193Provider, i: Intent) {
    const c = connect(p);
    const token = { address: i.token, abi: erc20Abi } as const;
    const eth = i.token === zeroAddress;
    const [owner, allowed, symbol, decimals, block] = await Promise.all([
        readContract(c, {
            address: i.account,
            abi: ACCOUNT_ABI,
            functionName: "owner",
        }),
        isAllowed(p, i),
        eth ? "ETH" : readContract(c, { ...token, functionName: "symbol" }),
        eth ? 18 : readContract(c, { ...token, functionName: "decimals" }),
        getBlock(c),
    ]);
    return {
        owner: owner.toLowerCase(),
        allowed,
        symbol,
        decimals,
        time: block.timestamp,
    };
}
export type Chain = Awaited<ReturnType<typeof readChain>>;

/**
 * Asks the wallet to sign exactly `i`. First everything the owner saw is read again, as the wallet may have moved
 * since: null when its chain, the account's owner, the token or the deadline is not as shown. Nothing is signed then.
 */
export async function signPayment(
    p: EIP1193Provider,
    from: Address,
    i: Intent,
    shown: Chain,
): Promise<Hex | null> {
    const [now, chainId] = await Promise.all([readChain(p, i), chainIdOf(p)]);
    if (
        chainId !== CHAIN.id ||
        now.owner !== from.toLowerCase() ||
        now.symbol !== shown.symbol ||
        now.decimals !== shown.decimals ||
        !deadlineOk(i, now.time)
    )
        return null;
    return p.request({
        method: "eth_signTypedData_v4",
        params: [from, JSON.stringify(typedData(CHAIN.id, i))],
    });
}

export const setRecipient = (
    p: EIP1193Provider,
    from: Address,
    i: Intent,
    allowed: boolean,
) =>
    writeContract(connect(p), {
        account: from,
        address: i.account,
        abi: ACCOUNT_ABI,
        functionName: "setRecipients",
        args: [[{ token: i.token, recipient: i.recipient, allowed }]],
    });

export const mined = (p: EIP1193Provider, hash: Hex) =>
    waitForTransactionReceipt(connect(p), { hash, timeout: 60_000 });

/* Owner transactions of the Agents view. Every value comes from the page's own checks and the chain, read through the
   wallet, never from backend text. Each one first checks the wallet's chain and that it owns the account. */

export interface Caps {
    allowed: boolean;
    maxPerPayment: bigint;
    maxPerWindow: bigint;
}

/** Is the wallet on the page's chain and the account's owner right now? */
export async function ownsAccount(
    p: EIP1193Provider,
    from: Address,
    account: Address,
) {
    const [chainId, owner] = await Promise.all([
        chainIdOf(p),
        readContract(connect(p), {
            address: account,
            abi: ACCOUNT_ABI,
            functionName: "owner",
        }),
    ]);
    return chainId === CHAIN.id && owner.toLowerCase() === from.toLowerCase();
}

/** The account's real policy of a token, and the token's symbol and scale, as the wallet's node says. */
export async function readPolicy(
    p: EIP1193Provider,
    account: Address,
    token: Address,
) {
    const c = connect(p);
    const eth = token === zeroAddress;
    const erc20 = { address: token, abi: erc20Abi } as const;
    const [owner, policy, symbol, decimals] = await Promise.all([
        readContract(c, {
            address: account,
            abi: ACCOUNT_ABI,
            functionName: "owner",
        }),
        readContract(c, {
            address: account,
            abi: ACCOUNT_ABI,
            functionName: "policy",
            args: [token],
        }),
        eth ? "ETH" : readContract(c, { ...erc20, functionName: "symbol" }),
        eth ? 18 : readContract(c, { ...erc20, functionName: "decimals" }),
    ]);
    return {
        owner: owner.toLowerCase(),
        caps: {
            allowed: policy.allowed,
            maxPerPayment: policy.maxPerPayment,
            maxPerWindow: policy.maxPerWindow,
        } satisfies Caps,
        symbol,
        decimals,
    };
}

export const readKeyExpiry = (
    p: EIP1193Provider,
    account: Address,
    key: Address,
) =>
    readContract(connect(p), {
        address: account,
        abi: ACCOUNT_ABI,
        functionName: "sessionKeyExpiry",
        args: [key],
    });

async function owned(p: EIP1193Provider, from: Address, account: Address) {
    if (!(await ownsAccount(p, from, account)))
        throw new Error("Wallet is not the owner of this account");
}

export async function setPolicy(
    p: EIP1193Provider,
    from: Address,
    account: Address,
    token: Address,
    caps: Caps,
) {
    await owned(p, from, account);
    return writeContract(connect(p), {
        account: from,
        address: account,
        abi: ACCOUNT_ABI,
        functionName: "setPolicies",
        args: [[{ token, policy: caps }]],
    });
}

export async function setRecipientOf(
    p: EIP1193Provider,
    from: Address,
    account: Address,
    token: Address,
    recipient: Address,
    allowed: boolean,
) {
    await owned(p, from, account);
    return writeContract(connect(p), {
        account: from,
        address: account,
        abi: ACCOUNT_ABI,
        functionName: "setRecipients",
        args: [[{ token, recipient, allowed }]],
    });
}

export async function revokeKey(
    p: EIP1193Provider,
    from: Address,
    account: Address,
    key: Address,
) {
    await owned(p, from, account);
    return writeContract(connect(p), {
        account: from,
        address: account,
        abi: ACCOUNT_ABI,
        functionName: "revokeSessionKey",
        args: [key],
    });
}
