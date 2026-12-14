// What reaches the wallet, with a fake one: the JSON to sign, the allowlist call, the reads. Run: npm test
import {
    decodeFunctionData,
    encodeErrorResult,
    encodeFunctionResult,
    erc20Abi,
    hashTypedData,
    parseAbi,
    type Address,
    type EIP1193Provider,
    type Hex,
} from "viem";
import {
    isAllowed,
    readChain,
    setRecipient,
    signPayment,
    type Chain,
} from "../src/chain.ts";
import { decodeIntent } from "../src/intent.ts";
import { A, api, ok, R, T } from "./fixture.ts";

// Written out again on purpose: the page's own ABI is what is tested.
const ABI = parseAbi([
    "struct RecipientUpdate { address token; address recipient; bool allowed; }",
    "function owner() view returns (address)",
    "function isAllowedRecipient(address token, address recipient) view returns (bool)",
    "function setRecipients(RecipientUpdate[] updates)",
]);
const OWNER = ("0x" + "e5".repeat(20)) as Address;
const OTHER = ("0x" + "f6".repeat(20)) as Address;
const SIG = ("0x" + "11".repeat(65)) as Hex;
const HASH = ("0x" + "22".repeat(32)) as Hex;
const intent = decodeIntent(api(), 31337)!;
const now = Number(intent.deadline) - 900;
const lower = (s?: string) => s?.toLowerCase();

interface Call {
    method: string;
    params: any[];
}
function wallet(x: {
    owner?: Address;
    chainId?: number;
    symbol?: string;
    decimals?: number;
    time?: number;
    reads?: () => never;
}) {
    const calls: Call[] = [];
    const request = async ({ method, params = [] }: Call) => {
        calls.push({ method, params });
        if (method === "eth_chainId")
            return "0x" + (x.chainId ?? 31337).toString(16);
        if (method === "eth_signTypedData_v4") return SIG;
        if (method === "eth_sendTransaction") return HASH;
        if (method === "eth_getBlockByNumber")
            return {
                number: "0x1",
                timestamp: "0x" + (x.time ?? now).toString(16),
                transactions: [],
            };
        if (method !== "eth_call") throw new Error("unexpected " + method);
        x.reads?.();
        const { to, data } = params[0];
        if (lower(to) === T) {
            const { functionName } = decodeFunctionData({
                abi: erc20Abi,
                data,
            });
            return functionName === "symbol"
                ? encodeFunctionResult({
                      abi: erc20Abi,
                      functionName,
                      result: x.symbol ?? "USDC",
                  })
                : encodeFunctionResult({
                      abi: erc20Abi,
                      functionName: "decimals",
                      result: x.decimals ?? 6,
                  });
        }
        if (lower(to) !== A) throw new Error("read from " + to);
        const f = decodeFunctionData({ abi: ABI, data });
        if (f.functionName === "owner")
            return encodeFunctionResult({
                abi: ABI,
                functionName: "owner",
                result: x.owner ?? OWNER,
            });
        // Allowed only for exactly this (token, recipient).
        const [token, to_] = f.args as unknown as string[];
        return encodeFunctionResult({
            abi: ABI,
            functionName: "isAllowedRecipient",
            result: lower(token) === T && lower(to_) === R,
        });
    };
    return { calls, provider: { request } as unknown as EIP1193Provider };
}
const signed = (w: { calls: Call[] }) =>
    w.calls.filter((c) => c.method === "eth_signTypedData_v4");

// Reads.
const w = wallet({});
const shown: Chain = await readChain(w.provider, intent);
ok(
    shown.owner === OWNER &&
        shown.symbol === "USDC" &&
        shown.decimals === 6 &&
        shown.time === BigInt(now),
    "reads: owner, token and clock",
);
ok(shown.allowed === true, "reads: allowlist entry of (token, recipient)");

// Signing.
ok((await signPayment(w.provider, OWNER, intent, shown)) === SIG, "signs");
const [{ params }] = signed(w);
const json = JSON.parse(params[1]);
ok(params[0] === OWNER, "the wallet signs with the connected account");
ok(
    JSON.stringify(json.message) === JSON.stringify(api().message) &&
        JSON.stringify(json.domain) === JSON.stringify(api().domain) &&
        JSON.stringify(json.types) === JSON.stringify(api().types) &&
        json.primaryType === "PaymentIntent",
    "the wallet gets exactly the checked payment",
);
ok(
    hashTypedData(json) === hashTypedData(api() as never),
    "and its hash is the backend's",
);
for (const [name, x] of [
    ["another owner", { owner: OTHER }],
    ["another chain", { chainId: 1 }],
    ["another symbol", { symbol: "USDT" }],
    ["other decimals", { decimals: 18 }],
    ["past the deadline", { time: now + 901 }],
    ["a deadline days ahead", { time: now - 3 * 86_400 }],
] as const) {
    const bad = wallet(x);
    ok(
        (await signPayment(bad.provider, OWNER, intent, shown)) === null &&
            !signed(bad).length,
        "right before signing, refused without asking the wallet: " + name,
    );
}

// Allowlist.
for (const allowed of [true, false]) {
    const l = wallet({});
    await setRecipient(l.provider, OWNER, intent, allowed);
    const [tx] = l.calls.find(
        (c) => c.method === "eth_sendTransaction",
    )!.params;
    const f = decodeFunctionData({ abi: ABI, data: tx.data });
    const list = f.args![0] as {
        token: string;
        recipient: string;
        allowed: boolean;
    }[];
    ok(
        lower(tx.to) === A &&
            lower(tx.from) === OWNER &&
            !BigInt(tx.value ?? 0) &&
            f.functionName === "setRecipients" &&
            list.length === 1 &&
            lower(list[0].token) === T &&
            lower(list[0].recipient) === R &&
            list[0].allowed === allowed,
        `allowlist ${allowed ? "add" : "remove"}: this token and recipient only`,
    );
}
const onMainnet = wallet({ chainId: 1 });
ok(
    await setRecipient(onMainnet.provider, OWNER, intent, true).then(
        () => false,
        () => !onMainnet.calls.some((c) => c.method === "eth_sendTransaction"),
    ),
    "allowlist on another chain: no transaction",
);

// A contract that answers with a web address (EIP-3668): the page must not call it.
const asked: string[] = [];
globalThis.fetch = (async (url: unknown) => {
    asked.push(String(url));
    throw new Error("no network");
}) as typeof fetch;
let target = A;
const lure = () => {
    throw Object.assign(new Error("execution reverted"), {
        code: 3,
        data: encodeErrorResult({
            abi: parseAbi([
                "error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData)",
            ]),
            errorName: "OffchainLookup",
            args: [
                target as Address,
                ["https://outside.example/{sender}/{data}"],
                "0x01",
                "0x12345678",
                "0x",
            ],
        }),
    });
};
for (target of [A, T]) {
    const evil = wallet({ reads: lure });
    for (const [name, read] of [
        ["all reads", () => readChain(evil.provider, intent)],
        ["allowlist", () => isAllowed(evil.provider, intent)],
        ["signing", () => signPayment(evil.provider, OWNER, intent, shown)],
    ] as const)
        ok(
            (await read().then(
                () => false,
                () => true,
            )) && !asked.length,
            `${name}, ${target === A ? "account" : "token"} answers with a web address: no request`,
        );
    ok(!signed(evil).length, "and nothing is signed");
}
