// What reaches the wallet from the Agents view, with a fake one: limits, allowlist, session key. Run: npm test
import {
    decodeFunctionData,
    encodeErrorResult,
    encodeFunctionResult,
    erc20Abi,
    parseAbi,
    zeroAddress,
    type Address,
    type EIP1193Provider,
    type Hex,
} from "viem";
import {
    isAllowedFor,
    ownsAccount,
    readKeyExpiry,
    readPolicy,
    revokeKey,
    setPolicy,
    setRecipientOf,
} from "../src/chain.ts";
import { A, ok, R, T } from "./fixture.ts";

// Written out again on purpose: the page's own ABI is what is tested.
const ABI = parseAbi([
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
const OWNER = ("0x" + "e5".repeat(20)) as Address;
const OTHER = ("0x" + "f6".repeat(20)) as Address;
const KEY = ("0x" + "9a".repeat(20)) as Address;
const HASH = ("0x" + "22".repeat(32)) as Hex;
const lower = (s?: string) => s?.toLowerCase();

interface Call {
    method: string;
    params: any[];
}
function wallet(
    x: { owner?: Address; chainId?: number; reads?: () => never } = {},
) {
    const calls: Call[] = [];
    const request = async ({ method, params = [] }: Call) => {
        calls.push({ method, params });
        if (method === "eth_chainId")
            return "0x" + (x.chainId ?? 31337).toString(16);
        if (method === "eth_sendTransaction") return HASH;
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
                      result: "USDC",
                  })
                : encodeFunctionResult({
                      abi: erc20Abi,
                      functionName: "decimals",
                      result: 6,
                  });
        }
        if (lower(to) !== A) throw new Error("read from " + to);
        const f = decodeFunctionData({ abi: ABI, data });
        const result: Record<string, unknown> = {
            owner: x.owner ?? OWNER,
            policy: {
                allowed: true,
                maxPerPayment: 100_000_000n,
                maxPerWindow: 500_000_000n,
            },
            sessionKeyExpiry: 1_900_000_000n,
            isAllowedRecipient: true,
        };
        return encodeFunctionResult({
            abi: ABI,
            functionName: f.functionName as "owner",
            result: result[f.functionName] as never,
        });
    };
    return { calls, provider: { request } as unknown as EIP1193Provider };
}
const sent = (w: { calls: Call[] }) =>
    w.calls.filter((c) => c.method === "eth_sendTransaction");
const decode = (w: { calls: Call[] }) => {
    const [tx] = sent(w)[0].params;
    return { tx, f: decodeFunctionData({ abi: ABI, data: tx.data }) };
};
const refusedWith = async (p: Promise<unknown>) =>
    p.then(
        () => false,
        () => true,
    );

// Reads.
const r = wallet();
const pol = await readPolicy(r.provider, A as Address, T as Address);
ok(
    pol.owner === OWNER &&
        pol.symbol === "USDC" &&
        pol.decimals === 6 &&
        pol.caps.allowed &&
        pol.caps.maxPerPayment === 100_000_000n &&
        pol.caps.maxPerWindow === 500_000_000n,
    "reads: owner, policy, token symbol and scale",
);
const eth = await readPolicy(r.provider, A as Address, zeroAddress);
ok(
    eth.symbol === "ETH" && eth.decimals === 18,
    "reads: ETH is ETH with 18 decimals without asking a contract",
);
ok(
    (await readKeyExpiry(r.provider, A as Address, KEY)) === 1_900_000_000n &&
        (await isAllowedFor(
            r.provider,
            A as Address,
            T as Address,
            R as Address,
        )),
    "reads: session key expiry, allowlist entry",
);
ok(
    (await ownsAccount(r.provider, OWNER, A as Address)) &&
        !(await ownsAccount(r.provider, OTHER, A as Address)) &&
        !(await ownsAccount(
            wallet({ chainId: 1 }).provider,
            OWNER,
            A as Address,
        )),
    "owns: the owner on the page's chain only",
);

// Limits.
const caps = { allowed: true, maxPerPayment: 12_500_000n, maxPerWindow: 3n };
const p = wallet();
await setPolicy(p.provider, OWNER, A as Address, T as Address, caps);
{
    const { tx, f } = decode(p);
    const [list] = f.args as unknown as [
        { token: string; policy: typeof caps }[],
    ];
    ok(
        lower(tx.to) === A &&
            lower(tx.from) === OWNER &&
            !BigInt(tx.value ?? 0) &&
            f.functionName === "setPolicies" &&
            list.length === 1 &&
            lower(list[0].token) === T &&
            list[0].policy.allowed === true &&
            list[0].policy.maxPerPayment === 12_500_000n &&
            list[0].policy.maxPerWindow === 3n,
        "limits: this token and these two caps only",
    );
}
for (const [name, x] of [
    ["another owner", { owner: OTHER }],
    ["another chain", { chainId: 1 }],
] as const) {
    const bad = wallet(x);
    ok(
        (await refusedWith(
            setPolicy(bad.provider, OWNER, A as Address, T as Address, caps),
        )) && !sent(bad).length,
        "limits, " + name + ": no transaction",
    );
}

// Allowlist.
for (const allowed of [true, false]) {
    const l = wallet();
    await setRecipientOf(
        l.provider,
        OWNER,
        A as Address,
        T as Address,
        R as Address,
        allowed,
    );
    const { tx, f } = decode(l);
    const [list] = f.args as unknown as [
        { token: string; recipient: string; allowed: boolean }[],
    ];
    ok(
        lower(tx.to) === A &&
            f.functionName === "setRecipients" &&
            list.length === 1 &&
            lower(list[0].token) === T &&
            lower(list[0].recipient) === R &&
            list[0].allowed === allowed,
        `allowlist ${allowed ? "add" : "remove"}: this (token, recipient) only`,
    );
}
{
    const bad = wallet({ owner: OTHER });
    ok(
        (await refusedWith(
            setRecipientOf(
                bad.provider,
                OWNER,
                A as Address,
                T as Address,
                R as Address,
                true,
            ),
        )) && !sent(bad).length,
        "allowlist, another owner: no transaction",
    );
}

// Session key.
const k = wallet();
await revokeKey(k.provider, OWNER, A as Address, KEY);
{
    const { tx, f } = decode(k);
    ok(
        lower(tx.to) === A &&
            f.functionName === "revokeSessionKey" &&
            lower(f.args![0] as string) === KEY,
        "revoke: this key only",
    );
}
for (const x of [{ owner: OTHER }, { chainId: 1 }]) {
    const bad = wallet(x);
    ok(
        (await refusedWith(
            revokeKey(bad.provider, OWNER, A as Address, KEY),
        )) && !sent(bad).length,
        "revoke, wrong wallet or chain: no transaction",
    );
}

// A contract that answers with a web address (EIP-3668): the page must not call it.
const asked: string[] = [];
globalThis.fetch = (async (url: unknown) => {
    asked.push(String(url));
    throw new Error("no network");
}) as typeof fetch;
const lure = () => {
    throw Object.assign(new Error("execution reverted"), {
        code: 3,
        data: encodeErrorResult({
            abi: parseAbi([
                "error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData)",
            ]),
            errorName: "OffchainLookup",
            args: [
                A as Address,
                ["https://outside.example/{sender}/{data}"],
                "0x01",
                "0x12345678",
                "0x",
            ],
        }),
    });
};
const evil = wallet({ reads: lure });
for (const [name, read] of [
    ["policy", () => readPolicy(evil.provider, A as Address, T as Address)],
    ["key", () => readKeyExpiry(evil.provider, A as Address, KEY)],
    ["owner", () => ownsAccount(evil.provider, OWNER, A as Address)],
    [
        "allowlist",
        () =>
            isAllowedFor(
                evil.provider,
                A as Address,
                T as Address,
                R as Address,
            ),
    ],
    [
        "set limits",
        () => setPolicy(evil.provider, OWNER, A as Address, T as Address, caps),
    ],
    ["revoke", () => revokeKey(evil.provider, OWNER, A as Address, KEY)],
] as const)
    ok(
        (await refusedWith(read())) && !asked.length,
        `${name}: the contract answers with a web address: no request`,
    );
ok(!sent(evil).length, "and nothing is sent");
