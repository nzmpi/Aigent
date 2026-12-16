// x402 v2, `exact` scheme with EIP-3009 (M7): wire format and typed data, shared by the payer (pay_http) and the
// local test server. Hand-written with viem: see the PR for why not @x402/core + @x402/evm.
import { z } from "zod";

export const X402_VERSION = 2;
// Base64 JSON headers (x402 v2 HTTP transport).
export const PAYMENT_REQUIRED = "payment-required";
export const PAYMENT_SIGNATURE = "payment-signature";
export const PAYMENT_RESPONSE = "payment-response";

// EIP-712 domain of our USDC (MockUSDC mirrors real USDC). Signed with these values, never with the server's.
export const USDC_DOMAIN = { name: "USD Coin", version: "2" } as const;
export const network = (chainId: number) => `eip155:${chainId}`;

const addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const uint = z.string().regex(/^(0|[1-9][0-9]{0,77})$/);

export const requirementSchema = z.object({
    scheme: z.string(),
    network: z.string(),
    amount: uint,
    asset: addr,
    payTo: addr,
    maxTimeoutSeconds: z.number().int().positive(),
    extra: z.record(z.string(), z.unknown()).optional(),
});
export type Requirement = z.infer<typeof requirementSchema>;

export const paymentRequiredSchema = z.object({
    x402Version: z.literal(X402_VERSION),
    error: z.string().optional(),
    resource: z.object({ url: z.string() }).loose(),
    accepts: z.array(z.unknown()).max(20),
});

export const authorizationSchema = z.object({
    from: addr,
    to: addr,
    value: uint,
    validAfter: uint,
    validBefore: uint,
    nonce: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
});
export type Authorization = z.infer<typeof authorizationSchema>;

export const paymentPayloadSchema = z.object({
    x402Version: z.literal(X402_VERSION),
    resource: z.object({ url: z.string() }).loose().optional(),
    accepted: requirementSchema,
    payload: z.object({
        signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/),
        authorization: authorizationSchema,
    }),
});
export type PaymentPayload = z.infer<typeof paymentPayloadSchema>;

export const encodeHeader = (v: unknown) =>
    Buffer.from(JSON.stringify(v), "utf8").toString("base64");

// Null on anything that is not base64 of a JSON value matching the schema.
export function decodeHeader<T>(
    h: string | null | undefined,
    schema: z.ZodType<T>,
): T | null {
    if (!h || h.length > 16_384 || !/^[A-Za-z0-9+/]*={0,2}$/.test(h))
        return null;
    try {
        const r = schema.safeParse(
            JSON.parse(Buffer.from(h, "base64").toString("utf8")),
        );
        return r.success ? r.data : null;
    } catch {
        return null;
    }
}

export const AUTH_TYPES = {
    TransferWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" },
    ],
} as const;

export const authTypedData = (
    chainId: number,
    asset: string,
    a: Authorization,
) => ({
    domain: {
        ...USDC_DOMAIN,
        chainId,
        verifyingContract: asset as `0x${string}`,
    },
    types: AUTH_TYPES,
    primaryType: "TransferWithAuthorization" as const,
    message: {
        from: a.from as `0x${string}`,
        to: a.to as `0x${string}`,
        value: BigInt(a.value),
        validAfter: BigInt(a.validAfter),
        validBefore: BigInt(a.validBefore),
        nonce: a.nonce as `0x${string}`,
    },
});

export const USDC_3009_ABI = [
    {
        type: "function",
        name: "transferWithAuthorization",
        stateMutability: "nonpayable",
        inputs: [
            { name: "from", type: "address" },
            { name: "to", type: "address" },
            { name: "value", type: "uint256" },
            { name: "validAfter", type: "uint256" },
            { name: "validBefore", type: "uint256" },
            { name: "nonce", type: "bytes32" },
            { name: "v", type: "uint8" },
            { name: "r", type: "bytes32" },
            { name: "s", type: "bytes32" },
        ],
        outputs: [],
    },
    {
        type: "function",
        name: "authorizationState",
        stateMutability: "view",
        inputs: [
            { name: "authorizer", type: "address" },
            { name: "nonce", type: "bytes32" },
        ],
        outputs: [{ type: "bool" }],
    },
    {
        type: "function",
        name: "DOMAIN_SEPARATOR",
        stateMutability: "view",
        inputs: [],
        outputs: [{ type: "bytes32" }],
    },
] as const;
