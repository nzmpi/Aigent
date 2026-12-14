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

/** The only chain the page signs for. Fixed here: the backend must not choose it. */
export const CHAIN = anvil;

const ACCOUNT_ABI = parseAbi([
    "struct RecipientUpdate { address token; address recipient; bool allowed; }",
    "function owner() view returns (address)",
    "function isAllowedRecipient(address token, address recipient) view returns (bool)",
    "function setRecipients(RecipientUpdate[] updates)",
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

export const isAllowed = (p: EIP1193Provider, i: Intent) =>
    readContract(connect(p), {
        address: i.account,
        abi: ACCOUNT_ABI,
        functionName: "isAllowedRecipient",
        args: [i.token, i.recipient],
    });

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
