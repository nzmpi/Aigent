// Watcher on anvil + real Postgres: lifecycle, confirmations depth, reorg, revert, replay, policy mirror.
// Needs `anvil` and `forge` on PATH (Foundry) and DATABASE_URL.
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { and, count, eq } from "drizzle-orm";
import {
    createPublicClient,
    createTestClient,
    createWalletClient,
    custom,
    erc20Abi,
    http,
    keccak256,
    toHex,
    type Abi,
    type Address,
    type Hex,
    type PublicClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import * as s from "../src/db/schema.js";
import { createKey } from "../src/services/keystore.js";
import { accountBalance } from "../src/services/ledger.js";
import {
    MAX_PASS_BLOCKS,
    startWatcher,
    watchOnce,
} from "../src/services/watcher.js";
import { freshDb, ok, rejects } from "./lib/harness.js";

const ETH = "0x0000000000000000000000000000000000000000";
const CONF = 3;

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
const rpc = `http://127.0.0.1:${port}`;
const transport = http(rpc);
const pub = createPublicClient({
    chain: foundry,
    transport,
}) as PublicClient;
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
try {
    const [owner, relayer, recipient] = (await test.request({
        method: "eth_accounts",
    } as never)) as Address[];
    const wallet = (account: Address) =>
        createWalletClient({ chain: foundry, transport, account });
    const W = wallet(owner);
    const deploy = async (name: string) => {
        const a = art(name);
        const hash = await W.deployContract({ ...a, args: [] });
        return (await pub.waitForTransactionReceipt({ hash })).contractAddress!;
    };
    const usdc = await deploy("MockUSDC");
    const factory = await deploy("AgentAccountFactory");
    const acctAbi = art("AgentAccount").abi;
    const usdcAbi = art("MockUSDC").abi;
    const send = async (
        from: Address,
        address: Address,
        abi: Abi,
        functionName: string,
        args: unknown[],
        gas?: bigint,
    ) => {
        const hash = await wallet(from).writeContract({
            address,
            abi,
            functionName,
            args,
            gas,
        });
        return pub.waitForTransactionReceipt({ hash });
    };
    const opts = { usdc, factory, confirmations: CONF, fromBlock: 0n };
    const tick = () => watchOnce(db, pub, opts);
    const mine = (n: number) => test.mine({ blocks: n });

    // Account created onchain, picked up from AccountCreated once confirmed.
    const agentId = keccak256(toHex("agent-1"));
    const [agent] = await db
        .insert(s.agents)
        .values({ agentId, name: "a1", owner: owner.toLowerCase() })
        .returning();
    const predict = async (id: Hex) =>
        (await pub.readContract({
            address: factory,
            abi: art("AgentAccountFactory").abi,
            functionName: "predict",
            args: [owner, id, 1n],
        })) as Address;
    const deployAccount = (id: Hex) =>
        send(owner, factory, art("AgentAccountFactory").abi, "deploy", [
            owner,
            id,
            1n,
        ]);
    const sendEth = async (to: Address, value: bigint) =>
        pub.waitForTransactionReceipt({
            hash: await W.sendTransaction({ to, value }),
        });
    const acct = await predict(agentId);
    // CREATE2: funded before deploy, with no event the watcher tracks.
    await send(owner, usdc, usdcAbi, "mint", [acct, 200n]);
    await sendEth(acct, 9n);
    await deployAccount(agentId);
    await tick();
    ok(
        (await db.select().from(s.accounts)).length === 0,
        "account not mirrored before CONFIRMATIONS depth",
    );
    await mine(CONF);
    await tick();
    const [accRow] = await db.select().from(s.accounts);
    ok(
        accRow?.address === acct.toLowerCase() && accRow.agentId === agent.id,
        "account mirrored from AccountCreated",
    );
    const A = accRow.id;

    // Off-chain hard ceiling set before the policy event: the mirror must not touch it.
    await db.insert(s.accountPolicies).values({
        accountId: A,
        token: usdc.toLowerCase(),
        allowed: false,
        maxPerPayment: "0",
        maxPerWindow: "0",
        hardCeiling: "777",
    });
    const sk = privateKeyToAccount(generatePrivateKey());
    await send(owner, acct, acctAbi, "setPolicies", [
        [
            {
                token: usdc,
                policy: {
                    allowed: true,
                    maxPerPayment: 100n,
                    maxPerWindow: 1000n,
                },
            },
            {
                token: ETH,
                policy: {
                    allowed: true,
                    maxPerPayment: 10n,
                    maxPerWindow: 10n,
                },
            },
        ],
    ]);
    await send(owner, acct, acctAbi, "setRecipients", [
        [
            { token: usdc, recipient, allowed: true },
            { token: ETH, recipient, allowed: true },
        ],
    ]);
    await send(owner, acct, acctAbi, "setRecipients", [
        [{ token: ETH, recipient, allowed: false }],
    ]);
    await send(owner, acct, acctAbi, "addSessionKey", [sk.address, 2n ** 40n]);
    await send(owner, usdc, usdcAbi, "mint", [acct, 4800n]);
    await sendEth(acct, 61n);
    await mine(CONF);
    await tick();

    const pol = await db
        .select()
        .from(s.accountPolicies)
        .where(eq(s.accountPolicies.accountId, A));
    const pu = pol.find((p) => p.token === usdc.toLowerCase())!;
    ok(
        pu.allowed && pu.maxPerPayment === "100" && pu.maxPerWindow === "1000",
        "PolicySet mirrored",
    );
    ok(pu.hardCeiling === "777", "PolicySet keeps hard_ceiling");
    ok(
        pol.find((p) => p.token === ETH)?.hardCeiling === null,
        "new policy row has no hard_ceiling",
    );
    const recs = await db
        .select()
        .from(s.accountRecipients)
        .where(eq(s.accountRecipients.accountId, A));
    ok(
        recs.length === 1 && recs[0].token === usdc.toLowerCase(),
        "RecipientSet add and remove mirrored",
    );
    ok(
        (await accountBalance(db, A, usdc.toLowerCase())) === 5000n,
        "pre-deploy USDC + Transfer in posted as funding",
    );
    ok(
        (await accountBalance(db, A, ETH)) === 70n,
        "pre-deploy ETH + Received posted",
    );

    // Payments: a submitted row with a reservation, then pay() on chain.
    const window = 1n;
    let n = 0;
    // row: false = a Paid the backend never requested. foreignFirst: a stranger's reverting call with our requestId lands first.
    const payment = async (
        amount: bigint,
        {
            row = true,
            foreignFirst = false,
            to = recipient,
        }: { row?: boolean; foreignFirst?: boolean; to?: Address } = {},
    ) => {
        const requestId = keccak256(toHex("req-" + n++));
        const [p] = !row
            ? [{ id: "" }]
            : await db
                  .insert(s.paymentRequests)
                  .values({
                      agentId: agent.id,
                      accountId: A,
                      idempotencyKey: requestId,
                      requestHash: "h",
                      requestId,
                      token: usdc.toLowerCase(),
                      recipient: to.toLowerCase(),
                      amount: amount.toString(),
                      purpose: "p",
                      state: "submitted",
                      windowIndex: window,
                  })
                  .returning();
        await db
            .insert(s.reservations)
            .values({
                accountId: A,
                token: usdc.toLowerCase(),
                windowIndex: window,
                reserved: amount.toString(),
            })
            .onConflictDoUpdate({
                target: [
                    s.reservations.accountId,
                    s.reservations.token,
                    s.reservations.windowIndex,
                ],
                set: { reserved: amount.toString() },
            });
        const intent = {
            account: acct,
            token: usdc,
            recipient: to,
            amount,
            requestId,
            deadline: 2n ** 40n,
        };
        const sign = (key: typeof sk) =>
            key.signTypedData({
                domain: {
                    name: "AgentAccount",
                    version: "1",
                    chainId: foundry.id,
                    verifyingContract: acct,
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
            });
        // Fixed gas: no estimate, so a reverting call is still mined.
        if (foreignFirst) {
            const bad = privateKeyToAccount(generatePrivateKey());
            const r = await send(
                owner,
                acct,
                acctAbi,
                "pay",
                [intent, await sign(bad)],
                500_000n,
            );
            ok(r.status === "reverted", "foreign call reverted");
            // The stranger's revert is final while our pay() is not mined yet.
            await mine(CONF);
            await tick();
            ok(
                (await state(p.id)).state === "submitted",
                "final foreign revert before our tx: still submitted",
            );
        }
        const sig = await sign(sk);
        const receipt = await send(
            relayer,
            acct,
            acctAbi,
            "pay",
            [intent, sig],
            500_000n,
        );
        // As the executor records it: a replaced (fee-bumped) hash first, then the one that was mined.
        if (row) {
            const t = await pub.getTransaction({
                hash: receipt.transactionHash,
            });
            // The reorg test drops a pay tx, so its nonce is mined again here.
            await db
                .delete(s.relayerTxs)
                .where(
                    and(
                        eq(s.relayerTxs.relayer, relayer.toLowerCase()),
                        eq(s.relayerTxs.nonce, BigInt(t.nonce)),
                    ),
                );
            await db.insert(s.relayerTxs).values({
                relayer: relayer.toLowerCase(),
                nonce: BigInt(t.nonce),
                paymentId: p.id,
                to: acct.toLowerCase(),
                data: t.input,
                gas: t.gas,
                maxFeePerGas: "0",
                maxPriorityFeePerGas: "0",
                hashes: [keccak256(toHex("replaced-" + n)), t.hash],
                sentAt: new Date(),
            });
        }
        return { id: p.id, receipt };
    };
    const state = async (id: string) =>
        (
            await db
                .select()
                .from(s.paymentRequests)
                .where(eq(s.paymentRequests.id, id))
        )[0];
    const ledgerRows = async () =>
        (await db.select({ n: count() }).from(s.ledgerTransactions))[0].n;

    const p1 = await payment(40n);
    ok(p1.receipt.status === "success", "pay() mined");
    await tick();
    ok((await state(p1.id)).state === "included", "Paid seen -> included");
    await mine(CONF - 1);
    await tick();
    ok(
        (await state(p1.id)).state === "included",
        "still included below CONFIRMATIONS depth",
    );
    ok(
        (await accountBalance(db, A, usdc.toLowerCase())) === 5000n,
        "no ledger post before confirmation",
    );
    await mine(1);
    await tick();
    ok((await state(p1.id)).state === "confirmed", "confirmed at depth");
    ok(
        (await accountBalance(db, A, usdc.toLowerCase())) === 4960n,
        "payment posted at confirmation",
    );
    const [p1tx] = await db
        .select()
        .from(s.ledgerTransactions)
        .where(eq(s.ledgerTransactions.sourceKey, "payment:" + p1.id));
    ok(p1tx?.referenceId === p1.id, "payment sourceKey payment:<id>");

    // Reorg: the block with Paid is dropped -> back to submitted.
    const p2 = await payment(30n);
    await tick();
    ok((await state(p2.id)).state === "included", "p2 included");
    await test.request({
        method: "anvil_reorg",
        params: [1, []],
    } as never);
    const paidLogs = await pub.getLogs({
        address: acct,
        fromBlock: p2.receipt.blockNumber,
    });
    ok(
        !paidLogs.some((l) => l.transactionHash === p2.receipt.transactionHash),
        "anvil_reorg dropped the pay tx",
    );
    await tick();
    ok(
        (await state(p2.id)).state === "submitted",
        "reorg -> back to submitted",
    );
    await mine(CONF + 1);
    await tick();
    ok(
        (await state(p2.id)).state === "submitted",
        "dropped payment not confirmed",
    );
    ok(
        (await accountBalance(db, A, usdc.toLowerCase())) === 4960n,
        "dropped payment not posted",
    );

    // Revert: over the per-payment cap. p2 and p3 have no stored deadline at first: never taken as passed.
    const p3 = await payment(500n);
    ok(p3.receipt.status === "reverted", "over-cap pay() reverted");
    await mine(CONF);
    await tick();
    const r3 = await state(p3.id);
    ok(
        r3.state === "submitted" &&
            r3.reason === `reverted onchain: ${p3.receipt.transactionHash}` &&
            r3.windowIndex === window &&
            (await state(p2.id)).state === "submitted",
        "revert, no deadline stored: submitted, reservation kept",
    );
    await db
        .update(s.paymentRequests)
        .set({ signedDeadline: 1n })
        .where(eq(s.paymentRequests.id, p3.id));
    await mine(1);
    await tick();
    const f = await state(p3.id);
    ok(
        f.state === "failed" && f.windowIndex === null,
        "past the signed deadline: failed, windowIndex cleared",
    );
    const [res] = await db
        .select()
        .from(s.reservations)
        .where(
            and(
                eq(s.reservations.accountId, A),
                eq(s.reservations.windowIndex, window),
            ),
        );
    ok(res.reserved === "0", "reservation released");

    // A stranger's reverted call with our requestId must not fail our payment.
    const p4 = await payment(20n, { foreignFirst: true });
    await tick();
    const [res4] = await db
        .select()
        .from(s.reservations)
        .where(
            and(
                eq(s.reservations.accountId, A),
                eq(s.reservations.windowIndex, window),
            ),
        );
    ok(
        (await state(p4.id)).state === "included" && res4.reserved === "20",
        "final foreign revert ignored: included, reservation kept",
    );
    await mine(CONF);
    await tick();
    ok((await state(p4.id)).state === "confirmed", "p4 confirmed");

    // A Paid with our requestId that pays something else: booked, but the request is not confirmed.
    for (const [name, differs] of [
        ["amount", { amount: "21" }],
        ["recipient", { recipient: owner.toLowerCase() }],
        ["token", { token: ETH }],
    ] as const) {
        const x = await payment(20n);
        await db
            .update(s.paymentRequests)
            .set(differs)
            .where(eq(s.paymentRequests.id, x.id));
        const bal = await accountBalance(db, A, usdc.toLowerCase());
        await tick();
        const tail = (await state(x.id)).state;
        await mine(CONF);
        await tick();
        ok(
            tail === "submitted" &&
                (await state(x.id)).state === "submitted" &&
                (await accountBalance(db, A, usdc.toLowerCase())) === bal - 20n,
            `Paid with another ${name}: not included or confirmed, ledger posted`,
        );
    }

    // A pay() to an agent hot wallet posts as a top-up (D22).
    const hotWallet = await createKey(db, "hot_wallet", "x".repeat(32));
    await send(owner, acct, acctAbi, "setRecipients", [
        [{ token: usdc, recipient: hotWallet, allowed: true }],
    ]);
    const p6 = await payment(10n, { to: hotWallet as Address });
    await mine(CONF);
    await tick();
    const [topUp] = await db
        .select()
        .from(s.ledgerTransactions)
        .where(eq(s.ledgerTransactions.sourceKey, "payment:" + p6.id));
    ok(
        topUp?.type === "hot_wallet_topup" && topUp.referenceId === p6.id,
        "Paid to a hot wallet posted as top-up",
    );
    ok(
        (
            await db
                .select()
                .from(s.ledgerTransactions)
                .where(eq(s.ledgerTransactions.sourceKey, "payment:" + p4.id))
        )[0]?.type === "payment",
        "Paid to another recipient posted as payment",
    );

    // A Paid with no payment request is still booked, under its log key.
    const p5 = await payment(15n, { row: false });
    await mine(CONF);
    await tick();
    const paidLog = p5.receipt.logs.find(
        (l) => l.address.toLowerCase() === acct.toLowerCase(),
    )!;
    const [orphan] = await db
        .select()
        .from(s.ledgerTransactions)
        .where(
            eq(
                s.ledgerTransactions.sourceKey,
                `${p5.receipt.transactionHash.toLowerCase()}:${paidLog.logIndex}`,
            ),
        );
    ok(
        orphan?.type === "payment" && orphan.referenceId === null,
        "unmatched Paid posted with log sourceKey",
    );

    // An unmatched Paid to a hot wallet is a top-up too.
    const p7 = await payment(5n, { row: false, to: hotWallet as Address });
    await mine(CONF);
    await tick();
    const log7 = p7.receipt.logs.find(
        (l) => l.address.toLowerCase() === acct.toLowerCase(),
    )!;
    const [orphanTop] = await db
        .select()
        .from(s.ledgerTransactions)
        .where(
            eq(
                s.ledgerTransactions.sourceKey,
                `${p7.receipt.transactionHash.toLowerCase()}:${log7.logIndex}`,
            ),
        );
    ok(
        orphanTop?.type === "hot_wallet_topup" &&
            orphanTop.referenceId === null,
        "unmatched Paid to a hot wallet posted as top-up",
    );

    // Withdrawals, USDC and ETH.
    await send(owner, acct, acctAbi, "withdraw", [usdc, owner, 60n]);
    await send(owner, acct, acctAbi, "withdraw", [ETH, owner, 5n]);
    await mine(CONF);
    await tick();
    const chainUsdc = await pub.readContract({
        address: usdc,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [acct],
    });
    ok(
        (await accountBalance(db, A, usdc.toLowerCase())) === chainUsdc &&
            chainUsdc === 4790n,
        "USDC ledger = balanceOf after withdrawal",
    );
    ok(
        (await accountBalance(db, A, ETH)) ===
            (await pub.getBalance({ address: acct })),
        "ETH ledger = eth_getBalance after withdrawal",
    );

    // Agent row added after its account was deployed, funded and configured.
    const agentId2 = keccak256(toHex("agent-2"));
    const acct2 = await predict(agentId2);
    await send(owner, usdc, usdcAbi, "mint", [acct2, 300n]);
    await deployAccount(agentId2);
    await send(owner, acct2, acctAbi, "setPolicies", [
        [
            {
                token: usdc,
                policy: { allowed: true, maxPerPayment: 7n, maxPerWindow: 8n },
            },
        ],
    ]);
    await send(owner, usdc, usdcAbi, "mint", [acct2, 50n]);
    await sendEth(acct2, 4n);
    await mine(CONF);
    await tick();
    const [agent2] = await db
        .insert(s.agents)
        .values({ agentId: agentId2, name: "a2", owner: owner.toLowerCase() })
        .returning();
    // The node fails once, after the account's own events were read: nothing is saved, the next pass does it all.
    let calls = 0;
    const failing = new Proxy(pub, {
        get: (t, k) =>
            k === "getLogs"
                ? (a: never) => {
                      // 1: AccountCreated, 2: transfers in the deploy block, 3: the account's history.
                      if (++calls === 3) throw new Error("node down");
                      return t.getLogs(a);
                  }
                : Reflect.get(t, k),
    });
    const ledger0 = await ledgerRows();
    await rejects(watchOnce(db, failing, opts), "late agent: node call fails");
    ok(
        calls === 3 &&
            !(
                await db
                    .select()
                    .from(s.accounts)
                    .where(eq(s.accounts.agentId, agent2.id))
            ).length &&
            (await ledgerRows()) === ledger0,
        "late agent: a failed replay saves neither the account nor its funding",
    );
    await tick();
    const [acc2] = await db
        .select()
        .from(s.accounts)
        .where(eq(s.accounts.agentId, agent2.id));
    ok(acc2?.address === acct2.toLowerCase(), "late agent: account mirrored");
    ok(
        (await accountBalance(db, acc2.id, usdc.toLowerCase())) === 350n &&
            (await accountBalance(db, acc2.id, ETH)) === 4n,
        "late agent: pre-deploy and later funding booked once",
    );
    const [pol2] = await db
        .select()
        .from(s.accountPolicies)
        .where(eq(s.accountPolicies.accountId, acc2.id));
    ok(pol2?.maxPerWindow === "8", "late agent: policy replayed");

    // USDC sent to the address in the deploy block, before AccountCreated.
    const agentId4 = keccak256(toHex("agent-4"));
    await db
        .insert(s.agents)
        .values({ agentId: agentId4, name: "a4", owner: owner.toLowerCase() });
    const acct4 = await predict(agentId4);
    await test.setAutomine(false);
    const h1 = await W.writeContract({
        address: usdc,
        abi: usdcAbi,
        functionName: "mint",
        args: [acct4, 13n],
    });
    const h2 = await W.writeContract({
        address: factory,
        abi: art("AgentAccountFactory").abi,
        functionName: "deploy",
        args: [owner, agentId4, 1n],
        gas: 3_000_000n,
    });
    await mine(1);
    await test.setAutomine(true);
    const [r1, r2] = await Promise.all(
        [h1, h2].map((hash) => pub.waitForTransactionReceipt({ hash })),
    );
    ok(
        r1.blockNumber === r2.blockNumber &&
            r1.transactionIndex < r2.transactionIndex,
        "mint and deploy in one block, mint first",
    );
    await mine(CONF);
    await tick();
    const [acc4] = await db
        .select()
        .from(s.accounts)
        .where(eq(s.accounts.address, acct4.toLowerCase()));
    ok(
        (await accountBalance(db, acc4.id, usdc.toLowerCase())) === 13n,
        "same-block pre-deploy Transfer booked: ledger = balanceOf",
    );

    // A stranger deploys with our agentId and their own owner; an agent with no registered owner records nothing.
    const agentId3 = keccak256(toHex("agent-3"));
    await db.insert(s.agents).values({ agentId: agentId3, name: "a3" });
    const rowsBefore = await ledgerRows();
    const accountsBefore = (await db.select().from(s.accounts)).length;
    for (const id of [agentId, agentId3]) {
        await send(relayer, factory, art("AgentAccountFactory").abi, "deploy", [
            relayer,
            id,
            9n,
        ]);
        const foreign = (await pub.readContract({
            address: factory,
            abi: art("AgentAccountFactory").abi,
            functionName: "predict",
            args: [relayer, id, 9n],
        })) as Address;
        await send(owner, usdc, usdcAbi, "mint", [foreign, 11n]);
    }
    await send(owner, factory, art("AgentAccountFactory").abi, "deploy", [
        owner,
        agentId3,
        1n,
    ]);
    await mine(CONF);
    await tick();
    ok(
        (await db.select().from(s.accounts)).length === accountsBefore,
        "foreign-owner and unregistered-owner accounts not mirrored",
    );
    ok((await ledgerRows()) === rowsBefore, "and nothing posted for them");

    // Replay from block 0: nothing posts twice, mirror unchanged.
    const before = await ledgerRows();
    await db.delete(s.chainCursors);
    await tick();
    ok((await ledgerRows()) === before, "replay posts nothing");
    ok(
        (await accountBalance(db, A, usdc.toLowerCase())) === 4790n &&
            (await accountBalance(db, acc2.id, usdc.toLowerCase())) === 350n,
        "balance unchanged by replay",
    );
    const [pu2] = await db
        .select()
        .from(s.accountPolicies)
        .where(
            and(
                eq(s.accountPolicies.accountId, A),
                eq(s.accountPolicies.token, usdc.toLowerCase()),
            ),
        );
    ok(pu2.hardCeiling === "777", "replay keeps hard_ceiling");
    ok((await state(p1.id)).state === "confirmed", "replay keeps states");

    // After downtime the cursor catches up in chunks of MAX_PASS_BLOCKS.
    const cursorAt = async () =>
        (await db.select().from(s.chainCursors))[0].block;
    const c0 = await cursorAt();
    await mine(Number(MAX_PASS_BLOCKS) + 10);
    await tick();
    const c1 = await cursorAt();
    await tick();
    ok(
        c1 === c0 + MAX_PASS_BLOCKS &&
            (await cursorAt()) ===
                (await pub.getBlockNumber({ cacheTime: 0 })) - BigInt(CONF),
        "long gap: one pass moves the cursor MAX_PASS_BLOCKS, the next one to safe",
    );

    // The loop logs a node failure through errLog: which part, the cause, frames, no signature.
    const secret = "ab".repeat(65);
    const refusing = createPublicClient({
        transport: custom(
            {
                request: async () => {
                    throw new Error(`refused 0x${secret}`);
                },
            },
            { retryCount: 0 },
        ),
    }) as PublicClient;
    const line = await new Promise<unknown>((error) =>
        startWatcher(
            db,
            refusing,
            { usdc, factory, confirmations: CONF, fromBlock: 0n },
            3_600_000,
            { error },
        ),
    );
    ok(
        typeof line === "string" &&
            line.startsWith("watcher: pass failed: ") &&
            line.includes("refused [cut]") &&
            /\n {4}at .*:\d+:\d+/.test(line) &&
            !line.includes(secret),
        "loop failure: logged with its part, cause and frames, no signature",
    );
} finally {
    await drop();
    anvil.kill();
}
