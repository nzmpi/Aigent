// What the page may sign and how it shows money and foreign text. Run: npm test
import { hashTypedData } from "viem";
import {
    briefAmount,
    deadlineOk,
    decodeIntent,
    formatAmount,
    matches,
    plain,
    sameIntent,
    typedData,
} from "../src/intent.ts";

const ok = (c: unknown, m: string) => {
    if (!c) throw new Error("FAIL " + m);
    console.log("ok  " + m);
};
const A = "0x" + "a1".repeat(20);
const T = "0x" + "b2".repeat(20);
const R = "0x" + "c3".repeat(20);
// As GET /api/approvals/:id returns it.
const api = () => ({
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
type Api = ReturnType<typeof api>;

const good = decodeIntent(api(), 31337)!;
ok(
    good.amount === 1_250_000_000n && good.recipient === R,
    "valid typed data decodes",
);
ok(
    hashTypedData(typedData(31337, good) as never) ===
        hashTypedData(api() as never),
    "what we sign has the hash of what we checked",
);
const upper = api();
upper.message.recipient = "0x" + "C3".repeat(20);
upper.domain.verifyingContract = "0x" + "A1".repeat(20);
ok(decodeIntent(upper, 31337)?.recipient === R, "address case does not matter");

const bad: [string, (t: Api) => unknown][] = [
    ["nothing", () => null],
    ["a string", () => "PaymentIntent"],
    ["another primary type", (t) => void (t.primaryType = "Permit")],
    ["another chain", (t) => void (t.domain.chainId = 1)],
    [
        "the chain id as text",
        (t) => Object.assign(t.domain, { chainId: "31337" }),
    ],
    ["another contract name", (t) => void (t.domain.name = "USD Coin")],
    ["another version", (t) => void (t.domain.version = "2")],
    ["another contract", (t) => void (t.domain.verifyingContract = T)],
    ["a domain salt", (t) => Object.assign(t.domain, { salt: "0x00" })],
    ["no domain", (t) => Object.assign(t, { domain: undefined })],
    ["an extra message field", (t) => Object.assign(t.message, { note: "x" })],
    [
        "a missing field",
        (t) => Object.assign(t.message, { deadline: undefined }),
    ],
    ["an extra type", (t) => Object.assign(t.types, { Permit: [] })],
    ["fields in another order", (t) => void t.types.PaymentIntent.reverse()],
    ["a renamed field", (t) => void (t.types.PaymentIntent[3].name = "fee")],
    [
        "another field type",
        (t) => void (t.types.PaymentIntent[3].type = "int256"),
    ],
    ["an extra top key", (t) => Object.assign(t, { extra: 1 })],
    [
        "a numeric amount",
        (t) => Object.assign(t.message, { amount: 1250000000 }),
    ],
    ["a hex amount", (t) => void (t.message.amount = "0x10")],
    ["a negative amount", (t) => void (t.message.amount = "-1")],
    ["a zero amount", (t) => void (t.message.amount = "0")],
    ["an amount over uint256", (t) => void (t.message.amount = "9".repeat(78))],
    ["a short address", (t) => void (t.message.recipient = "0xc3")],
    ["an address with a line break", (t) => void (t.message.recipient += "\n")],
    ["a short request id", (t) => void (t.message.requestId = "0x01")],
];
for (const [name, change] of bad) {
    const t = api();
    const r = change(t);
    // Object.assign returns its target, a replacement (null, text) is meant as is.
    const raw = name === "nothing" || name === "a string" ? r : t;
    ok(decodeIntent(raw, 31337) === null, "refused: " + name);
}

const shown = {
    account: A.toUpperCase().replace("0X", "0x"),
    token: T,
    recipient: R,
    amount: "1250000000",
    request_id: good.requestId,
};
ok(matches(good, shown), "the shown payment matches");
for (const [k, v] of Object.entries({
    account: T,
    token: A,
    recipient: A,
    amount: "1250000001",
    request_id: "0x" + "d5".repeat(32),
}))
    ok(!matches(good, { ...shown, [k]: v }), "differs from the screen: " + k);
ok(
    sameIntent(good, { ...good }) &&
        !sameIntent(good, { ...good, deadline: good.deadline + 1n }),
    "a changed deadline is another intent",
);
ok(
    deadlineOk(good, good.deadline) &&
        deadlineOk(good, good.deadline - 87_000n) &&
        !deadlineOk(good, good.deadline + 1n) &&
        !deadlineOk(good, good.deadline - 90_000n),
    "deadline: not past, at most about a day ahead",
);

const MAX = 2n ** 256n - 1n;
for (const [raw, dec, want] of [
    ["1250000000", 6, "1,250.00"],
    ["1", 6, "0.000001"],
    ["1234567", 6, "1.234567"],
    ["100000", 6, "0.10"],
    ["9007199254740993000001", 6, "9,007,199,254,740,993.000001"],
    ["1000000000000000001", 18, "1.000000000000000001"],
    ["1234", undefined, "1,234"],
    ["1234", 0, "1,234"],
    ["1e3", 6, "?"],
] as const)
    ok(formatAmount(raw, dec) === want, `amount ${raw} (${dec}) = ${want}`);
ok(
    formatAmount(MAX, 18).replace(/[,.]/g, "") === MAX.toString(),
    "max uint256: every digit kept",
);

ok(
    briefAmount("200000000000000001", 18) === "0.200000\u2026" &&
        briefAmount("1234567890123456", 6) === "1,234,567,890.123456",
    "in lists only long decimals are cut, and it shows",
);

ok(
    plain("a\u202eb\u200bc\u0000d\u2066e\u2028f\ufeff\tg") ===
        "a\ufffdb\ufffdc\ufffdd\ufffde\ufffdf\ufffd\ufffdg",
    "direction, invisible and control characters become a mark",
);
ok(
    plain("a\r\n\n\n\n\nb\u00e9 \u05d0 <b>") === "a\n\nb\u00e9 \u05d0 <b>",
    "line breaks: at most two in a row, other text unchanged",
);
