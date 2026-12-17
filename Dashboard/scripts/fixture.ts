// Shared by the checks.
export const ok = (c: unknown, m: string) => {
    if (!c) throw new Error("FAIL " + m);
    console.log("ok  " + m);
};
export const A = "0x" + "a1".repeat(20);
export const T = "0x" + "b2".repeat(20);
export const R = "0x" + "c3".repeat(20);
// The typed data as GET /api/approvals/:id returns it.
export const api = () => ({
    types: {
        EIP712Domain: [
            { name: "name", type: "string" },
            { name: "version", type: "string" },
            { name: "chainId", type: "uint256" },
            { name: "verifyingContract", type: "address" },
        ],
        PaymentIntent: [
            { name: "account", type: "address" },
            { name: "token", type: "address" },
            { name: "recipient", type: "address" },
            { name: "amount", type: "uint256" },
            { name: "requestId", type: "bytes32" },
            { name: "deadline", type: "uint256" },
        ],
    },
    domain: {
        name: "AgentAccount",
        version: "1",
        chainId: 31337,
        verifyingContract: A,
    },
    primaryType: "PaymentIntent",
    message: {
        account: A,
        token: T,
        recipient: R,
        amount: "1250000000",
        requestId: "0x" + "d4".repeat(32),
        deadline: "1800000000",
    },
});
// The page reads its pinned USDC address (VITE_USDC_ADDRESS) from the environment when Vite loads it.
const env = (
    globalThis as unknown as {
        process: { env: Record<string, string | undefined> };
    }
).process.env;
export const pin = (v?: string) => {
    if (v === undefined) delete env.VITE_USDC_ADDRESS;
    else env.VITE_USDC_ADDRESS = v;
};
