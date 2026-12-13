// What an error may put in a stored reason (errText) and in a log (errLog). Signatures are made up.
import { DrizzleQueryError } from "drizzle-orm";
import { DatabaseError } from "pg";
import {
    BaseError,
    concatHex,
    ContractFunctionExecutionError,
    HttpRequestError,
    keccak256,
    parseAbi,
    RpcRequestError,
    toHex,
} from "viem";
import { errLog, errText } from "../src/errors.js";
import { ok } from "./lib/harness.js";

const r = keccak256(toHex("r")).slice(2);
const s = keccak256(toHex("s")).slice(2);
const sig = `0x${r}${s}1b` as const;
const raw = concatHex(["0x02f8b4", sig, keccak256(toHex("rest"))]);
const hash = keccak256(toHex("tx"));
const url = "http://127.0.0.1:8545";
// No half of the signature in any case, and no long hex at all.
const clean = (text: string) => {
    const t = text.toLowerCase();
    return !t.includes(r) && !t.includes(s) && !/[0-9a-f]{65}/.test(t);
};
const frame = /\n {4}at .*errors-check\.ts:\d+:\d+/;
const node = (message: string) =>
    new RpcRequestError({
        body: { method: "eth_sendRawTransaction", params: [raw] },
        error: { code: -32000, message },
        url,
    });

// 1. Stack: the message is removed before the frames are picked.
const tricky = new Error(
    `first line\n    at fake (${sig.slice(0, 66)}:1:1)\n    at fake (file:///x-${s}.ts:1:1)\n    at fake (/x.ts:1:1)`,
);
ok(
    frame.test(errLog(tricky)) &&
        errLog(tricky).split("at fake").length === 4 && // three times in the message itself, never as a frame
        clean(errLog(tricky)),
    "stack: real frames, none from the message",
);
const changed = new Error(`old x\n    at fake (/${r}.ts:1:1)`);
void changed.stack; // fixes its text now: tsx builds it on first use
for (const m of ["new", "old", ""]) {
    changed.message = m;
    ok(
        !errLog(changed).includes("at "),
        `stack: message changed to "${m}" after the throw, no frame can be trusted`,
    );
}
changed.message = "old x";
ok(
    clean(errLog(changed)) && frame.test(errLog(changed)),
    "stack: message cut to its first line, the rest is not taken as a frame",
);
const plain = new Error("boom");
plain.stack += "\n    note";
ok(!errLog(plain).includes("note"), "stack: only frame lines");

// 2. Drizzle: the query, never the parameters.
const pg = new DatabaseError("duplicate key value", 1, "error");
pg.detail = `Failing row contains (${sig}, detail).`;
pg.where = `COPY where ${hash}`;
const query = 'update "payment_requests" set "owner_sig" = $1 where "id" = $2';
const drizzle = new DrizzleQueryError(query, [sig, "param-id"], pg);
const dl = errLog(drizzle);
ok(
    dl.startsWith("duplicate key value\n") &&
        dl.includes(`query: ${query}`) &&
        frame.test(dl),
    "drizzle: cause, query with placeholders and frames are logged",
);
ok(
    clean(dl) && !/params|param-id/.test(dl),
    "drizzle: no parameters in the log",
);

// 3. Postgres: never detail or where.
ok(
    errLog(pg).startsWith("duplicate key value\n") &&
        !/Failing row|COPY|\[cut\]/.test(errLog(pg) + dl),
    "postgres: no detail, no where",
);

// 4. viem: the node's answer, without anything that could be a signature.
const funds = "insufficient funds for gas * price + value";
const said = (x: string) => errLog(node(`${funds}: ${x} end`));
const useful = said(`balance 0, tx cost 21000000000000, tx ${hash}`);
ok(
    useful.includes(
        `details: ${funds}: balance 0, tx cost 21000000000000, tx ${hash} end`,
    ) && frame.test(useful),
    "viem: the node's answer is logged, a hash stays readable",
);
ok(
    !/Request body|eth_sendRawTransaction/.test(useful),
    "viem: no request body in the log",
);
for (const [name, x] of [
    ["signature", sig],
    ["raw transaction", raw],
] as const)
    for (const [form, v] of [
        ["0x", x],
        ["no 0x", x.slice(2)],
        ["upper case", "0X" + x.slice(2).toUpperCase()],
        ["upper case, no 0x", x.slice(2).toUpperCase()],
        ["in JSON", JSON.stringify({ params: [x] })],
    ] as const) {
        const l = said(v);
        ok(
            clean(l) && l.includes(funds) && l.includes("[cut]"),
            `details: ${name} cut (${form})`,
        );
    }
const bytes = Buffer.from(sig.slice(2), "hex");
const short = `0x${"ab".repeat(31)}`; // a leading zero byte dropped
for (const [name, v, leak] of [
    ["r and s apart", `r: 0x${r}, s: 0x${s}, v: 27`, s],
    [
        "r and s apart, upper case",
        `r: 0x${r.toUpperCase()}, s: 0x${s.toUpperCase()}`,
        s.toUpperCase(),
    ],
    ["r and s without 0x", `{"r":"${r}","s":"${s}"}`, r],
    ["s with zeros dropped", `r: 0x${r}, s: ${short}`, short.slice(2)],
    ["decimal r", `r: ${BigInt("0x" + r)}`, String(BigInt("0x" + r))],
    [
        "line breaks",
        sig
            .slice(2)
            .match(/.{1,32}/g)!
            .join("\n"),
        r.slice(0, 32),
    ],
    [
        "escaped line breaks",
        sig
            .slice(2)
            .match(/.{1,32}/g)!
            .join("\\n"),
        s.slice(0, 32),
    ],
    ["base64", bytes.toString("base64"), bytes.toString("base64").slice(0, 60)],
    [
        "base64url",
        bytes.toString("base64url"),
        bytes.toString("base64url").slice(0, 60),
    ],
    [
        "byte array",
        `[${[...bytes].join(", ")}]`,
        [...bytes.subarray(0, 9)].join(", "),
    ],
] as const) {
    const l = said(v);
    ok(
        clean(l) && !l.includes(leak) && l.includes(funds),
        "details: cut, " + name,
    );
}

const t0 = Date.now();
said("0x" + "ab".repeat(100_000));
ok(Date.now() - t0 < 1000, "details: long calldata is cut fast");

// 5. Causes: the same rules at every level.
const http = new HttpRequestError({
    body: { params: [raw] },
    url,
    details: `nonce too low: ${sig}`,
});
const contract = new ContractFunctionExecutionError(http, {
    abi: parseAbi(["function pay(bytes)"]),
    args: [sig],
    functionName: "pay",
});
for (const [name, cause, want] of [
    ["drizzle", drizzle, `query: ${query}`],
    ["viem", node(`nonce too low: ${sig}`), "details: nonce too low: [cut]"],
    ["viem in viem", contract, "details: nonce too low: [cut]"],
] as const) {
    const l = errLog(
        new Error("outer", { cause: new Error("middle", { cause }) }),
    );
    ok(
        l.startsWith("outer\n") &&
            l.includes("caused by: middle\n") &&
            l.includes(want) &&
            clean(l) &&
            !/params|Failing row|Request body|args:/.test(l),
        `cause of a cause (${name}): useful and clean`,
    );
}
const loop = new Error("loop");
loop.cause = loop;
ok(errLog(loop).split("caused by").length === 6, "a cause loop ends");
const copied = new Error(`wrapped ${drizzle.message}`);
ok(clean(errLog(copied)), "a message copied into a plain error is cut too");
ok(clean(errLog(sig)) && errLog("text") === "text", "a thrown string");

// 7. errText, for reason and last_error, stays short.
ok(
    errText(drizzle) === "duplicate key value" &&
        errText(contract) === "HTTP request failed." &&
        errText(node(funds)) === "RPC Request failed." &&
        node(funds) instanceof BaseError,
    "errText: no frame, no query, no node details",
);
