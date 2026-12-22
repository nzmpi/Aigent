// Executor on anvil + real Postgres: SKIP LOCKED claims, relayer nonces, bump, resend, gap fill,
// received-sweep, and intake -> executor -> watcher end to end. Needs `anvil`, `forge` and DATABASE_URL.
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
    createPublicClient,
    createTestClient,
    createWalletClient,
    decodeFunctionData,
    http,
    keccak256,
    parseEther,
    recoverTypedDataAddress,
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
    MAX_ATTEMPTS,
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
let logged = 0; // error lines
const log = {
    error: (...a: unknown[]) => {
        logged++;
        console.log("  log:", ...a);
    },
};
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
    // Next UTC midnight + `after` seconds. Start at 01:00 so a run near midnight cannot cross a window.
    const nextDay = async (after = 10n) => {
        const ts = (await pub.getBlock({ blockTag: "latest" })).timestamp;
        await test.setNextBlockTimestamp({
            timestamp: (ts / 86_400n + 1n) * 86_400n + after,
        });
        await mine(1);
    };
    await nextDay(3600n);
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
    const setCap = (
        maxPerPayment: bigint,
        account = acct,
        maxPerWindow = 1_000_000n,
    ) =>
        send(account, acctAbi, "setPolicies", [
            [
                {
                    token: usdc,
                    policy: {
                        allowed: true,
                        maxPerPayment,
                        maxPerWindow,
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
    const chainTime = async () =>
        (await pub.getBlock({ blockTag: "latest" })).timestamp;
    const windowIndex = async () => (await chainTime()) / 86_400n;
    // Default amounts differ, so the repeat rule (D29) holds none of them.
    let auto = 61n;
    const intake = async (
        amount = auto++,
        accountId = A,
        agentRow = agent.id,
    ) =>
        intakePayment(
            db,
            {
                agentId: agentRow,
                accountId,
                idempotencyKey: "k" + k++,
                token: U,
                recipient,
                amount,
                purpose: "test",
            },
            await chainTime(),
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

    // 4b. A stalled chain: repeated bumps stop at 3x the current fee estimate.
    const pc = await intake();
    await submitQueued(db, pub, o, log);
    for (let i = 0; i < 30; i++)
        await tendRelayers(db, pub, { ...o, stuckMs: 0 }, log);
    const est = await pub.estimateFeesPerGas();
    const tc = await txOf(pc.id);
    ok(
        BigInt(tc.maxFeePerGas) <= 3n * est.maxFeePerGas &&
            tc.hashes.length > 1,
        "fee cap: bumped, then held at <= 3x the estimate",
    );
    await mine(1);
    ok(
        (await pub.getTransactionReceipt({ hash: tc.hashes.at(-1) as Hex }))
            .status === "success",
        "fee cap: last signed tx mined",
    );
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

    // 6. Our own tx reverts (cap lowered onchain after intake). Its signature is public and can still pay, so the
    // request stays submitted and reserved until a confirmed block is past the signed deadline.
    const reserved = async (accountId: string, w?: bigint) => {
        const [r] = await db
            .select()
            .from(s.reservations)
            .where(
                and(
                    eq(s.reservations.accountId, accountId),
                    eq(s.reservations.token, U),
                    eq(s.reservations.windowIndex, w ?? (await windowIndex())),
                ),
            );
        return BigInt(r?.reserved ?? 0);
    };
    const revert = async (amount: bigint) => {
        const p = await intake(amount);
        const held = await reserved(A, p.windowIndex!);
        await setCap(10n);
        // Bumped once, so the mined hash is the second one.
        await test.setAutomine(false);
        await submitQueued(db, pub, o, log);
        await tendRelayers(db, pub, { ...o, stuckMs: 0 }, log);
        await test.setAutomine(true);
        await confirm();
        await setCap(100n);
        await confirm(); // the policy mirror too
        const r = await row(p.id);
        const t = await txOf(p.id);
        const [i] = decodeFunctionData({ abi: acctAbi, data: t.data as Hex })
            .args as [{ deadline: bigint }];
        ok(
            r.state === "submitted" &&
                t.hashes.length === 2 &&
                r.reason === `reverted onchain: ${t.hashes[1]}` &&
                r.signedDeadline === i.deadline &&
                (await reserved(A, p.windowIndex!)) === held,
            "revert of our hash: submitted, signed deadline stored, reservation kept",
        );
        return { p, held, data: t.data as Hex, deadline: i.deadline };
    };
    // 6a. A stranger sends the published signature in time.
    const r6 = await revert(50n);
    const bal6 = await accountBalance(db, A, U);
    await pub.waitForTransactionReceipt({
        hash: await W.sendTransaction({ to: acct, data: r6.data }),
    });
    await confirm();
    await watch();
    const c6 = await row(r6.p.id);
    ok(
        c6.state === "confirmed" &&
            c6.windowIndex === r6.p.windowIndex &&
            (await reserved(A, r6.p.windowIndex!)) === r6.held &&
            (await accountBalance(db, A, U)) === bal6 - 50n,
        "revert, then paid in time: confirmed, reservation kept, posted once",
    );
    // 6b. Nobody does. Only a confirmed block past the deadline fails it.
    const f6 = await revert(51n);
    await test.setNextBlockTimestamp({ timestamp: f6.deadline });
    await mine(CONF + 1);
    await test.setNextBlockTimestamp({ timestamp: f6.deadline + 100n });
    await mine(1);
    await watch();
    ok(
        (await row(f6.p.id)).state === "submitted" &&
            (await reserved(A, f6.p.windowIndex!)) === f6.held,
        "deadline passed only in an unconfirmed block: still submitted",
    );
    await confirm();
    await watch();
    const g6 = await row(f6.p.id);
    ok(
        g6.state === "failed" &&
            g6.reason?.startsWith("reverted onchain") &&
            (await reserved(A, f6.p.windowIndex!)) === f6.held - 51n,
        "deadline passed in a confirmed block: failed, reservation released once",
    );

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

    // 8. Window rollover (D5 update). Intake at 23:59:58: too close to midnight to send. Claimed after midnight:
    // moved into the new window, caps checked again, old reservation freed, paid once.
    const at = async (timestamp: bigint) => {
        await test.setNextBlockTimestamp({ timestamp });
        await mine(1);
    };
    const jobOf = async (paymentId: string) =>
        (
            await db
                .select()
                .from(s.jobs)
                .where(sql`${s.jobs.payload}->>'paymentId' = ${paymentId}`)
        )[0];
    const due = (paymentId: string) =>
        db
            .update(s.jobs)
            .set({ runAt: new Date(0) })
            .where(sql`${s.jobs.payload}->>'paymentId' = ${paymentId}`);
    const day = await windowIndex();
    const midnight = (day + 1n) * 86_400n;
    await at(midnight - 2n);
    const old8 = await reserved(A, day);
    const p8 = await intake(5n);
    ok(
        p8.state === "queued" &&
            p8.windowIndex === day &&
            (await reserved(A, day)) === old8 + 5n,
        "rollover: queued and reserved at 23:59:58",
    );
    await submitQueued(db, pub, o, log);
    const j8 = await jobOf(p8.id);
    ok(
        (await row(p8.id)).state === "queued" &&
            !(await txOf(p8.id)) &&
            j8.status === "pending" &&
            j8.attempts === 0 &&
            j8.runAt.getTime() > Date.now(),
        "rollover: not sent in the last seconds of the window, job waits",
    );
    await due(p8.id);
    await at(midnight + 1n);
    await submitQueued(db, pub, o, log);
    const s8 = await row(p8.id);
    ok(
        s8.state === "submitted" &&
            s8.windowIndex === day + 1n &&
            s8.signedDeadline! <= midnight + 86_399n &&
            (await reserved(A, day)) === old8 &&
            (await reserved(A, day + 1n)) === 5n,
        "rollover: sent in the new window, old reservation freed, new one taken",
    );
    await confirm();
    ok(
        (await row(p8.id)).state === "confirmed" &&
            (await paidCount(p8.requestId)) === 1 &&
            (await reserved(A, day)) === old8 &&
            (await reserved(A, day + 1n)) === 5n &&
            (await pub.readContract({
                address: acct,
                abi: acctAbi,
                functionName: "spentInWindow",
                args: [usdc],
            })) === 5n,
        "rollover: paid once, counted in the new window only (DB and chain)",
    );

    // 8a. The new window has no room: to approval, nothing sent, no reservation anywhere.
    await setCap(100n, acct, 100n);
    await confirm(); // the policy mirror too
    const day2 = await windowIndex();
    const mid2 = (day2 + 1n) * 86_400n;
    await at(mid2 - 2n);
    const old8a = await reserved(A, day2);
    const q8 = await intake(55n);
    await at(mid2 + 1n);
    const f8 = await intake(46n);
    await submitQueued(db, pub, o, log);
    const a8 = await row(q8.id);
    ok(
        a8.state === "awaiting_approval" &&
            a8.reason === "over_window_cap" &&
            a8.windowIndex === null &&
            a8.approvalExpiresAt !== null &&
            a8.approvalDeadline !== null &&
            !(await txOf(q8.id)) &&
            (await jobOf(q8.id)).status === "done",
        "full new window: to approval with over_window_cap, nothing sent",
    );
    ok(
        (await reserved(A, day2)) === old8a &&
            (await reserved(A, day2 + 1n)) === 46n &&
            (await row(f8.id)).state === "submitted",
        "full new window: old reservation freed, the new window holds only the payment that fits",
    );
    await confirm();
    ok(
        (await row(f8.id)).state === "confirmed" &&
            (await paidCount(q8.requestId)) === 0,
        "full new window: the held payment never paid",
    );
    // While it waits, D31 holds this agent's later payments to the same recipient: let it expire.
    await db
        .update(s.paymentRequests)
        .set({ state: "expired" })
        .where(eq(s.paymentRequests.id, q8.id));
    await setCap(100n);
    await confirm();

    // 8b. Reverted just before midnight, failed after it: the old window gets its amount back, the new one is
    // untouched and has its full cap from the first second.
    const day8 = await windowIndex();
    await test.setNextBlockTimestamp({
        timestamp: (day8 + 1n) * 86_400n - 600n,
    });
    await mine(1);
    const r8 = await revert(52n);
    ok(
        r8.p.windowIndex === day8 && r8.deadline === (day8 + 1n) * 86_400n - 1n,
        "near midnight: signed deadline is the end of the reserved window",
    );
    await test.setNextBlockTimestamp({
        timestamp: (day8 + 1n) * 86_400n,
    });
    await mine(1);
    const n8 = await intake(60n);
    ok(
        (await row(r8.p.id)).state === "submitted" &&
            n8.state === "queued" &&
            (await reserved(A, day8 + 1n)) === 60n,
        "new window: the held amount does not count there",
    );
    await confirm();
    ok(
        (await row(r8.p.id)).state === "failed" &&
            (await reserved(A, day8)) === r8.held - 52n &&
            (await reserved(A, day8 + 1n)) === 60n,
        "failed after midnight: released in the old window only",
    );
    await submitQueued(db, pub, o, log);
    await confirm();
    ok((await row(n8.id)).state === "confirmed", "new window: paid");

    // 9. An account with no valid session key: the claim fails and is retried with backoff.
    const agentId2 = keccak256(toHex("agent-y"));
    const [agent2] = await db
        .insert(s.agents)
        .values({ agentId: agentId2, name: "ay", owner: owner.toLowerCase() })
        .returning();
    await send(factory, factoryAbi, "deploy", [owner, agentId2, 1n]);
    const acct2 = (await pub.readContract({
        address: factory,
        abi: factoryAbi,
        functionName: "predict",
        args: [owner, agentId2, 1n],
    })) as Address;
    await setCap(100n, acct2);
    await send(acct2, acctAbi, "setRecipients", [
        [{ token: usdc, recipient, allowed: true }],
    ]);
    await send(usdc, art("MockUSDC").abi, "mint", [acct2, 1_000n]);
    await mine(CONF);
    await watch();
    const [acc2] = await db
        .select()
        .from(s.accounts)
        .where(eq(s.accounts.address, acct2.toLowerCase()));
    const res0 = await reserved(acc2.id);
    const nonces = async () =>
        JSON.stringify(
            (await db.select().from(s.relayers)).map((r) => [
                r.address,
                r.nextNonce.toString(),
            ]),
        );
    const nonces0 = await nonces();
    const p9 = await intake(7n, acc2.id, agent2.id);
    ok(
        p9.state === "queued" && (await reserved(acc2.id)) === res0 + 7n,
        "no key: queued and reserved",
    );
    await submitQueued(db, pub, o, log);
    const job9 = async () =>
        (
            await db
                .select()
                .from(s.jobs)
                .where(sql`${s.jobs.payload}->>'paymentId' = ${p9.id}`)
        )[0];
    const j9 = await job9();
    ok(
        j9.status === "pending" &&
            j9.attempts === 1 &&
            j9.runAt.getTime() > Date.now() &&
            j9.lastError?.includes("no valid session key"),
        "no key: job pending, attempts 1, retry in the future",
    );
    ok(
        (await row(p9.id)).state === "queued" &&
            !(await txOf(p9.id)) &&
            (await nonces()) === nonces0,
        "no key: request queued, no tx, no nonce used",
    );
    // Out of retries: queued -> failed, reservation released (D9).
    await db
        .update(s.jobs)
        .set({ attempts: MAX_ATTEMPTS - 1, runAt: new Date(0) })
        .where(eq(s.jobs.id, j9.id));
    await submitQueued(db, pub, o, log);
    const f9 = await row(p9.id);
    ok(
        f9.state === "failed" &&
            f9.reason?.startsWith("submit failed:") &&
            f9.windowIndex === null &&
            (await job9()).status === "failed",
        "retries exhausted: request failed, job failed",
    );
    ok(
        (await reserved(acc2.id)) === res0,
        "retries exhausted: reservation back to its value before intake",
    );

    // 10. Session key choice: an expiring, a revoked and a long-lived key; the long-lived one signs.
    const now10 = (await pub.getBlock({ blockTag: "latest" })).timestamp;
    const shortKey = await createKey(db, "session", PW);
    await send(acct2, acctAbi, "addSessionKey", [shortKey, now10 + 60n]);
    const revokedKey = await createKey(db, "session", PW);
    await send(acct2, acctAbi, "addSessionKey", [revokedKey, 2n ** 40n]);
    await send(acct2, acctAbi, "revokeSessionKey", [revokedKey]);
    const longKey = await createKey(db, "session", PW);
    await send(acct2, acctAbi, "addSessionKey", [longKey, 2n ** 39n]);
    const p10 = await intake(8n, acc2.id, agent2.id);
    await submitQueued(db, pub, o, log);
    const call = decodeFunctionData({
        abi: acctAbi,
        data: (await txOf(p10.id)).data as Hex,
    });
    const [intent, sig] = call.args as [never, Hex];
    const signer = await recoverTypedDataAddress({
        domain: {
            name: "AgentAccount",
            version: "1",
            chainId: foundry.id,
            verifyingContract: acct2,
        },
        types: {
            PaymentIntent: [
                { name: "account", type: "address" },
                { name: "token", type: "address" },
                { name: "recipient", type: "address" },
                { name: "amount", type: "uint256" },
                { name: "requestId", type: "bytes32" },
                { name: "deadline", type: "uint256" },
            ],
        },
        primaryType: "PaymentIntent",
        message: intent,
        signature: sig,
    });
    ok(
        signer.toLowerCase() === longKey,
        "session key: the valid long-lived key signs",
    );
    await confirm();
    ok((await row(p10.id)).state === "confirmed", "session key: confirmed");

    // 10a. A key in its last hour still pays (the contract takes it), with the deadline cut to its expiry. One with
    // less than the margin left does not.
    const agentId3 = keccak256(toHex("agent-z"));
    const [agent3] = await db
        .insert(s.agents)
        .values({ agentId: agentId3, name: "az", owner: owner.toLowerCase() })
        .returning();
    await send(factory, factoryAbi, "deploy", [owner, agentId3, 1n]);
    const acct3 = (await pub.readContract({
        address: factory,
        abi: factoryAbi,
        functionName: "predict",
        args: [owner, agentId3, 1n],
    })) as Address;
    await setCap(100n, acct3);
    await send(acct3, acctAbi, "setRecipients", [
        [{ token: usdc, recipient, allowed: true }],
    ]);
    await send(usdc, art("MockUSDC").abi, "mint", [acct3, 1_000n]);
    const expiry = (await chainTime()) + 1800n;
    await send(acct3, acctAbi, "addSessionKey", [shortKey, expiry]);
    await confirm();
    const [acc3] = await db
        .select()
        .from(s.accounts)
        .where(eq(s.accounts.address, acct3.toLowerCase()));
    const p10a = await intake(9n, acc3.id, agent3.id);
    await submitQueued(db, pub, o, log);
    const [i10a] = decodeFunctionData({
        abi: acctAbi,
        data: (await txOf(p10a.id)).data as Hex,
    }).args as [{ deadline: bigint }];
    await confirm();
    const r10a = await row(p10a.id);
    ok(
        r10a.state === "confirmed" &&
            i10a.deadline === expiry &&
            r10a.signedDeadline === expiry,
        "session key with 30 min left: paid, signed and stored deadline = its expiry",
    );
    await at(expiry - 119n);
    const p10b = await intake(10n, acc3.id, agent3.id);
    await submitQueued(db, pub, o, log);
    ok(
        (await row(p10b.id)).state === "queued" &&
            (await jobOf(p10b.id)).lastError?.includes("no valid session key"),
        "session key with less than the margin left: not used",
    );
    await db
        .update(s.jobs)
        .set({ status: "done" })
        .where(eq(s.jobs.id, (await jobOf(p10b.id)).id));

    // 10b. The migration reads the signed deadline of existing payments from their calldata, pay() and bumped ones.
    const deadlines = async () =>
        JSON.stringify(
            (
                await db
                    .select({
                        id: s.paymentRequests.id,
                        d: sql<string>`${s.paymentRequests.signedDeadline}::text`,
                    })
                    .from(s.paymentRequests)
                    .orderBy(s.paymentRequests.id)
            ).filter((r) => r.d !== null),
        );
    const stored = await deadlines();
    await db.update(s.paymentRequests).set({ signedDeadline: null });
    await db.execute(
        sql.raw(
            readFileSync("drizzle/0007_signed_deadline.sql", "utf8").split(
                "--> statement-breakpoint",
            )[1],
        ),
    );
    ok(
        stored.length > 1000 && (await deadlines()) === stored,
        "migration: signed deadlines rebuilt from the calldata",
    );

    // 11. A queued request without windowIndex is never signed: the claim fails with a clear error.
    const [noWin] = await db
        .insert(s.paymentRequests)
        .values({
            agentId: agent.id,
            accountId: A,
            idempotencyKey: "no-window",
            requestHash: "h",
            requestId: keccak256(toHex("no-window")),
            token: U,
            recipient: recipient.toLowerCase(),
            amount: "2",
            purpose: "p",
            state: "queued",
        })
        .returning();
    const [jw] = await db
        .insert(s.jobs)
        .values({ type: "submit_payment", payload: { paymentId: noWin.id } })
        .returning();
    const noncesW = await nonces();
    await submitQueued(db, pub, o, log);
    const jw1 = (await db.select().from(s.jobs).where(eq(s.jobs.id, jw.id)))[0];
    ok(
        jw1.status === "pending" &&
            jw1.lastError?.includes("has no windowIndex") &&
            !(await txOf(noWin.id)) &&
            (await nonces()) === noncesW,
        "no windowIndex: not signed or sent, job retried with the error",
    );

    // 12. A stray submit job for a payment that isn't queued ends at once, with no error.
    await db.update(s.jobs).set({ status: "done" }).where(eq(s.jobs.id, jw.id));
    await db
        .update(s.paymentRequests)
        .set({ state: "rejected", reason: "owner_rejected" })
        .where(eq(s.paymentRequests.id, noWin.id));
    const [stray] = await db
        .insert(s.jobs)
        .values({ type: "submit_payment", payload: { paymentId: noWin.id } })
        .returning();
    logged = 0;
    await submitQueued(db, pub, o, log);
    const stray1 = (
        await db.select().from(s.jobs).where(eq(s.jobs.id, stray.id))
    )[0];
    ok(
        stray1.status === "done" && logged === 0 && !(await txOf(noWin.id)),
        "stray job for a payment not queued: done after one pass, no error",
    );
} finally {
    await drop();
    anvil.kill();
}
