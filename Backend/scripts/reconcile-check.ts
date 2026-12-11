// Reconciliation on anvil + real Postgres: no drift after funding/payments/withdrawals, drift on forced ETH and on a missing ledger row.
// Needs `anvil` and `forge` on PATH (Foundry) and DATABASE_URL.
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { and, eq } from "drizzle-orm";
import {
    createPublicClient,
    createTestClient,
    createWalletClient,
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
import { reconcileOnce } from "../src/services/reconcile.js";
import { startWatcher, watchOnce } from "../src/services/watcher.js";
import { freshDb, ok } from "./lib/harness.js";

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
const transport = http(`http://127.0.0.1:${port}`);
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
        const hash = await W.deployContract({ ...art(name), args: [] });
        return (await pub.waitForTransactionReceipt({ hash })).contractAddress!;
    };
    const usdc = await deploy("MockUSDC");
    const factory = await deploy("AgentAccountFactory");
    const facAbi = art("AgentAccountFactory").abi;
    const acctAbi = art("AgentAccount").abi;
    const usdcAbi = art("MockUSDC").abi;
    const send = async (
        from: Address,
        address: Address,
        abi: Abi,
        functionName: string,
        args: unknown[],
    ) =>
        pub.waitForTransactionReceipt({
            hash: await wallet(from).writeContract({
                address,
                abi,
                functionName,
                args,
            }),
        });
    const sendEth = async (to: Address, value: bigint) =>
        pub.waitForTransactionReceipt({
            hash: await W.sendTransaction({ to, value }),
        });
    const mine = (n: number) => test.mine({ blocks: n });
    const opts = { usdc, factory, confirmations: CONF, fromBlock: 0n };
    const tick = () => watchOnce(db, pub, opts);
    const quiet = { error: () => {} };
    const reconcile = () => reconcileOnce(db, pub, usdc, quiet);
    const setEth = async (a: Address, delta: bigint) =>
        test.request({
            method: "anvil_setBalance",
            params: [a, toHex((await pub.getBalance({ address: a })) + delta)],
        } as never);

    ok((await reconcile()).length === 0, "no cursor yet: nothing to compare");

    const agentId = keccak256(toHex("agent-1"));
    await db
        .insert(s.agents)
        .values({ agentId, name: "a1", owner: owner.toLowerCase() });
    const acct = (await pub.readContract({
        address: factory,
        abi: facAbi,
        functionName: "predict",
        args: [owner, agentId, 1n],
    })) as Address;
    await send(owner, factory, facAbi, "deploy", [owner, agentId, 1n]);
    await send(owner, usdc, usdcAbi, "mint", [acct, 5000n]);
    await sendEth(acct, 70n);

    // A payment and withdrawals.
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
        ],
    ]);
    await send(owner, acct, acctAbi, "setRecipients", [
        [{ token: usdc, recipient, allowed: true }],
    ]);
    await send(owner, acct, acctAbi, "addSessionKey", [sk.address, 2n ** 40n]);
    const intent = {
        account: acct,
        token: usdc,
        recipient,
        amount: 40n,
        requestId: keccak256(toHex("req-0")),
        deadline: 2n ** 40n,
    };
    const sig = await sk.signTypedData({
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
    await send(relayer, acct, acctAbi, "pay", [intent, sig]);
    await send(owner, acct, acctAbi, "withdraw", [usdc, owner, 60n]);
    await send(owner, acct, acctAbi, "withdraw", [ETH, owner, 5n]);
    await mine(CONF);
    await tick();
    const [row] = await db.select().from(s.accounts);
    ok(!!row, "account mirrored");
    ok(
        (await reconcile()).length === 0,
        "no drift after funding, payment, withdrawals",
    );

    // Funds mined but not yet confirmed: the cursor is behind the chain, still no drift.
    await send(owner, usdc, usdcAbi, "mint", [acct, 9n]);
    await sendEth(acct, 3n);
    await tick();
    ok(
        (await reconcile()).length === 0,
        "chain ahead of the cursor: compared at the cursor block, no drift",
    );
    await mine(CONF);
    await tick();
    ok((await reconcile()).length === 0, "no drift once confirmed");

    // Many funding events in one range: after a full watcher pass the ledger matches the chain.
    for (let i = 0; i < 60; i++)
        await send(owner, usdc, usdcAbi, "mint", [acct, 1n]);
    await mine(CONF);
    await tick();
    ok(
        (await reconcile()).length === 0,
        "60 funding events in one range: no drift",
    );

    // ETH forced in without an event.
    await setEth(acct, 7n);
    await mine(CONF + 1);
    await tick();
    let d = await reconcile();
    ok(
        d.length === 1 &&
            d[0].token === ETH &&
            d[0].accountId === row.id &&
            d[0].diff === 7n,
        "forced ETH: one ETH drift, diff 7",
    );
    const seen: string[] = [];
    await reconcileOnce(db, pub, usdc, { error: (m) => seen.push(String(m)) });
    ok(
        seen.length === 1 &&
            seen[0].includes(row.id) &&
            seen[0].includes("token=" + ETH) &&
            seen[0].includes("diff=7"),
        "drift logged with account, token, ledger, chain, diff",
    );

    // Heal the ETH side, then lose the last funding transaction (the 9 USDC mint).
    await setEth(acct, -7n);
    await mine(CONF + 1);
    await tick();
    ok((await reconcile()).length === 0, "no drift after balance restored");
    const [mint] = await db
        .select()
        .from(s.ledgerEntries)
        .where(
            and(
                eq(s.ledgerEntries.accountId, row.id),
                eq(s.ledgerEntries.token, usdc.toLowerCase()),
                eq(s.ledgerEntries.amount, "9"),
            ),
        );
    const tx = { id: mint.transactionId };
    const entries = await db
        .select()
        .from(s.ledgerEntries)
        .where(eq(s.ledgerEntries.transactionId, tx.id));
    await db
        .delete(s.ledgerEntries)
        .where(eq(s.ledgerEntries.transactionId, tx.id));
    await db
        .delete(s.ledgerTransactions)
        .where(eq(s.ledgerTransactions.id, tx.id));
    d = await reconcile();
    const lost = entries.find((e) => e.accountId === row.id)!;
    ok(
        d.length === 1 &&
            d[0].token === lost.token &&
            d[0].diff === BigInt(lost.amount),
        "missing ledger row: drift equals the lost amount",
    );

    // The background loop reconciles after a successful pass and logs the drift.
    const seen2: string[] = [];
    startWatcher(db, pub, opts, 50, { error: (m) => seen2.push(String(m)) }, 1);
    for (let i = 0; i < 100 && !seen2.length; i++)
        await new Promise((r) => setTimeout(r, 50));
    ok(
        seen2.some((m) => m.includes("DRIFT") && m.includes(row.id)),
        "startWatcher reconciles after a watcher pass and logs drift",
    );
} finally {
    await drop();
    anvil.kill();
}
