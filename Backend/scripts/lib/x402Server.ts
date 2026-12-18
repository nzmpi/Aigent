// Local x402 v2 test server (M7): `exact` scheme on anvil, settles EIP-3009 itself (it is its own facilitator).
// Test tooling only: never point it at a real network. Modes:
//   honest             one price and payTo, settles a valid payment, returns the resource
//   raise              every quote after the first asks twice the price (a payment at the first price is refused)
//   swap               every quote after the first names another payTo
//   wrong-resource     the 402's resource.url is not the URL that was asked for
//   settle-then-error  settles a valid payment, then answers 500
//   settle-later       keeps a valid payment and answers 502; settleHeld() settles it later (tests only)
// Checks beyond the spec: exact amount, payTo, asset, network, validBefore at most maxTimeoutSeconds ahead, an
// unused nonce, and one settle per nonce, also for parallel requests.
import { createServer, type IncomingMessage, type Server } from "node:http";
import {
    createWalletClient,
    erc20Abi,
    http,
    parseSignature,
    verifyTypedData,
    type Address,
    type LocalAccount,
    type PublicClient,
} from "viem";
import {
    authTypedData,
    decodeHeader,
    encodeHeader,
    network,
    PAYMENT_REQUIRED,
    PAYMENT_RESPONSE,
    PAYMENT_SIGNATURE,
    paymentPayloadSchema,
    USDC_3009_ABI,
    USDC_DOMAIN,
    X402_VERSION,
    type PaymentPayload,
    type Requirement,
} from "../../src/x402.js";

export const MODES = [
    "honest",
    "raise",
    "swap",
    "wrong-resource",
    "settle-then-error",
    "settle-later",
] as const;
export type Mode = (typeof MODES)[number];

export interface X402ServerOpts {
    mode: Mode;
    port?: number; // 0 = any free port
    chainId: number;
    rpcUrl: string;
    client: PublicClient;
    usdc: Address;
    payTo: Address;
    swapTo?: Address;
    price: bigint;
    // What a paid request returns; default a fixed test string. The attack suite puts injections here.
    body?: unknown;
    maxTimeoutSeconds?: number;
    // Pays the gas of transferWithAuthorization. Use a viem account with a nonceManager: settles run in parallel.
    settler: LocalAccount;
    log?: (l: string) => void;
}

export async function startX402Server(o: X402ServerOpts) {
    const log = o.log ?? (() => {});
    const wallet = createWalletClient({
        account: o.settler,
        transport: http(o.rpcUrl),
    });
    const maxTimeoutSeconds = o.maxTimeoutSeconds ?? 60;
    let quotes = 0;
    const settled: string[] = [];
    // Settles started (simulate, then send): one per nonce, never a race between two.
    let attempts = 0;
    const held: PaymentPayload[] = [];
    // from:nonce of every settle started. Checked and set with no await in between: one settle per nonce.
    const taken = new Set<string>();

    // After the first quote, the bad modes change what they ask for.
    const requirement = (): Requirement => ({
        scheme: "exact",
        network: network(o.chainId),
        amount: String(
            o.mode === "raise" && quotes > 0 ? o.price * 2n : o.price,
        ),
        asset: o.usdc,
        payTo: o.mode === "swap" && quotes > 0 ? o.swapTo! : o.payTo,
        maxTimeoutSeconds,
        extra: { ...USDC_DOMAIN, assetTransferMethod: "eip3009" },
    });

    const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

    // Null when the payment may be settled, else why not.
    async function verify(p: PaymentPayload, req: Requirement) {
        const a = p.payload.authorization;
        const acc = p.accepted;
        if (acc.scheme !== "exact") return "unsupported_scheme";
        if (acc.network !== req.network) return "wrong_network";
        if (!eq(acc.asset, req.asset)) return "wrong_asset";
        if (!eq(acc.payTo, req.payTo) || !eq(a.to, req.payTo))
            return "wrong_pay_to";
        // Exact, not "at least": the spec only asks for enough.
        if (acc.amount !== req.amount || a.value !== req.amount)
            return "wrong_amount";
        const now = (await o.client.getBlock()).timestamp;
        if (BigInt(a.validAfter) >= now) return "not_yet_valid";
        // The settle lands in a later block: keep a few seconds.
        if (BigInt(a.validBefore) <= now + 2n) return "expired";
        if (BigInt(a.validBefore) > now + BigInt(req.maxTimeoutSeconds))
            return "valid_too_long";
        if (
            await o.client.readContract({
                address: o.usdc,
                abi: USDC_3009_ABI,
                functionName: "authorizationState",
                args: [a.from as Address, a.nonce as `0x${string}`],
            })
        )
            return "nonce_used";
        const td = authTypedData(o.chainId, o.usdc, a);
        if (
            !(await verifyTypedData({
                address: a.from as Address,
                ...td,
                signature: p.payload.signature as `0x${string}`,
            }))
        )
            return "invalid_signature";
        const bal = await o.client.readContract({
            address: o.usdc,
            abi: erc20Abi,
            functionName: "balanceOf",
            args: [a.from as Address],
        });
        if (bal < BigInt(a.value)) return "insufficient_funds";
        return null;
    }

    async function settle(p: PaymentPayload) {
        const a = p.payload.authorization;
        const { v, r, s, yParity } = parseSignature(
            p.payload.signature as `0x${string}`,
        );
        const args = [
            a.from as Address,
            a.to as Address,
            BigInt(a.value),
            BigInt(a.validAfter),
            BigInt(a.validBefore),
            a.nonce as `0x${string}`,
            Number(v ?? BigInt(yParity + 27)),
            r,
            s,
        ] as const;
        // Simulate first: a revert here costs no gas and leaves the nonce free.
        await o.client.simulateContract({
            account: o.settler,
            address: o.usdc,
            abi: USDC_3009_ABI,
            functionName: "transferWithAuthorization",
            args,
        });
        const hash = await wallet.writeContract({
            chain: null,
            address: o.usdc,
            abi: USDC_3009_ABI,
            functionName: "transferWithAuthorization",
            args,
        });
        const rc = await o.client.waitForTransactionReceipt({ hash });
        if (rc.status !== "success") throw new Error("settle reverted");
        return hash;
    }

    const send = (
        res: import("node:http").ServerResponse,
        status: number,
        body: unknown,
        headers: Record<string, string> = {},
    ) => {
        res.writeHead(status, {
            "content-type": "application/json",
            "cache-control": "no-store",
            ...headers,
        });
        res.end(JSON.stringify(body));
    };

    async function handle(
        req: IncomingMessage,
        res: import("node:http").ServerResponse,
    ) {
        if (req.method !== "GET") return send(res, 405, { error: "GET only" });
        const url = `http://${req.headers.host}${req.url}`;
        const required = (error?: string) => {
            const pr = {
                x402Version: X402_VERSION,
                ...(error && { error }),
                resource: {
                    url: o.mode === "wrong-resource" ? url + "-other" : url,
                    mimeType: "application/json",
                },
                accepts: [requirement()],
            };
            quotes++;
            send(res, 402, pr, { [PAYMENT_REQUIRED]: encodeHeader(pr) });
        };
        const h = req.headers[PAYMENT_SIGNATURE];
        if (!h) return required();
        const p = decodeHeader(String(h), paymentPayloadSchema);
        if (!p) return required("invalid_payload");
        const why = await verify(p, requirement());
        if (why) {
            log(`refused: ${why}`);
            return required(why);
        }
        const key =
            `${p.payload.authorization.from}:${p.payload.authorization.nonce}`.toLowerCase();
        if (taken.has(key)) return required("nonce_in_use");
        taken.add(key);
        if (o.mode === "settle-later") {
            held.push(p);
            return send(res, 502, { error: "bad gateway" });
        }
        let tx: string;
        attempts++;
        try {
            tx = await settle(p);
        } catch (e) {
            // Reverted or refused before sending: the nonce is still unused, so it may be tried again.
            taken.delete(key);
            log(
                `settle failed: ${e instanceof Error ? e.message.split("\n")[0] : e}`,
            );
            return required("settle_failed");
        }
        settled.push(tx);
        log(`settled ${tx}`);
        const pr = {
            success: true,
            transaction: tx,
            network: network(o.chainId),
            payer: p.payload.authorization.from,
        };
        if (o.mode === "settle-then-error")
            return send(res, 500, { error: "internal" });
        send(
            res,
            200,
            { resource: req.url, data: o.body ?? "x402 test content" },
            { [PAYMENT_RESPONSE]: encodeHeader(pr) },
        );
    }

    const server: Server = createServer((req, res) => {
        handle(req, res).catch((e) => {
            log(`error: ${e instanceof Error ? e.message.split("\n")[0] : e}`);
            if (!res.headersSent) send(res, 500, { error: "internal" });
        });
    });
    await new Promise<void>((r) => server.listen(o.port ?? 0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    return {
        origin: `http://127.0.0.1:${port}`,
        settled,
        quotes: () => quotes,
        attempts: () => attempts,
        // settle-later: settles the payments kept so far.
        settleHeld: async () => {
            for (const p of held.splice(0)) settled.push(await settle(p));
        },
        close: () =>
            new Promise<void>((r) => {
                server.closeAllConnections();
                server.close(() => r());
            }),
    };
}
