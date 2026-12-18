// Approvals on anvil + real Postgres, through the HTTP API: over-cap request -> owner signature -> payWithApproval
// -> ledger, and every way to pay twice or pay something else. Needs `anvil`, `forge` and DATABASE_URL.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { eq, sql } from "drizzle-orm";
import Fastify from "fastify";
import {
    createPublicClient,
    createTestClient,
    createWalletClient,
    custom,
    decodeFunctionData,
    http,
    keccak256,
    parseEther,
    toHex,
    zeroAddress,
    type Abi,
    type Address,
    type Hex,
    type PublicClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { buildApp } from "../src/app.js";
import { simulateApproval, typedIntent } from "../src/chain/account.js";
import * as s from "../src/db/schema.js";
import {
    approvalIntent,
    approve,
    getApproval,
    sweepExpired,
} from "../src/services/approvals.js";
import {
    executeOnce,
    MAX_ATTEMPTS,
    submitQueued,
    tendRelayers,
    type ExecOpts,
} from "../src/services/executor.js";
import { intakePayment } from "../src/services/intake.js";
import { createKey, importKey } from "../src/services/keystore.js";
import { accountBalance } from "../src/services/ledger.js";
import { watchOnce } from "../src/services/watcher.js";
import { freshDb, ok, rejects } from "./lib/harness.js";

const CONF = 3;
const PW = "x".repeat(32);

const port = await new Promise<number>((res) => {
    const srv = createServer().listen(0, "127.0.0.1", () => {
        const p = (srv.address() as { port: number }).port;
        srv.close(() => res(p));
    });
});
execFileSync("forge", ["build"], { cwd: "../Foundry", stdio: "ignore" });
const art = (name: string, file = name) => {
    const j = JSON.parse(
        readFileSync(`../Foundry/out/${file}.sol/${name}.json`, "utf8"),
    );
    return { abi: j.abi as Abi, bytecode: j.bytecode.object as Hex };
};
const anvil = spawn("anvil", ["--port", String(port), "--silent"], {
    stdio: "ignore",
});
const transport = http(`http://127.0.0.1:${port}`);
const pub = createPublicClient({ transport }) as PublicClient;
const test = createTestClient({ chain: foundry, mode: "anvil", transport });
for (let i = 0; ; i++) {
    try {
        await pub.getBlockNumber();
        break;
    } catch (e) {
        if (i > 50) throw e;
        await new Promise((r) => setTimeout(r, 100));
    }
}

const { db, url, drop } = await freshDb();
const log = { error: (...a: unknown[]) => console.log("  log:", ...a) };
const app = buildApp(undefined, {
    db,
    client: pub,
    chainId: foundry.id,
});
// The real logger, writing here. `said` is the text of the only line since the last call.
const out: string[] = [];
const logger = Fastify({
    logger: { stream: { write: (l: string) => void out.push(l) } },
}).log;
app.addHook("onRequest", async (req) => {
    if (req.method === "POST") Object.assign(req, { log: logger });
});
const said = () => {
    const l = out.filter((x) => JSON.parse(x).level === 50);
    out.length = 0;
    if (l.length !== 1) throw new Error(`FAIL ${l.length} error log lines`);
    return { line: l[0], msg: JSON.parse(l[0]).msg as string };
};
const FRAME = /\n {4}at .*:\d+:\d+/;
try {
    const [funder, recipient, stranger] = (await test.request({
        method: "eth_accounts",
    } as never)) as Address[];
    // The owner is a key this check holds, so it signs exactly the JSON the API returns.
    const owner = privateKeyToAccount(generatePrivateKey());
    const other = privateKeyToAccount(generatePrivateKey());
    const W = createWalletClient({ chain: foundry, transport });
    const wait = (hash: Hex) => pub.waitForTransactionReceipt({ hash });
    const send = async (
        account: Address | typeof owner,
        address: Address,
        abi: Abi,
        functionName: string,
        args: unknown[],
    ) =>
        wait(
            await W.writeContract({
                account,
                address,
                abi,
                functionName,
                args,
            }),
        );
    const fund = async (to: Address, eth = "10") =>
        wait(
            await W.sendTransaction({
                account: funder,
                to,
                value: parseEther(eth),
            }),
        );
    const deploy = async (name: string, file = name, args: unknown[] = []) =>
        (
            await wait(
                await W.deployContract({
                    account: funder,
                    ...art(name, file),
                    args,
                }),
            )
        ).contractAddress!;
    const usdc = await deploy("MockUSDC");
    const factory = await deploy("AgentAccountFactory");
    const acctAbi = art("AgentAccount").abi;
    const usdcAbi = art("MockUSDC").abi;
    const U = usdc.toLowerCase();
    const mine = (n: number) => test.mine({ blocks: n });
    const watch = () =>
        watchOnce(db, pub, {
            usdc,
            factory,
            confirmations: CONF,
            fromBlock: 0n,
        });
    const confirm = async () => {
        await mine(CONF + 1);
        await watch();
    };
    const blockTime = async () =>
        (await pub.getBlock({ blockTag: "latest" })).timestamp;
    // 01:00 UTC, so a run near midnight cannot cross a window.
    await test.setNextBlockTimestamp({
        timestamp: ((await blockTime()) / 86_400n + 1n) * 86_400n + 3600n,
    });
    await mine(1);

    const session = generatePrivateKey();
    const sessionAcc = privateKeyToAccount(session);
    await importKey(db, "session", session, PW);
    await fund((await createKey(db, "relayer", PW)) as Address);
    await fund(owner.address);

    // An agent with a deployed, funded account: USDC cap 100 per payment, 1000 per window.
    const mkAgent = async (name: string, by: Address | typeof owner) => {
        const addr = typeof by === "string" ? by : by.address;
        const agentId = keccak256(toHex(name));
        const [agent] = await db
            .insert(s.agents)
            .values({ agentId, name, owner: addr.toLowerCase() })
            .returning();
        const f = art("AgentAccountFactory").abi;
        await send(funder, factory, f, "deploy", [addr, agentId, 1n]);
        const address = (await pub.readContract({
            address: factory,
            abi: f,
            functionName: "predict",
            args: [addr, agentId, 1n],
        })) as Address;
        const policy = {
            allowed: true,
            maxPerPayment: 100n,
            maxPerWindow: 1000n,
        };
        await send(by, address, acctAbi, "setPolicies", [
            [
                { token: usdc, policy },
                { token: zeroAddress, policy },
            ],
        ]);
        await send(by, address, acctAbi, "setRecipients", [
            [{ token: usdc, recipient, allowed: true }],
        ]);
        await send(by, address, acctAbi, "addSessionKey", [
            sessionAcc.address,
            2n ** 40n,
        ]);
        await send(funder, usdc, usdcAbi, "mint", [address, 100_000n]);
        await fund(address, "1");
        await confirm();
        const [row] = await db
            .select()
            .from(s.accounts)
            .where(eq(s.accounts.address, address.toLowerCase()));
        return { agentId: agent.id, id: row.id, address };
    };
    const A = await mkAgent("alpha", owner);

    const o: ExecOpts = {
        chainId: foundry.id,
        stuckMs: 3_600_000,
        intentTtlSeconds: 3600,
        receivedGraceMs: 3_600_000,
        pw: PW,
    };
    const execute = () => executeOnce(db, pub, o, log);
    let k = 0;
    const ask = async (
        x: {
            amount?: bigint;
            to?: string;
            token?: string;
            key?: string;
            acct?: typeof A;
            purpose?: string;
        } = {},
    ) =>
        intakePayment(
            db,
            {
                agentId: (x.acct ?? A).agentId,
                accountId: (x.acct ?? A).id,
                idempotencyKey: x.key ?? "k" + k++,
                token: x.token ?? U,
                recipient: x.to ?? recipient,
                amount: x.amount ?? 250n,
                purpose: x.purpose ?? "test",
            },
            await blockTime(),
        );
    const row = async (id: string) =>
        (
            await db
                .select()
                .from(s.paymentRequests)
                .where(eq(s.paymentRequests.id, id))
        )[0];
    const state = async (id: string) => (await row(id)).state;
    const txOf = async (id: string) =>
        (
            await db
                .select()
                .from(s.relayerTxs)
                .where(eq(s.relayerTxs.paymentId, id))
        )[0];
    const jobsOf = (id: string) =>
        db
            .select()
            .from(s.jobs)
            .where(sql`${s.jobs.payload}->>'paymentId' = ${id}`);
    const paid = async (requestId: string) =>
        pub.getContractEvents({
            abi: acctAbi,
            eventName: "Paid",
            args: { requestId },
            fromBlock: 0n,
        }) as Promise<{ args?: Record<string, unknown> }[]>;
    const expire = (id: string) =>
        db
            .update(s.paymentRequests)
            .set({ approvalExpiresAt: sql`clock_timestamp()` })
            .where(eq(s.paymentRequests.id, id));

    const get = async (path = "") =>
        (
            await app.inject({ method: "GET", url: "/api/approvals" + path })
        ).json();
    const post = async (
        path: string,
        payload?: object,
        headers: Record<string, string> = {},
    ) => {
        const r = await app.inject({
            method: "POST",
            url: "/api/approvals/" + path,
            payload,
            headers,
        });
        return { status: r.statusCode, body: r.json() };
    };
    // Signs the API's typed_data as it came over the wire, as a wallet would.
    const sign = async (id: string, by = owner, message = {}) => {
        const t = (await get("/" + id)).typed_data;
        return by.signTypedData({
            ...t,
            message: { ...t.message, ...message },
        });
    };
    const accept = async (id: string, signature?: Hex) =>
        post(id + "/approve", { signature: signature ?? (await sign(id)) });
    const reserved = async () =>
        JSON.stringify(await db.select().from(s.reservations), (_, v) =>
            typeof v === "bigint" ? v.toString() : v,
        );
    const spent = () =>
        pub.readContract({
            address: A.address,
            abi: acctAbi,
            functionName: "spentInWindow",
            args: [usdc],
        });

    // 1. End to end. A normal payment first, so the window spend is not just zero.
    const p0 = await ask({ amount: 40n });
    await execute();
    await confirm();
    ok((await state(p0.id)) === "confirmed", "session path still works");
    const [res0, spent0, bal0] = [
        await reserved(),
        await spent(),
        await accountBalance(db, A.id, U),
    ];
    const t0 = await blockTime();
    const p1 = await ask({ amount: 250n, purpose: "<b>pay me</b>" });
    ok(
        p1.state === "awaiting_approval" &&
            p1.approvalDeadline! - t0 >= 1500n && // 15 min to approve + 10 min to land
            p1.approvalDeadline! - t0 < 1530n &&
            Math.abs(p1.approvalExpiresAt!.getTime() - Date.now() - 900_000) <
                30_000,
        "over cap: waits, expires in 15 min, chain deadline leaves time to land",
    );
    await execute();
    ok(
        (await state(p1.id)) === "awaiting_approval" &&
            !(await jobsOf(p1.id)).length,
        "nothing is sent before approval",
    );
    const list = (await get()).approvals;
    ok(
        list.length === 1 &&
            list[0].id === p1.id &&
            list[0].agent === "alpha" &&
            list[0].amount === "250" &&
            list[0].reason === "over_payment_cap" &&
            list[0].new_recipient === false &&
            list[0].max_per_payment === "100" &&
            list[0].untrusted_purpose === "<b>pay me</b>" &&
            list[0].owner === owner.address.toLowerCase(),
        "list: fields for the queue",
    );
    const d1 = await get("/" + p1.id);
    ok(
        d1.simulation.ok === true &&
            BigInt(d1.simulation.balance_before) === bal0 &&
            BigInt(d1.simulation.balance_after) === bal0 - 250n,
        "detail: simulated without a signature, balance before and after",
    );
    ok(
        !JSON.stringify(d1).includes("owner_sig") &&
            d1.typed_data.message.amount === "250" &&
            d1.typed_data.types.EIP712Domain.length === 4,
        "detail: typed data as JSON",
    );
    const sig1 = await sign(p1.id);
    const a1 = await accept(p1.id, sig1);
    ok(
        a1.status === 200 &&
            a1.body.state === "queued" &&
            (await state(p1.id)) === "queued" &&
            (await jobsOf(p1.id)).length === 1,
        "approve: queued with one job",
    );
    ok(
        !JSON.stringify([await get("/" + p1.id), await get()]).includes(
            sig1.slice(2),
        ),
        "the API never returns the signature",
    );
    await execute();
    const call = decodeFunctionData({
        abi: acctAbi,
        data: (await txOf(p1.id)).data as Hex,
    });
    ok(
        call.functionName === "payWithApproval" && call.args![1] === sig1,
        "executor sends payWithApproval with the owner's signature",
    );
    await confirm();
    const ev = await paid(p1.requestId);
    ok(
        (await state(p1.id)) === "confirmed" &&
            ev.length === 1 &&
            ev[0].args!.approved === true &&
            ev[0].args!.amount === 250n,
        "confirmed: one Paid event, approved, the signed amount",
    );
    ok(
        (await accountBalance(db, A.id, U)) === bal0 - 250n,
        "ledger: payment posted",
    );
    ok(
        (await reserved()) === res0 && (await spent()) === spent0,
        "window spend unchanged in the database and onchain (D3)",
    );

    // 2. A used requestId pays never again: second approval, replay of both kinds of signature.
    ok(
        (await accept(p1.id, sig1)).body.error === "not_pending",
        "approve after payment: 409",
    );
    const i1 = approvalIntent(await getApproval(db, p1.id));
    ok(
        (await simulateApproval(pub, i1, sig1)) === "AlreadyUsed",
        "same owner signature again: AlreadyUsed",
    );
    const small = { ...i1, amount: 1n };
    const sessionSig = await sessionAcc.signTypedData(
        typedIntent(foundry.id, small),
    );
    const bySession = (i: typeof i1, sig: Hex) =>
        pub.simulateContract({
            address: A.address,
            abi: acctAbi,
            functionName: "pay",
            args: [i, sig],
        });
    ok(
        await bySession(small, sessionSig).then(
            () => false,
            (e) => String(e).includes("AlreadyUsed"),
        ),
        "session key with the same requestId: AlreadyUsed",
    );

    // 3. Signatures of anything else are refused, and nothing is queued or stored.
    const p3 = await ask({ amount: 300n });
    const q3 = await ask({ amount: 300n });
    for (const [name, sig] of [
        ["another key", await sign(p3.id, other)],
        ["another amount", await sign(p3.id, owner, { amount: "301" })],
        [
            "another recipient",
            await sign(p3.id, owner, { recipient: stranger }),
        ],
        ["another deadline", await sign(p3.id, owner, { deadline: "1" })],
        ["another request", await sign(q3.id)],
        ["empty", "0x"],
    ] as const) {
        const r = await accept(p3.id, sig as Hex);
        ok(
            r.status === 400 && r.body.error === "bad_signature",
            "signature refused: " + name,
        );
    }
    const extra = await post(p3.id + "/approve", {
        signature: await sign(p3.id),
        amount: "1",
    });
    ok(extra.status === 400, "extra fields in the body: 400");
    const r3 = await row(p3.id);
    ok(
        r3.state === "awaiting_approval" &&
            r3.ownerSig === null &&
            !(await jobsOf(p3.id)).length,
        "after refused signatures: still waiting, nothing stored",
    );

    // 4. Host and Origin, as for /mcp.
    const rej = p3.id + "/reject";
    for (const [name, h] of [
        ["foreign Origin", { origin: "https://evil.example" }],
        ["null Origin", { origin: "null" }],
        ["foreign Host", { host: "evil.example" }],
    ] as const)
        ok((await post(rej, undefined, h)).status === 403, "403: " + name);
    for (const site of ["same-site", "cross-site"])
        ok(
            (await post(rej, undefined, { "sec-fetch-site": site })).status ===
                403,
            `403: ${site} page, also on another localhost port`,
        );
    ok((await state(p3.id)) === "awaiting_approval", "403s changed nothing");
    for (const site of ["same-origin", "none"])
        ok(
            (
                await app.inject({
                    method: "GET",
                    url: "/api/approvals",
                    headers: { "sec-fetch-site": site },
                })
            ).statusCode === 200,
            "passes: Sec-Fetch-Site " + site,
        );
    const local = await app.inject({
        method: "GET",
        url: "/api/approvals",
        headers: { origin: "http://localhost:5173" },
    });
    ok(
        local.statusCode === 200 &&
            !local.headers["access-control-allow-origin"],
        "localhost Origin passes, no CORS headers",
    );

    // 5. Reject: final, and the signature is useless afterwards.
    const sig3 = await sign(p3.id);
    ok((await post(rej)).body.state === "rejected", "reject");
    ok(
        (await row(p3.id)).reason === "owner_rejected" &&
            (await accept(p3.id, sig3)).body.error === "not_pending" &&
            (await post(rej)).body.error === "not_pending",
        "approve or reject after reject: 409",
    );
    ok(
        (await ask({ amount: 300n, key: p3.idempotencyKey })).state ===
            "rejected",
        "the agent asking again with the same key gets the rejection",
    );
    ok(
        (await post("00000000-0000-4000-8000-000000000000/reject")).status ===
            404 &&
            (await post(p0.id + "/reject")).status === 404 &&
            (await post("nope/reject")).status === 400,
        "unknown id, a request that needed no approval: 404; bad id: 400",
    );

    // 6. Expiry. Late loses with and without the sweep.
    const sigQ = await sign(q3.id);
    await expire(q3.id);
    ok(
        (await accept(q3.id, sigQ)).body.error === "expired" &&
            (await post(q3.id + "/reject")).body.error === "expired",
        "approve or reject after expiry, before the sweep: 409",
    );
    await execute(); // the sweep is part of every executor pass
    ok(
        (await state(q3.id)) === "expired" &&
            (await accept(q3.id, sigQ)).body.error === "expired" &&
            (await row(q3.id)).ownerSig === null,
        "sweep: expired; a late signature is not stored",
    );
    const lockWait = async () => {
        for (;;) {
            const { rows } = await db.execute(
                sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
            );
            if (rows.length) return;
            await new Promise((r) => setTimeout(r, 10));
        }
    };
    // The approval waits for the account lock while the time runs out.
    const p6 = await ask();
    const sig6 = await sign(p6.id);
    let late: ReturnType<typeof accept>;
    await db.transaction(async (tx) => {
        await tx
            .select()
            .from(s.accounts)
            .where(eq(s.accounts.id, A.id))
            .for("update");
        late = accept(p6.id, sig6);
        await lockWait();
        await tx
            .update(s.paymentRequests)
            .set({ approvalExpiresAt: sql`clock_timestamp()` })
            .where(eq(s.paymentRequests.id, p6.id));
    });
    ok(
        (await late!).body.error === "expired" && !(await jobsOf(p6.id)).length,
        "expired while the approval waited for the lock: late loses",
    );
    // The other way round: the sweep waits for a row that an approval is moving to queued.
    const p7 = await ask();
    await expire(p7.id);
    let sweep: Promise<unknown>;
    await db.transaction(async (tx) => {
        await tx
            .update(s.paymentRequests)
            .set({ state: "queued" })
            .where(eq(s.paymentRequests.id, p7.id));
        sweep = sweepExpired(db).execute();
        await lockWait();
    });
    await sweep!;
    ok(
        (await state(p7.id)) === "queued",
        "approval committed first: the sweep leaves it",
    );
    // Per-agent time, kept by requests that already exist.
    const before = (await ask()).approvalDeadline!;
    await db
        .update(s.agents)
        .set({ approvalTtlSeconds: 60 })
        .where(eq(s.agents.id, A.agentId));
    const short = await ask();
    ok(
        before - short.approvalDeadline! > 800n &&
            short.approvalExpiresAt!.getTime() < Date.now() + 61_000,
        "expiry is per agent",
    );
    await db
        .update(s.agents)
        .set({ approvalTtlSeconds: 900 })
        .where(eq(s.agents.id, A.agentId));

    // 7. Races: approve x3, reject and the sweep at once. One outcome, at most one job, paid iff approved.
    const racers = [];
    for (let i = 0; i < 12; i++) racers.push(await ask({ amount: 201n }));
    const wins = await Promise.all(
        racers.map(async (p, i) => {
            const sig = await sign(p.id);
            const all = await Promise.all([
                accept(p.id, sig),
                accept(p.id, sig),
                accept(p.id, sig),
                ...(i % 3 === 1 ? [post(p.id + "/reject")] : []),
                ...(i % 3 === 2
                    ? [
                          expire(p.id)
                              .then(() => sweepExpired(db))
                              .then(() => ({ status: 0, body: {} })),
                      ]
                    : []),
            ]);
            return all.filter((r) => r.status === 200).length;
        }),
    );
    let one = true;
    for (const [i, p] of racers.entries()) {
        const st = await state(p.id);
        const jobs = (await jobsOf(p.id)).length;
        if (wins[i] !== (st === "expired" ? 0 : 1)) one = false;
        if (jobs !== (st === "queued" ? 1 : 0)) one = false;
        if (i % 3 === 0 && st !== "queued") one = false;
    }
    ok(one, "races: one winner each, a job only for an approval");
    const queued = [];
    for (const p of racers)
        if ((await state(p.id)) === "queued") queued.push(p.id);
    await Promise.all(
        Array.from({ length: 4 }, () => submitQueued(db, pub, o, log)),
    );
    await submitQueued(db, pub, o, log);
    await confirm();
    let exact = true;
    for (const p of racers)
        if (
            (await paid(p.requestId)).length !== (queued.includes(p.id) ? 1 : 0)
        )
            exact = false;
    ok(exact, "races: every approved payment paid once, no other");

    // 8. A stray submit job for a request nobody approved pays nothing.
    const p8 = await ask();
    await db
        .insert(s.jobs)
        .values({ type: "submit_payment", payload: { paymentId: p8.id } });
    await execute();
    ok(
        (await state(p8.id)) === "awaiting_approval" && !(await txOf(p8.id)),
        "stray job without approval: not sent",
    );

    // 9. New recipient and ETH; an approval that cannot pay is refused and can be retried.
    const eth0 = await pub.getBalance({ address: stranger });
    const p9 = await ask({ token: zeroAddress, to: stranger, amount: 7n });
    const d9 = await get("/" + p9.id);
    ok(
        d9.new_recipient === true &&
            d9.reason === "recipient_not_allowlisted" &&
            d9.symbol === "ETH" &&
            d9.simulation.balance_after === (parseEther("1") - 7n).toString(),
        "new recipient flagged, ETH simulated",
    );
    await accept(p9.id);
    const p9b = await ask({ token: zeroAddress, amount: 7n });
    ok(
        (await get("/" + p9b.id)).new_recipient === true,
        "allowlisted for USDC only: new for ETH",
    );
    const big = await ask({ amount: 10_000_000n });
    const dBig = await get("/" + big.id);
    ok(
        dBig.simulation.ok === false &&
            dBig.simulation.error === "TransferFailed" &&
            dBig.simulation.balance_after === null,
        "detail: a payment over the balance is shown as failing",
    );
    const poor = await accept(big.id);
    ok(
        poor.status === 409 &&
            poor.body.error === "simulation_failed" &&
            (await row(big.id)).ownerSig === null,
        "approve over the balance: 409, still waiting",
    );
    await execute();
    await confirm();
    ok(
        (await state(p9.id)) === "confirmed" &&
            (await pub.getBalance({ address: stranger })) === eth0 + 7n,
        "ETH to a new recipient paid",
    );

    // 10. Things change between approval and sending: not sent, retried, the signature stays private.
    const holdings = () =>
        pub.readContract({
            address: usdc,
            abi: usdcAbi,
            functionName: "balanceOf",
            args: [A.address],
        }) as Promise<bigint>;
    const p10 = await ask();
    await accept(p10.id);
    const pot = await holdings();
    await send(owner, A.address, acctAbi, "withdraw", [
        usdc,
        owner.address,
        pot,
    ]);
    await execute();
    const j10 = (await jobsOf(p10.id))[0];
    ok(
        (await state(p10.id)) === "queued" &&
            !(await txOf(p10.id)) &&
            j10.status === "pending" &&
            j10.lastError!.includes("TransferFailed") &&
            !j10.lastError!.includes((await row(p10.id)).ownerSig!.slice(2)),
        "would revert now: nothing broadcast, job retried, no signature in the error",
    );
    await send(funder, usdc, usdcAbi, "mint", [A.address, pot]);
    const retry = (id: string) =>
        db
            .update(s.jobs)
            .set({ runAt: new Date(0) })
            .where(sql`${s.jobs.payload}->>'paymentId' = ${id}`);
    await retry(p10.id);
    await execute();
    await confirm();
    ok(
        (await state(p10.id)) === "confirmed" &&
            (await paid(p10.requestId)).length === 1,
        "executor retry pays once",
    );
    const sig8 = await sign(p8.id);
    // Dies exactly on the call that carries the signature.
    const dead = createPublicClient({
        transport: custom(
            {
                request: async (a) => {
                    if (JSON.stringify(a).includes(sig8.slice(2)))
                        throw new Error("node died");
                    return pub.request(a as never);
                },
            },
            { retryCount: 0 },
        ),
    }) as PublicClient;
    const down = await approve(db, dead, p8.id, sig8).catch((e: Error) => e);
    ok(
        down instanceof Error &&
            !(String(down) + down.stack).includes(sig8.slice(2)) &&
            (await state(p8.id)) === "awaiting_approval",
        "node down: approval fails closed, the error has no signature",
    );

    // 11. Reverted onchain: the signature is public and unused. Not `failed` while it can still pay.
    const revertOnchain = async () => {
        const p = await ask();
        await accept(p.id);
        const all = await holdings();
        await test.setAutomine(false);
        await submitQueued(db, pub, o, log);
        await W.writeContract({
            account: owner,
            address: A.address,
            abi: acctAbi,
            functionName: "withdraw",
            args: [usdc, owner.address, all],
            gas: 200_000n,
            maxFeePerGas: 10n ** 12n,
            maxPriorityFeePerGas: 10n ** 11n, // mined first
        });
        await mine(1);
        await test.setAutomine(true);
        await send(funder, usdc, usdcAbi, "mint", [A.address, all]);
        await confirm();
        const t = await txOf(p.id);
        const rc = await pub.getTransactionReceipt({
            hash: t.hashes[0] as Hex,
        });
        ok(rc.status === "reverted", "(setup) approved payment reverted");
        const r = await row(p.id);
        ok(
            r.state === "submitted" &&
                r.reason === `reverted onchain: ${t.hashes[0]}`,
            "reverted before its deadline: not failed yet",
        );
        return { p, data: t.data as Hex };
    };
    const replay = async (data: Hex) =>
        wait(
            await W.sendTransaction({
                account: stranger,
                to: A.address,
                data,
                gas: 300_000n,
            }),
        );
    const x = await revertOnchain();
    const balX = await accountBalance(db, A.id, U);
    ok(
        (await replay(x.data)).status === "success",
        "(setup) a stranger sends the published approval",
    );
    await confirm();
    ok(
        (await state(x.p.id)) === "confirmed" &&
            (await row(x.p.id)).reason === null &&
            (await accountBalance(db, A.id, U)) === balX - 250n,
        "paid by a stranger's replay: confirmed, posted once",
    );
    const y = await revertOnchain();
    await test.setNextBlockTimestamp({
        timestamp: y.p.approvalDeadline! + 1n,
    });
    await mine(1);
    await watch();
    ok(
        (await state(y.p.id)) === "submitted",
        "deadline passed only in an unconfirmed block: still submitted",
    );
    await confirm();
    ok(
        (await state(y.p.id)) === "failed" &&
            (await row(y.p.id)).reason!.startsWith("reverted onchain"),
        "past the deadline: failed",
    );
    ok(
        (await replay(y.data)).status === "reverted" &&
            !(await paid(y.p.requestId)).length,
        "past the deadline: the approval cannot pay",
    );

    // 12. The owner sends a signature the backend refused as late: the request follows the chain.
    const p12 = await ask();
    const sig12 = await sign(p12.id);
    await expire(p12.id);
    await sweepExpired(db);
    const i12 = approvalIntent(await getApproval(db, p12.id));
    await send(stranger, A.address, acctAbi, "payWithApproval", [i12, sig12]);
    await confirm();
    ok(
        (await state(p12.id)) === "confirmed",
        "expired here but paid onchain by hand: confirmed",
    );

    // The same after a rejection.
    const pr = await ask();
    const sigR = await sign(pr.id);
    await post(pr.id + "/reject");
    const byHand = async (id: string, sig: Hex) => {
        const i = approvalIntent(await getApproval(db, id));
        await send(stranger, A.address, acctAbi, "payWithApproval", [i, sig]);
        await confirm();
    };
    await byHand(pr.id, sigR);
    ok(
        (await state(pr.id)) === "confirmed",
        "rejected here but paid onchain by hand: confirmed",
    );
    // D31: the owner's rejects above hold this agent's later payments to `recipient`. Move them past the 24 h,
    // so the session-key payment below pays.
    await db
        .update(s.paymentRequests)
        .set({ updatedAt: sql`now() - interval '25 hours'` })
        .where(eq(s.paymentRequests.reason, "owner_rejected"));
    // Waiting ones hold them too (D31): let them expire.
    await db
        .update(s.paymentRequests)
        .set({ state: "expired" })
        .where(eq(s.paymentRequests.state, "awaiting_approval"));

    // 12b. Failures of the database and the node never show a signature.
    const fails = (table: string, on: string) =>
        db.execute(
            sql.raw(`create or replace function boom() returns trigger language plpgsql as
                $$ begin raise exception 'boom' using detail = new::text; end $$;
                create trigger boom before insert or update on ${table} for each row when (${on}) execute function boom()`),
        );
    const works = (table: string) =>
        db.execute(sql.raw(`drop trigger boom on ${table}`));
    const pe = await ask();
    const sigE = await sign(pe.id);
    // Nothing long enough for a signature, calldata or a raw transaction.
    const hidden = (line: string) => !/[0-9a-f]{65}/i.test(line);
    // Drizzle's parameters and Postgres' quoted row stay out too.
    const noRow = (line: string) =>
        hidden(line) && !/params|detail"|\(\w{8}-/.test(line);
    await fails("payment_requests", "new.owner_sig is not null");
    out.length = 0;
    const r500 = await accept(pe.id, sigE);
    await works("payment_requests");
    const l500 = said();
    ok(
        r500.status === 500 &&
            r500.body.message === "Internal error" &&
            noRow(l500.line),
        "approve, database error: generic 500, logged without the signature",
    );
    ok(
        l500.msg.startsWith("approval request failed: boom\n") &&
            /query: update "payment_requests" set .*"owner_sig" = \$\d/.test(
                l500.msg,
            ) &&
            FRAME.test(l500.msg),
        "approve, database error: cause, query and frames are logged",
    );
    const lastAttempt = (id: string) =>
        db
            .update(s.jobs)
            .set({ attempts: MAX_ATTEMPTS - 1 })
            .where(sql`${s.jobs.payload}->>'paymentId' = ${id}`);
    for (const kind of ["approved", "session key"]) {
        const p = kind === "approved" ? pe : await ask({ amount: 1n });
        if (kind === "approved") await accept(p.id, sigE);
        await lastAttempt(p.id);
        await fails("relayer_txs", "true");
        out.length = 0;
        await submitQueued(db, pub, o, logger);
        await works("relayer_txs");
        const r = await row(p.id);
        const [j] = await jobsOf(p.id);
        const l = said();
        ok(
            r.state === "failed" &&
                r.reason === "submit failed: boom" &&
                j.lastError === "boom",
            `last attempt, database error (${kind}): reason and last_error hold only the cause`,
        );
        ok(
            noRow(l.line) &&
                l.msg.startsWith("executor: submit failed: boom\n") &&
                l.msg.includes('query: insert into "relayer_txs"') &&
                FRAME.test(l.msg),
            `last attempt, database error (${kind}): the log has query and frames, no signature`,
        );
    }
    await byHand(pe.id, sigE);
    ok(
        (await state(pe.id)) === "confirmed",
        "failed here but paid onchain by hand: confirmed",
    );
    // A node that refuses some calls over HTTP and quotes the request in its answer.
    let refused = "eth_sendRawTransaction";
    const refuse = createHttpServer((req, res) => {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", async () => {
            if (body.includes(refused))
                return res.writeHead(500).end(
                    JSON.stringify({
                        error: {
                            code: -32000,
                            message: `insufficient funds, got ${body}`,
                        },
                    }),
                );
            const r = await fetch(`http://127.0.0.1:${port}`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body,
            });
            res.setHeader("content-type", "application/json");
            res.end(await r.text());
        });
    });
    await new Promise<void>((r) => refuse.listen(0, "127.0.0.1", r));
    const refusing = createPublicClient({
        transport: http(
            `http://127.0.0.1:${(refuse.address() as { port: number }).port}`,
            { retryCount: 0 },
        ),
    }) as PublicClient;
    const pb = await ask();
    const sigB = await sign(pb.id);
    await accept(pb.id, sigB);
    out.length = 0;
    await submitQueued(db, refusing, o, logger);
    const hb = (await txOf(pb.id)).hashes[0];
    const lb = said();
    ok(
        hidden(lb.line) &&
            lb.msg.includes(hb) &&
            lb.msg.includes("insufficient funds") &&
            FRAME.test(lb.msg),
        "broadcast refused: hash, node's answer and frames are logged, not the transaction",
    );
    await tendRelayers(db, pub, { ...o, stuckMs: 0 }, log);
    await confirm();
    ok((await state(pb.id)) === "confirmed", "broadcast refused: resent, paid");

    // The same for the simulation before sending: the node's answer goes to the log only.
    const pn = await ask();
    const sigN = await sign(pn.id);
    await accept(pn.id, sigN);
    await lastAttempt(pn.id);
    refused = sigN.slice(2);
    out.length = 0;
    await submitQueued(db, refusing, o, logger);
    refuse.close();
    const ln = said();
    const why = (await jobsOf(pn.id))[0].lastError!;
    ok(
        (await row(pn.id)).reason === `submit failed: ${why}` &&
            why.startsWith("approval simulation failed: ") &&
            !/insufficient funds|details|jsonrpc|\n/.test(why),
        "last attempt, node error: reason and last_error have no node details",
    );
    ok(
        hidden(ln.line) &&
            ln.msg.includes("insufficient funds") &&
            FRAME.test(ln.msg),
        "last attempt, node error: the log has them, without the signature",
    );

    // 12d. Equal payments: still open at any age, decided within 24 hours, reverted but payable first.
    const equal = async (id: string) =>
        (await get("/" + id)).equal_payments as {
            state: string;
            updated_at: string;
            payable_until: string | null;
        }[];
    const same = { amount: 777n, to: stranger };
    const e1 = await ask(same);
    ok(!(await equal(e1.id)).length, "equal payments: none, not itself");
    const set = (
        id: string,
        v: Partial<typeof s.paymentRequests.$inferInsert>,
    ) =>
        db.update(s.paymentRequests).set(v).where(eq(s.paymentRequests.id, id));
    const ago = (h: number) => new Date(Date.now() - h * 3_600_000);
    await ask({ ...same, amount: 778n });
    await ask({ ...same, to: recipient });
    await ask({ ...same, token: zeroAddress });
    ok(
        !(await equal(e1.id)).length,
        "equal payments: another amount, recipient or token does not count",
    );
    const B = await mkAgent("beta", owner);
    await ask({ ...same, acct: B });
    ok(
        !(await equal(e1.id)).length,
        "equal payments: another account's does not count",
    );
    const e2 = await ask(same);
    await set(e2.id, { updatedAt: ago(48) });
    ok(
        (await equal(e1.id))[0].state === "awaiting_approval",
        "equal payments: an open one counts at any age",
    );
    for (const state of [
        "confirmed",
        "rejected",
        "expired",
        "failed",
    ] as const) {
        await set(e2.id, { state, updatedAt: ago(25) });
        const old = (await equal(e1.id)).length;
        await set(e2.id, { updatedAt: ago(23) });
        const now = await equal(e1.id);
        ok(
            old === 0 && now.length === 1 && now[0].state === state,
            `equal payments: ${state} counts for 24 hours`,
        );
    }
    await set(e2.id, {
        state: "submitted",
        reason: "reverted onchain: 0x1",
        signedDeadline: 1234n,
        updatedAt: ago(48),
    });
    for (let i = 0; i < 5; i++) await ask(same);
    const many = await equal(e1.id);
    ok(
        many.length === 4 &&
            many[0].state === "submitted" &&
            many[0].payable_until === "1234" &&
            many[1].payable_until === null,
        "equal payments: at most 4, a reverted one that can still be paid first",
    );
    for (const state of [
        "confirmed",
        "included",
        "submitted",
        "queued",
    ] as const) {
        await set(e2.id, { state, reason: null, updatedAt: ago(1) });
        const [top] = await equal(e1.id);
        ok(
            top.state === state && top.payable_until === null,
            `equal payments: ${state} is not pushed out by newer requests`,
        );
    }

    // 12c. The settings script: at most 24 hours.
    const settings = (...args: string[]) =>
        spawnSync("npx", ["tsx", "scripts/approval-settings.ts", ...args], {
            env: { ...process.env, DATABASE_URL: url },
            encoding: "utf8",
        });
    const alpha = keccak256(toHex("alpha"));
    const ttl = async () =>
        (await db.select().from(s.agents).where(eq(s.agents.id, A.agentId)))[0]
            .approvalTtlSeconds;
    ok(
        settings("ttl", alpha, "86400").status === 0 &&
            (await ttl()) === 86_400,
        "settings: 24 h accepted",
    );
    const over = settings("ttl", alpha, "86401");
    ok(
        over.status === 1 &&
            over.stderr.includes("max 86400") &&
            (await ttl()) === 86_400,
        "settings: over 24 h refused",
    );
    ok(
        settings("ceiling", A.address, usdc, "400").status === 0 &&
            (await ask({ amount: 401n })).reason === "over_hard_ceiling",
        "settings: hard ceiling rejects without asking the owner",
    );

    // 13. Contract owner (ERC-1271), with its signer revoked between approval and sending.
    const wallet = await deploy("MockSmartWallet", "AgentAccount.t", [
        other.address,
    ]);
    await test.setBalance({ address: wallet, value: parseEther("10") });
    await test.impersonateAccount({ address: wallet });
    const C = await mkAgent("contract-owned", wallet);
    const p13 = await ask({ acct: C });
    ok(
        (await get("/" + p13.id)).simulation.ok === true,
        "contract owner: simulated without a signature",
    );
    ok(
        (await accept(p13.id, await sign(p13.id, owner))).body.error ===
            "bad_signature",
        "contract owner: a key it does not accept is refused",
    );
    ok(
        (await accept(p13.id, await sign(p13.id, other))).status === 200,
        "contract owner: its signer approves",
    );
    const code = (await pub.getCode({ address: wallet }))!;
    await test.setCode({ address: wallet, bytecode: "0x600060005260206000f3" }); // accepts no signature
    await execute();
    ok(
        (await state(p13.id)) === "queued" &&
            !(await txOf(p13.id)) &&
            (await jobsOf(p13.id))[0].lastError!.includes("InvalidSignature"),
        "contract owner: signer revoked after approval, nothing broadcast",
    );
    await test.setCode({ address: wallet, bytecode: code });
    await retry(p13.id);
    await execute();
    await confirm();
    ok(
        (await state(p13.id)) === "confirmed" &&
            (await paid(p13.requestId)).length === 1,
        "contract owner: confirmed",
    );

    // An address with no code (anvil restarted, old database) approves nothing.
    await rejects(
        simulateApproval(pub, { ...i1, account: other.address }, sig1),
        "account without code: no approval",
    );
} finally {
    await app.close();
    await drop();
    anvil.kill();
}
