import {
    BaseError,
    ContractFunctionRevertedError,
    parseAbi,
    type Address,
    type Hex,
    type PublicClient,
} from "viem";
import { errText } from "../errors.js";

export const ACCOUNT_ABI = parseAbi([
    "struct PaymentIntent { address account; address token; address recipient; uint256 amount; bytes32 requestId; uint256 deadline; }",
    "function pay(PaymentIntent intent, bytes sessionSig)",
    "function payWithApproval(PaymentIntent intent, bytes ownerSig)",
    "function sessionKeyExpiry(address key) view returns (uint256)",
    "function owner() view returns (address)",
    "error WrongAccount()",
    "error Expired()",
    "error AlreadyUsed()",
    "error InvalidSignature()",
    "error TokenNotAllowed()",
    "error TransferFailed()",
    "error ETHTransferFailed()",
]);

// Fixed, no estimate: a pay() that will revert is still mined, and the watcher records the revert on our hash.
// shortcut: an ETH payment to a recipient contract with a heavy receive(), or an ERC-1271 owner with
// a heavy signature check, can run out of gas; estimate then.
export const PAY_GAS = 300_000n;

export interface Intent {
    account: Address;
    token: Address;
    recipient: Address;
    amount: bigint;
    requestId: Hex;
    deadline: bigint;
}

// Built only from the stored request, whose token, recipient, amount and requestId never change.
export const toIntent = (
    p: { token: string; recipient: string; amount: string; requestId: string },
    account: string,
    deadline: bigint,
): Intent => ({
    account: account as Address,
    token: p.token as Address,
    recipient: p.recipient as Address,
    amount: BigInt(p.amount),
    requestId: p.requestId as Hex,
    deadline,
});

export const typedIntent = (chainId: number, message: Intent) => ({
    domain: {
        name: "AgentAccount",
        version: "1",
        chainId,
        verifyingContract: message.account,
    },
    types: {
        PaymentIntent: [
            { name: "account", type: "address" },
            { name: "token", type: "address" },
            { name: "recipient", type: "address" },
            { name: "amount", type: "uint256" },
            { name: "requestId", type: "bytes32" },
            { name: "deadline", type: "uint256" },
        ],
    } as const,
    primaryType: "PaymentIntent" as const,
    message,
});

// Runtime code that returns the ERC-1271 magic value for any call.
const ACCEPT_ANY_SIGNATURE = "0x631626ba7e60e01b60005260206000f3";

/**
 * eth_call of payWithApproval on the latest block (D7). Returns null when it would pay, else the revert name.
 * With `ownerSig` the contract itself checks it against its onchain owner (EOA or ERC-1271, D4).
 * Without one (nothing signed yet) the owner's code is overridden, in this call only, to accept any signature.
 * Throws when the node cannot answer. The message never carries the calldata: it holds the owner's signature,
 * and executor errors end up in the request's `reason`, which the agent reads. The cause does: log it with errLog.
 */
export async function simulateApproval(
    client: PublicClient,
    intent: Intent,
    ownerSig?: Hex,
): Promise<string | null> {
    try {
        // Also fails on an address with no code, where payWithApproval would "succeed".
        const owner = await client.readContract({
            address: intent.account,
            abi: ACCOUNT_ABI,
            functionName: "owner",
        });
        await client.simulateContract({
            address: intent.account,
            abi: ACCOUNT_ABI,
            functionName: "payWithApproval",
            args: [intent, ownerSig ?? "0x"],
            gas: PAY_GAS,
            stateOverride:
                ownerSig === undefined
                    ? [{ address: owner, code: ACCEPT_ANY_SIGNATURE }]
                    : undefined,
        });
        return null;
    } catch (e) {
        const revert =
            e instanceof BaseError &&
            e.walk((x) => x instanceof ContractFunctionRevertedError);
        if (revert)
            return (
                (revert as ContractFunctionRevertedError).data?.errorName ??
                "reverted"
            );
        throw new Error(`approval simulation failed: ${errText(e)}`, {
            cause: e,
        });
    }
}
