// Executor on anvil + real Postgres: SKIP LOCKED claims, relayer nonces, bump, resend, gap fill,
// received-sweep, and intake -> executor -> watcher end to end. Needs `anvil`, `forge` and DATABASE_URL.
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { and, eq, inArray } from "drizzle-orm";
import {
    createPublicClient,
    createTestClient,
    createWalletClient,
    http,
    keccak256,
    parseEther,
    toHex,
    type Abi,
    type Address,
    type Hex,
    type PublicClient,
} from "viem";
import { foundry } from "viem/chains";
import * as s from "../src/db/schema.js";
import {
    executeOnce,
    submitQueued,
    tendRelayers,
    type ExecOpts,
} from "../src/services/executor.js";
import { intakePayment } from "../src/services/intake.js";
import { createKey } from "../src/services/keystore.js";
import { accountBalance } from "../src/services/ledger.js";
import { watchOnce } from "../src/services/watcher.js";
import { freshDb, ok } from "./lib/harness.js";

const CONF = 3;
const PW = "x".repeat(32);

const port = await new Promise<number>((res) => {
    const srv = createServer().listen(0, "127.0.0.1", () => {
        const p = (srv.address() as { port: number }).port;
        srv.close(() => res(p));
    });
});
execFileSync("forge", ["build"], { cwd: "../Foundry", stdio: "ignore" });
const art = (name: string) => {
    const j = JSON.parse(
        readFileSync(`../Foundry/out/${name}.sol/${name}.json`, "utf8"),
    );
    return { abi: j.abi as Abi, bytecode: j.bytecode.object as Hex };
};
const anvil = spawn("anvil", ["--port", String(port), "--silent"], {
    stdio: "ignore",
});
const transport = http(`http://127.0.0.1:${port}`);
// No chain set, as in production (chain/client.ts).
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

const { db, drop } = await freshDb();
const log = { error: (...a: unknown[]) => console.log("  log:", ...a) };
try {
    const [owner, recipient] = (await test.request({
        method: "eth_accounts",
    } as never)) as Address[];
    const W = createWalletClient({ chain: foundry, transport, account: owner });
    const send = async (
        address: Address,
        abi: Abi,
        functionName: string,
        args: unknown[],
    ) =>
        pub.waitForTransactionReceipt({
            hash: await W.writeContract({ address, abi, functionName, args }),
        });
    const deploy = async (name: string) => {
        const hash = await W.deployContract({ ...art(name), args: [] });
        return (await pub.waitForTransactionReceipt({ hash })).contractAddress!;
    };
    const usdc = await deploy("MockUSDC");
    const factory = await deploy("AgentAccountFactory");
    const factoryAbi = art("AgentAccountFactory").abi;
    const acctAbi = art("AgentAccount").abi;
    const U = usdc.toLowerCase();
    const mine = (n: number) => test.mine({ blocks: n });
    const watch = () =>
        watchOnce(db, pub, {
            usdc,
            factory,
            confirmations: CONF,
            fromBlock: 0n,
        });

    // Keys: one session key, three relayers (funded with gas money).
    const sessionAddr = (await createKey(db, "session", PW)) as Address;
    const relayerAddrs: string[] = [];
    for (let i = 0; i < 3; i++) {
        const a = await createKey(db, "relayer", PW);
        relayerAddrs.push(a);
        await pub.waitForTransactionReceipt({
            hash: await W.sendTransaction({
                to: a as Address,
                value: parseEther("10"),
            }),
        });
    }

    // Agent account onchain, mirrored by the watcher.
    const agentId = keccak256(toHex("agent-x"));
    const [agent] = await db
        .insert(s.agents)
        .values({ agentId, name: "ax", owner: owner.toLowerCase() })
        .returning();
    await send(factory, factoryAbi, "deploy", [owner, agentId, 1n]);
    const acct = (await pub.readContract({
        address: factory,
        abi: factoryAbi,
        functionName: "predict",
        args: [owner, agentId, 1n],
    })) as Address;
    const setCap = (maxPerPayment: bigint) =>
        send(acct, acctAbi, "setPolicies", [
            [
                {
                    token: usdc,
                    policy: {
                        allowed: true,
                        maxPerPayment,
                        maxPerWindow: 1_000_000n,
                    },
                },
            ],
        ]);
    await setCap(100n);
    await send(acct, acctAbi, "setRecipients", [
        [{ token: usdc, recipient, allowed: true }],
    ]);
    await send(acct, acctAbi, "addSessionKey", [sessionAddr, 2n ** 40n]);
    await send(usdc, art("MockUSDC").abi, "mint", [acct, 100_000n]);
    await mine(CONF);
    await watch();
    const [accRow] = await db.select().from(s.accounts);
    ok(accRow?.address === acct.toLowerCase(), "account mirrored");
    const A = accRow.id;

    const o: ExecOpts = {
        chainId: foundry.id,
        stuckMs: 3_600_000,
        intentTtlSeconds: 3600,
        receivedGraceMs: 3_600_000,
        pw: PW,
    };
    let k = 0;
    const windowIndex = async () =>
        (await pub.getBlock({ blockTag: "latest" })).timestamp / 86_400n;
    const intake = async (amount = 1n) =>
        intakePayment(
            db,
            {
                agentId: agent.id,
                accountId: A,
                idempotencyKey: "k" + k++,
                token: U,
                recipient,
                amount,
                purpose: "test",
            },
            await windowIndex(),
        );
    const row = async (id: string) =>
        (
            await db
                .select()
                .from(s.paymentRequests)
                .where(eq(s.paymentRequests.id, id))
        )[0];
    const txOf = async (id: string) =>
        (
            await db
                .select()
                .from(s.relayerTxs)
                .where(eq(s.relayerTxs.paymentId, id))
        )[0];
    const paidCount = async (requestId: string) =>
        (
            await pub.getLogs({
                address: acct,
                event: {
                    type: "event",
                    name: "Paid",
                    inputs: [
                        { name: "requestId", type: "bytes32", indexed: true },
                        { name: "token", type: "address", indexed: true },
                        { name: "recipient", type: "address", indexed: true },
                        { name: "amount", type: "uint256" },
                        { name: "approved", type: "bool" },
                    ],
                },
                args: { requestId: requestId as Hex },
                fromBlock: 0n,
            })
        ).length;
    const confirm = async () => {
        await mine(CONF + 1);
        await watch();
    };

    // 1. End to end: intake -> queued + job -> executor -> submitted -> watcher -> confirmed + ledger.
    const before = await accountBalance(db, A, U);
    const p1 = await intake(40n);
    ok(p1.state === "queued", "e2e: intake queued");
    const [job] = await db
        .select()
        .from(s.jobs)
        .where(eq(s.jobs.type, "submit_payment"));
    ok(
        (job.payload as { paymentId: string }).paymentId === p1.id,
        "e2e: submit job enqueued with the queue move",
    );
    await executeOnce(db, pub, o, log);
    const t1 = await txOf(p1.id);
    ok(
        (await row(p1.id)).state === "submitted" && t1?.hashes.length === 1,
        "e2e: submitted, tx hash recorded",
    );
    await confirm();
    ok((await row(p1.id)).state === "confirmed", "e2e: watcher confirmed");
    ok(
        (await accountBalance(db, A, U)) === before - 40n,
        "e2e: payment posted to the ledger",
    );
    ok(
        (await db.select().from(s.jobs).where(eq(s.jobs.id, job.id)))[0]
            .status === "done",
        "e2e: job done",
    );

    // 2. Concurrent workers: every payment submitted once, no nonce reused or skipped.
    const startNonce = new Map(
        (await db.select().from(s.relayers)).map((r) => [
            r.address,
            r.nextNonce,
        ]),
    );
    const many = await Promise.all(Array.from({ length: 30 }, () => intake()));
    ok(
        many.every((p) => p.state === "queued"),
        "race: 30 payments queued",
    );
    await Promise.all(
        Array.from({ length: 6 }, () => submitQueued(db, pub, o, log)),
    );
    const ids = many.map((p) => p.id);
    const txs = await db
        .select()
        .from(s.relayerTxs)
        .where(inArray(s.relayerTxs.paymentId, ids));
    ok(
        txs.length === 30 && new Set(txs.map((t) => t.paymentId)).size === 30,
        "race: one tx per payment",
    );
    let contiguous = true;
    const used = new Set(txs.map((t) => t.relayer));
    for (const r of used) {
        const ns = txs
            .filter((t) => t.relayer === r)
            .map((t) => t.nonce)
            .sort((a, b) => (a < b ? -1 : 1));
        ns.forEach((n, i) => {
            if (n !== startNonce.get(r)! + BigInt(i)) contiguous = false;
        });
    }
    ok(contiguous, "race: per-relayer nonces unique and contiguous");
    ok(used.size > 1, "race: several relayers used");
    await confirm();
    const states = await db
        .select({
            st: s.paymentRequests.state,
            rid: s.paymentRequests.requestId,
        })
        .from(s.paymentRequests)
        .where(inArray(s.paymentRequests.id, ids));
    ok(
        states.every((x) => x.st === "confirmed"),
        "race: all 30 confirmed",
    );
    let once = true;
    for (const x of states) if ((await paidCount(x.rid)) !== 1) once = false;
    ok(once, "race: exactly one Paid per payment onchain");

    // 3. Stuck tx: bumped >= 10% with the same nonce, mined once.
    await test.setAutomine(false);
    const p3 = await intake();
    await submitQueued(db, pub, o, log);
    await tendRelayers(db, pub, o, log);
    const t3a = await txOf(p3.id);
    ok(t3a.hashes.length === 1, "stuck: not bumped early");
    const first = await pub.getTransaction({ hash: t3a.hashes[0] as Hex });
    await tendRelayers(db, pub, { ...o, stuckMs: 0 }, log);
    const t3 = await txOf(p3.id);
    ok(t3.hashes.length === 2, "stuck: bumped, both hashes recorded");
    await mine(1);
    const r3 = await pub.getTransactionReceipt({ hash: t3.hashes[1] as Hex });
    ok(r3.status === "success", "stuck: bumped tx mined");
    const bumped = await pub.getTransaction({ hash: t3.hashes[1] as Hex });
    ok(
        bumped.maxFeePerGas! * 10n >= first.maxFeePerGas! * 11n &&
            bumped.maxPriorityFeePerGas! * 10n >=
                first.maxPriorityFeePerGas! * 11n,
        "stuck: fees bumped >= 10%",
    );
    await pub.getTransactionReceipt({ hash: t3.hashes[0] as Hex }).then(
        () => ok(false, "stuck: replaced tx not mined"),
        () => ok(true, "stuck: replaced tx not mined"),
    );
    ok(
        (await pub.getTransaction({ hash: t3.hashes[1] as Hex })).nonce ===
            Number(t3.nonce),
        "stuck: same nonce",
    );

    // 4. Dropped tx: the node lost it, resent.
    const p4 = await intake();
    await submitQueued(db, pub, o, log);
    const h4 = (await txOf(p4.id)).hashes[0] as Hex;
    await test.dropTransaction({ hash: h4 });
    await tendRelayers(db, pub, { ...o, stuckMs: 0 }, log);
    await mine(1);
    const t4 = await txOf(p4.id);
    const r4 = await pub.getTransactionReceipt({
        hash: t4.hashes.at(-1) as Hex,
    });
    ok(r4.status === "success", "dropped: resent and mined");
    await test.setAutomine(true);
    await confirm();
    ok(
        (await row(p3.id)).state === "confirmed" &&
            (await paidCount(p3.requestId)) === 1,
        "stuck: confirmed once",
    );
    ok((await row(p4.id)).state === "confirmed", "dropped: confirmed");

    // 5. Nonce gap (a nonce assigned but its tx lost with no record): filled with a self-transfer.
    for (const r of await db.select().from(s.relayers))
        await db
            .update(s.relayers)
            .set({ nextNonce: r.nextNonce + 1n })
            .where(eq(s.relayers.address, r.address));
    const p5 = await intake();
    await submitQueued(db, pub, o, log);
    const t5 = await txOf(p5.id);
    ok(
        (await pub.getTransactionCount({ address: t5.relayer as Address })) ===
            Number(t5.nonce) - 1,
        "gap: payment tx waits behind the gap",
    );
    await tendRelayers(db, pub, o, log);
    await mine(1);
    const fillers = await db
        .select()
        .from(s.relayerTxs)
        .where(
            and(
                eq(s.relayerTxs.relayer, t5.relayer),
                eq(s.relayerTxs.nonce, t5.nonce - 1n),
            ),
        );
    ok(
        fillers.length === 1 &&
            fillers[0].paymentId === null &&
            fillers[0].to === t5.relayer,
        "gap: self-transfer recorded",
    );
    let noGaps = true;
    for (const r of await db.select().from(s.relayers))
        if (
            BigInt(
                await pub.getTransactionCount({
                    address: r.address as Address,
                }),
            ) !== r.nextNonce
        )
            noGaps = false;
    ok(noGaps, "gap: every relayer's chain nonce caught up");
    await confirm();
    ok((await row(p5.id)).state === "confirmed", "gap: payment confirmed");

    // 6. Our own tx reverts (cap lowered onchain after intake): failed, reservation released.
    const p6 = await intake(50n);
    await setCap(10n);
    await submitQueued(db, pub, o, log);
    await confirm();
    const f6 = await row(p6.id);
    ok(
        f6.state === "failed" &&
            f6.reason?.includes((await txOf(p6.id)).hashes[0]),
        "revert of our hash: failed",
    );
    await setCap(100n);

    // 7. Received-sweep: a request left in `received` (crash after the insert) is finished.
    const [stale] = await db
        .insert(s.paymentRequests)
        .values({
            agentId: agent.id,
            accountId: A,
            idempotencyKey: "crashed",
            requestHash: "h",
            requestId: keccak256(toHex("crashed")),
            token: U,
            recipient: recipient.toLowerCase(),
            amount: "3",
            purpose: "p",
            state: "received",
        })
        .returning();
    await executeOnce(db, pub, o, log);
    ok((await row(stale.id)).state === "received", "sweep: waits for grace");
    await executeOnce(db, pub, { ...o, receivedGraceMs: 0 }, log);
    ok(
        (await row(stale.id)).state === "submitted",
        "sweep: received -> queued -> submitted",
    );
    await confirm();
    ok((await row(stale.id)).state === "confirmed", "sweep: confirmed");
} finally {
    await drop();
    anvil.kill();
}
