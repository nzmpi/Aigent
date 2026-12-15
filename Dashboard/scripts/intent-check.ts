// What the page may sign and how it shows money and foreign text. Run: npm test
import { hashTypedData } from "viem";
import {
    briefAmount,
    deadlineOk,
    decodeIntent,
    formatAmount,
    matches,
    plain,
    checkIntent,
    type Intent,
    typedData,
} from "../src/intent.ts";
import { A, api, ok, R, T } from "./fixture.ts";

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
const { request_id: _, ...without } = shown;
ok(!matches(good, without as typeof shown), "a missing request id is refused");
ok(
    !matches(good, { ...shown, account: undefined as unknown as string }),
    "a missing account is refused, not a crash",
);

// The page remembers every payment it showed, not only the open one.
const seen = new Map<string, Intent>();
const answer = (recipient = R) => ({
    ...shown,
    recipient,
    typed_data: { ...api(), message: { ...api().message, recipient } },
});
const open = (id: string, a = answer(), row?: typeof shown) =>
    checkIntent(seen, id, a, row, 31337);
ok(open("a")?.recipient === R, "first shown: accepted");
ok(!open("a", answer(T)), "changed while open: refused");
ok(open("b", answer(T))?.recipient === T, "another payment is opened");
ok(!open("a", answer(T)), "changed, after another one was open: still refused");
ok(open("a")?.recipient === R, "back to what was shown: accepted");
ok(
    !open("a", { ...answer(), recipient: T }) &&
        !open("c", { ...answer(), recipient: T }),
    "typed data that differs from the screen: refused",
);
ok(
    !open("c", answer(), { ...shown, amount: "1" }) &&
        open("c", answer(), shown),
    "typed data that differs from the queue: refused",
);
const later = answer();
later.typed_data.message.deadline = "1800000001";
ok(!open("a", later), "a changed deadline is another payment");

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
for (const [raw, dec] of [
    [undefined, 6],
    [1, 6],
    ["1", -1],
    ["1", 1.5],
    ["1", 1e9],
] as const)
    ok(formatAmount(raw as string, dec) === "?", `amount ${raw} (${dec}): ?`);
ok(
    formatAmount(MAX.toString(), 18).replace(/[,.]/g, "") === MAX.toString(),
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
// Invisible or blank: fillers, joiner, variation selectors, Mongolian selectors, braille blank, tags.
for (const c of [
    0x115f, 0x1160, 0x3164, 0xffa0, 0x034f, 0xfe00, 0xfe0f, 0x180b, 0x180d,
    0x2800, 0x200d, 0x2060, 0xe0041, 0xe0100,
])
    ok(
        plain(`a${String.fromCodePoint(c)}b`) === "a\ufffdb",
        `marked: U+${c.toString(16)}`,
    );
ok(plain(undefined) === "", "no text: empty, not a crash");
