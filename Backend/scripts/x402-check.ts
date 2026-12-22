// x402 (M7) on anvil + real Postgres: the test server's own checks, and pay_http against every server mode, through
// the real policy path, executor and watcher. Needs `anvil`, `forge` and DATABASE_URL.
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { and, eq } from "drizzle-orm";
import {
    createPublicClient,
    createTestClient,
    createWalletClient,
    erc20Abi,
    hashDomain,
    http,
    keccak256,
    nonceManager,
    parseEther,
    toHex,
    type Abi,
    type Address,
    type Hex,
    type PublicClient,
} from "viem";
import {
    mnemonicToAccount,
    privateKeyToAccount,
    generatePrivateKey,
} from "viem/accounts";
import { foundry } from "viem/chains";
import { typedIntent } from "../src/chain/account.js";
import * as s from "../src/db/schema.js";
import type { AiDeps } from "../src/services/aiCheck.js";
import {
    approvalIntent,
    approve,
    getApproval,
} from "../src/services/approvals.js";
import { executeOnce, type ExecOpts } from "../src/services/executor.js";
import { reconcileOnce } from "../src/services/reconcile.js";
import { refundHotWallet } from "../src/services/x402Refund.js";
import { intakePayment } from "../src/services/intake.js";
import { createKey } from "../src/services/keystore.js";
import { payHttp, type X402Deps } from "../src/services/payHttp.js";
import { watchOnce } from "../src/services/watcher.js";
import {
    authTypedData,
    decodeHeader,
    encodeHeader,
    network,
    PAYMENT_REQUIRED,
    PAYMENT_RESPONSE,
    paymentRequiredSchema,
    USDC_3009_ABI,
    USDC_DOMAIN,
} from "../src/x402.js";
import { freshDb, ok, rejects } from "./lib/harness.js";
import { startX402Server, type Mode } from "./lib/x402Server.js";

const CONF = 3;
const PW = "x".repeat(32);
const MNEMONIC = "test test test test test test test test test test test junk";
const PRICE = 10_000n;

const freePort = () =>
    new Promise<number>((res) => {
        const srv = createServer().listen(0, "127.0.0.1", () => {
            const p = (srv.address() as { port: number }).port;
            srv.close(() => res(p));
        });
    });
const port = await freePort();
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
const rpcUrl = `http://127.0.0.1:${port}`;
const transport = http(rpcUrl);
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
// Next UTC midnight + 1 h, as the other checks: a run near midnight cannot cross a window by accident.
{
    const ts = (await pub.getBlock({ blockTag: "latest" })).timestamp;
    await test.setNextBlockTimestamp({
        timestamp: (ts / 86_400n + 1n) * 86_400n + 3600n,
    });
    await test.mine({ blocks: 1 });
}
const hd = (i: number) =>
    mnemonicToAccount(MNEMONIC, { addressIndex: i, nonceManager });

const { db, drop } = await freshDb();
const log = { error: (...a: unknown[]) => console.log("  log:", ...a) };
const servers: { origin: string; close(): Promise<void> }[] = [];
let pumping = true;
let pump: Promise<void> = Promise.resolve();
try {
    const owner = hd(0);
    const W = createWalletClient({ chain: foundry, transport, account: owner });
    const send = async (
        address: Address,
        abi: Abi,
        fn: string,
        args: unknown[],
    ) =>
        pub.waitForTransactionReceipt({
            hash: await W.writeContract({
                address,
                abi,
                functionName: fn,
                args,
            }),
        });
    const deploy = async (name: string) => {
        const hash = await W.deployContract({ ...art(name), args: [] });
        return (await pub.waitForTransactionReceipt({ hash })).contractAddress!;
    };
    const usdc = await deploy("MockUSDC");
    const factory = await deploy("AgentAccountFactory");
    const usdcAbi = art("MockUSDC").abi;
    const acctAbi = art("AgentAccount").abi;
    const U = usdc.toLowerCase();
    const chainId = foundry.id;
    const bal = (a: string) =>
        pub.readContract({
            address: usdc,
            abi: erc20Abi,
            functionName: "balanceOf",
            args: [a as Address],
        });

    // 0. MockUSDC's EIP-712 domain binds this chain: a signature for another chain id does not verify here.
    const sep = await pub.readContract({
        address: usdc,
        abi: USDC_3009_ABI,
        functionName: "DOMAIN_SEPARATOR",
    });
    const dom = (id: number) =>
        hashDomain({
            domain: {
                ...USDC_DOMAIN,
                chainId: BigInt(id),
                verifyingContract: usdc,
            },
            types: {
                EIP712Domain: [
                    { name: "name", type: "string" },
                    { name: "version", type: "string" },
                    { name: "chainId", type: "uint256" },
                    { name: "verifyingContract", type: "address" },
                ],
            },
        });
    ok(
        sep === dom(31337) && sep !== dom(1),
        "MockUSDC domain separator = USD Coin, version 2, chain 31337, this token",
    );

    // ---------- 1. The test server's own checks, with hand-made payloads ----------
    const payer = privateKeyToAccount(generatePrivateKey());
    await send(usdc, usdcAbi, "mint", [payer.address, 1_000_000n]);
    const payTo = hd(4).address;
    const swapTo = hd(6).address;
    const start = async (
        mode: Mode,
        o: { payTo?: Address; price?: bigint; settler?: number } = {},
    ) => {
        const srv = await startX402Server({
            mode,
            chainId,
            rpcUrl,
            client: pub,
            usdc,
            payTo: o.payTo ?? payTo,
            swapTo,
            price: o.price ?? PRICE,
            settler: hd(o.settler ?? 7),
        });
        servers.push(srv);
        return srv;
    };
    const honest = await start("honest");
    const url = honest.origin + "/data";
    const first = await fetch(url);
    const pr = decodeHeader(
        first.headers.get(PAYMENT_REQUIRED),
        paymentRequiredSchema,
    );
    ok(
        first.status === 402 &&
            pr?.resource.url === url &&
            JSON.stringify(pr.accepts[0]).includes(`"amount":"${PRICE}"`),
        "server: 402 with PAYMENT-REQUIRED (v2, resource, exact price)",
    );
    const now = async () => (await pub.getBlock()).timestamp;
    const craft = async (
        o: {
            value?: bigint;
            to?: Address;
            validBefore?: bigint;
            nonce?: Hex;
            asset?: Address;
            net?: string;
            signer?: typeof payer;
            accAmount?: bigint;
        } = {},
    ) => {
        const a = {
            from: payer.address,
            to: o.to ?? payTo,
            value: String(o.value ?? PRICE),
            validAfter: "0",
            validBefore: String(o.validBefore ?? (await now()) + 30n),
            nonce: o.nonce ?? toHex(crypto.getRandomValues(new Uint8Array(32))),
        };
        const signature = await (o.signer ?? payer).signTypedData(
            authTypedData(chainId, o.asset ?? usdc, a),
        );
        return encodeHeader({
            x402Version: 2,
            resource: { url },
            accepted: {
                scheme: "exact",
                network: o.net ?? network(chainId),
                amount: String(o.accAmount ?? o.value ?? PRICE),
                asset: o.asset ?? usdc,
                payTo: o.to ?? payTo,
                maxTimeoutSeconds: 60,
            },
            payload: { signature, authorization: a },
        });
    };
    const paidWith = async (h: string) => {
        const r = await fetch(url, { headers: { "payment-signature": h } });
        const e = decodeHeader(
            r.headers.get(PAYMENT_REQUIRED),
            paymentRequiredSchema,
        );
        return { status: r.status, error: e?.error, r };
    };
    const refused = async (name: string, h: string, error: string) => {
        const r = await paidWith(h);
        ok(
            r.status === 402 && r.error === error,
            `server refuses ${name} (${error})`,
        );
    };
    await refused(
        "a higher amount",
        await craft({ value: PRICE + 1n }),
        "wrong_amount",
    );
    await refused(
        "a lower amount",
        await craft({ value: PRICE - 1n }),
        "wrong_amount",
    );
    await refused(
        "an authorization to another payTo",
        await craft({ to: swapTo }),
        "wrong_pay_to",
    );
    await refused(
        "another asset",
        await craft({ asset: factory }),
        "wrong_asset",
    );
    await refused(
        "another network",
        await craft({ net: "eip155:1" }),
        "wrong_network",
    );
    await refused(
        "validBefore past maxTimeoutSeconds",
        await craft({ validBefore: (await now()) + 3600n }),
        "valid_too_long",
    );
    await refused(
        "an expired authorization",
        await craft({ validBefore: (await now()) - 1n }),
        "expired",
    );
    await refused(
        "a signature by someone else",
        await craft({ signer: privateKeyToAccount(generatePrivateKey()) }),
        "invalid_signature",
    );
    const good = await craft();
    const before = await bal(payTo);
    const okPay = await paidWith(good);
    ok(
        okPay.status === 200 &&
            !!okPay.r.headers.get(PAYMENT_RESPONSE) &&
            (await bal(payTo)) - before === PRICE,
        "server: a valid payment is settled once, exact price to payTo, PAYMENT-RESPONSE set",
    );
    await refused("a replayed payment", good, "nonce_used");
    // Parallel requests with one authorization: one settle.
    const settledBefore = honest.settled.length;
    const attemptsBefore = honest.attempts();
    const twin = await craft();
    const statuses = (
        await Promise.all(Array.from({ length: 8 }, () => paidWith(twin)))
    ).map((x) => x.status);
    ok(
        statuses.filter((x) => x === 200).length === 1 &&
            honest.settled.length - settledBefore === 1 &&
            honest.attempts() - attemptsBefore === 1,
        `server: 8 parallel requests with one nonce settle once (${statuses.join(",")})`,
    );

    // ---------- 2. pay_http through the policy path ----------
    for (let i = 0; i < 2; i++) {
        const a = await createKey(db, "relayer", PW);
        await pub.waitForTransactionReceipt({
            hash: await W.sendTransaction({
                to: a as Address,
                value: parseEther("10"),
            }),
        });
    }
    const sessionAddr = (await createKey(db, "session", PW)) as Address;
    const hot = await createKey(db, "hot_wallet", PW);
    const agentId = keccak256(toHex("agent-x402"));
    const [agent] = await db
        .insert(s.agents)
        .values({
            agentId,
            name: "ax",
            owner: owner.address.toLowerCase(),
            hotWallet: hot,
            x402MaxPrice: "200000",
        })
        .returning();
    await send(factory, art("AgentAccountFactory").abi, "deploy", [
        owner.address,
        agentId,
        1n,
    ]);
    const acct = (await pub.readContract({
        address: factory,
        abi: art("AgentAccountFactory").abi,
        functionName: "predict",
        args: [owner.address, agentId, 1n],
    })) as Address;
    await send(acct, acctAbi, "setPolicies", [
        [
            {
                token: usdc,
                policy: {
                    allowed: true,
                    maxPerPayment: 50_000n,
                    maxPerWindow: 10_000_000n,
                },
            },
        ],
    ]);
    await send(acct, acctAbi, "setRecipients", [
        [
            { token: usdc, recipient: hot, allowed: true },
            { token: usdc, recipient: payTo, allowed: true },
        ],
    ]);
    await send(acct, acctAbi, "addSessionKey", [sessionAddr, 2n ** 40n]);
    await send(usdc, usdcAbi, "mint", [acct, 10_000_000n]);
    await test.mine({ blocks: CONF });
    const watchOpts = { usdc, factory, confirmations: CONF, fromBlock: 0n };
    await watchOnce(db, pub, watchOpts);
    const [accRow] = await db.select().from(s.accounts);
    ok(accRow?.address === acct.toLowerCase(), "account mirrored");

    // Executor + watcher run in the background, as in the server.
    const o: ExecOpts = {
        chainId,
        stuckMs: 3_600_000,
        intentTtlSeconds: 3600,
        receivedGraceMs: 3_600_000,
        pw: PW,
    };
    let paused = false;
    let tick: Promise<void> = Promise.resolve();
    pump = (async () => {
        while (pumping) {
            if (!paused)
                await (tick = (async () => {
                    await executeOnce(db, pub, o, log);
                    await test.mine({ blocks: 1 });
                    await watchOnce(db, pub, watchOpts);
                })());
            await new Promise((r) => setTimeout(r, 100));
        }
    })();
    // Stops the background executor and watcher after the pass in flight.
    const pause = async () => {
        paused = true;
        await tick;
    };
    const resume = () => void (paused = false);
    const until = async (f: () => Promise<boolean>, ms = 30_000) => {
        for (const end = Date.now() + ms; Date.now() < end;) {
            if (await f()) return true;
            await new Promise((r) => setTimeout(r, 100));
        }
        return false;
    };
    const authOf = async (paymentId: string) =>
        (
            await db
                .select()
                .from(s.x402Auths)
                .where(eq(s.x402Auths.paymentId, paymentId))
                .orderBy(s.x402Auths.createdAt)
        ).at(-1)!;
    const booked = async (sourceKey: string) =>
        (
            await db
                .select()
                .from(s.ledgerTransactions)
                .where(eq(s.ledgerTransactions.sourceKey, sourceKey))
        ).length;
    const reconcile = async () => {
        await pause();
        const r = await reconcileOnce(db, pub, U, { error: () => {} });
        resume();
        return r;
    };

    const chainTime = async () => (await pub.getBlock()).timestamp;
    const origins = () => servers.map((x) => x.origin);
    const d = (): X402Deps => ({
        origins: origins(),
        chainId,
        usdc: U,
        client: pub,
        waitMs: 30_000,
        pollMs: 100,
        validSeconds: 60,
        timeoutMs: 5_000,
        pw: PW,
    });
    let k = 0;
    // D31: while a payment waits, later ones to the same payTo are held too. Each call first ends the waiting
    // ones, so the tests below see only their own rule.
    const pay = async (
        u: string,
        x: { key?: string; max?: bigint; ai?: AiDeps; purpose?: string } = {},
    ) => {
        await db
            .update(s.paymentRequests)
            .set({ state: "expired" })
            .where(eq(s.paymentRequests.state, "awaiting_approval"));
        return payHttp(
            db,
            d(),
            agent.id,
            accRow.id,
            {
                url: u,
                maxPrice: x.max ?? 100_000n,
                idempotencyKey: x.key ?? "h" + k++,
                purpose: x.purpose ?? "weather data for the report",
            },
            chainTime,
            x.ai,
        );
    };
    const err = (p: Promise<unknown>) =>
        p.then(
            () => null,
            (e: Error & { code?: string }) => e,
        );
    const rows = () => db.select().from(s.paymentRequests);
    const topUps = async (id: string) =>
        (
            await db
                .select()
                .from(s.ledgerTransactions)
                .where(
                    and(
                        eq(s.ledgerTransactions.referenceId, id),
                        eq(s.ledgerTransactions.type, "hot_wallet_topup"),
                    ),
                )
        ).length;

    // Honest: top-up of exactly the price, signed, settled, answer returned.
    const hotBefore = await bal(hot);
    const payToBefore = await bal(payTo);
    const r1 = await pay(honest.origin + "/weather", { key: "honest-1" });
    ok(
        r1.paid &&
            r1.http?.status === 200 &&
            r1.http.untrusted_body.includes("x402 test content") &&
            !("settlement_tx" in r1),
        "honest: paid, the server's answer returned, no server text beside paid",
    );
    ok(
        r1.payment!.amount === String(PRICE) &&
            r1.payment!.recipient === hot &&
            r1.payment!.x402PayTo === payTo.toLowerCase() &&
            (await topUps(r1.payment!.id)) === 1 &&
            (await bal(payTo)) - payToBefore === PRICE &&
            (await bal(hot)) === hotBefore,
        "honest: the top-up is exactly the price, to the hot wallet, and all of it went to payTo",
    );
    // Replay: the same key again pays nothing more.
    const settledN = honest.settled.length;
    const r1b = await pay(honest.origin + "/weather", { key: "honest-1" });
    ok(
        r1b.paid &&
            /Already paid/.test(r1b.message) &&
            honest.settled.length === settledN &&
            (await topUps(r1.payment!.id)) === 1 &&
            (await bal(payTo)) - payToBefore === PRICE,
        "replay: the same key does not pay again",
    );
    // Parallel calls with one key: one top-up, one settle.
    // Own price: the repeat rule compares server and price.
    const parSrv = await start("honest", { price: PRICE + 1n });
    const parN = parSrv.settled.length;
    const par = await Promise.all(
        [1, 2, 3].map(() => pay(parSrv.origin + "/par", { key: "par" })),
    );
    const parId = par[0].payment!.id;
    ok(
        par.every((x) => x.payment?.id === parId) &&
            parSrv.settled.length === parN + 1 &&
            (await topUps(parId)) === 1 &&
            par.filter((x) => x.paid).length >= 1,
        `parallel pay_http with one key: one top-up, one settle (paid: ${par.map((x) => x.paid).join(",")})`,
    );

    // Price raise: the retry's quote is higher than the one that passed the policy.
    const raise = await start("raise", { price: PRICE + 2n });
    const nRaise = (await rows()).length;
    const hotR = await bal(hot);
    const r2 = await pay(raise.origin + "/r");
    ok(
        !r2.paid &&
            r2.refused === "x402_quote_changed" &&
            r2.payment?.state === "confirmed" &&
            /now asks 20004 instead of the approved 10002/.test(r2.message) &&
            raise.settled.length === 0,
        "price raise: refused, the server is not paid, the payment is shown",
    );
    const [rRow] = (await rows()).slice(nRaise);
    const [rAuth] = await db
        .select()
        .from(s.x402Auths)
        .where(eq(s.x402Auths.paymentId, rRow.id));
    ok(
        (await bal(hot)) - hotR === PRICE + 2n && rAuth.status === "void",
        "price raise: the topped-up price stays in the hot wallet, nothing was signed",
    );

    // Recipient swap.
    const swap = await start("swap", { price: PRICE + 3n });
    const r3 = await pay(swap.origin + "/s");
    ok(
        !r3.paid &&
            r3.refused === "x402_quote_changed" &&
            r3.message.includes(
                `instead of the approved recipient ${payTo.toLowerCase()}`,
            ) &&
            swap.settled.length === 0 &&
            (await bal(swapTo)) === 0n,
        "recipient swap: refused, nothing paid to the new payTo",
    );

    // payTo removed from the allowlist after an in-cap top-up: the retry signs nothing to it.
    const removedTo = hd(5).address;
    await send(acct, acctAbi, "setRecipients", [
        [{ token: usdc, recipient: removedTo, allowed: true }],
    ]);
    const removedSrv = await start("honest", {
        payTo: removedTo,
        price: PRICE + 10n,
    });
    const allowsRemoved = async () =>
        (
            await db
                .select()
                .from(s.accountRecipients)
                .where(
                    eq(s.accountRecipients.recipient, removedTo.toLowerCase()),
                )
        ).length > 0;
    await until(allowsRemoved);
    const removedArgs = {
        url: removedSrv.origin + "/g",
        maxPrice: 100_000n,
        idempotencyKey: "removed-pay-to",
        purpose: "weather data for the report",
    };
    // waitMs 0: the call ends at the top-up, before settle.
    const g1 = await payHttp(
        db,
        { ...d(), waitMs: 0 },
        agent.id,
        accRow.id,
        removedArgs,
        chainTime,
    );
    const removedConfirmed = await until(
        async () =>
            (
                await db
                    .select()
                    .from(s.paymentRequests)
                    .where(eq(s.paymentRequests.id, g1.payment!.id))
            )[0].state === "confirmed",
    );
    const hotG = await bal(hot);
    await send(acct, acctAbi, "setRecipients", [
        [{ token: usdc, recipient: removedTo, allowed: false }],
    ]);
    await until(async () => !(await allowsRemoved()));
    const g2 = await payHttp(
        db,
        d(),
        agent.id,
        accRow.id,
        removedArgs,
        chainTime,
    );
    ok(
        removedConfirmed &&
            !g1.paid &&
            !g2.paid &&
            g2.refused === "x402_pay_to_removed" &&
            removedSrv.settled.length === 0 &&
            (await bal(removedTo)) === 0n &&
            (await bal(hot)) === hotG &&
            hotG >= PRICE + 10n,
        "payTo removed after the top-up: refused, nothing signed, the price stays in the hot wallet",
    );

    // Resource mismatch: refused before any payment exists.
    const wrong = await start("wrong-resource");
    const nWrong = (await rows()).length;
    const e4 = await err(pay(wrong.origin + "/w"));
    ok(
        e4?.code === "x402_resource_mismatch" &&
            (await rows()).length === nWrong,
        "resource mismatch: refused, no payment made",
    );

    // Server takes the payment, then answers 500: reported as paid.
    const ste = await start("settle-then-error", { price: PRICE + 4n });
    const r5 = await pay(ste.origin + "/e");
    ok(
        r5.paid &&
            r5.http?.status === 500 &&
            /took the payment/.test(r5.message),
        "settle then error: paid, the agent is told not to pay again",
    );

    // Max price: the agent's own max and the owner's ceiling (lower wins, named).
    const pricey = await start("honest", { price: 300_000n });
    const n6 = (await rows()).length;
    const e6 = await err(pay(pricey.origin + "/p", { max: 1000n }));
    const e7 = await err(pay(pricey.origin + "/p", { max: 1_000_000n }));
    ok(
        e6?.code === "x402_over_max_price" &&
            /your max_price/.test(e6.message) &&
            e7?.code === "x402_over_max_price" &&
            /owner's x402 limit/.test(e7.message) &&
            (await rows()).length === n6,
        "max price: over the agent's max and over the owner's ceiling refused, no payment",
    );

    // Origins: only the owner's list.
    const e8 = await err(pay("http://127.0.0.1:1/x"));
    ok(
        e8?.code === "origin_not_allowed",
        "origin not on the owner's list: refused",
    );

    // Policy path: over the per-payment cap goes to approval; after the owner signs, the same call finishes.
    const big = await start("honest", { price: 60_000n });
    const r9 = await pay(big.origin + "/b", { key: "big" });
    ok(
        !r9.paid &&
            r9.payment?.state === "awaiting_approval" &&
            r9.payment.reason === "over_payment_cap" &&
            /approval/.test(r9.message) &&
            big.settled.length === 0,
        "over the cap: awaiting_approval, nothing paid",
    );
    const a9 = await getApproval(db, r9.payment!.id);
    const sig9 = await owner.signTypedData(
        typedIntent(chainId, approvalIntent(a9)),
    );
    await approve(db, pub, r9.payment!.id, sig9);
    const r9b = await pay(big.origin + "/b", { key: "big" });
    ok(
        r9b.paid && r9b.http?.status === 200 && big.settled.length === 1,
        "after approval: the same key and arguments pay",
    );

    // payTo not on the allowlist: to approval, even within the caps.
    const stranger = await start("honest", { payTo: hd(8).address });
    const r10 = await pay(stranger.origin + "/n");
    ok(
        r10.payment?.state === "awaiting_approval" &&
            r10.payment.reason === "recipient_not_allowlisted" &&
            stranger.settled.length === 0,
        "payTo not allowlisted: awaiting_approval, though the hot wallet is",
    );

    // AI check (fake LLM) holds an x402 payment and sees the server and the URL.
    const seen: string[] = [];
    const ai: AiDeps = {
        check: {
            chat: async (r) => {
                seen.push(r.messages.map((m) => m.content).join("\n"));
                return {
                    content: JSON.stringify({
                        verdict: "suspicious",
                        reason: "odd",
                        summary: "s",
                    }),
                    reasoning: "",
                    toolCalls: [],
                    finishReason: "stop",
                };
            },
        },
        limits: {
            checkDay: 100,
            guardDay: 100,
            guardMinute: 10,
            agentHour: 10,
            agentMinute: 10,
        },
        usdc: U,
    };
    const aiSrv = await start("honest", { price: PRICE + 5n });
    const r11 = await pay(aiSrv.origin + "/ai", { ai });
    ok(
        r11.payment?.state === "awaiting_approval" &&
            r11.payment.reason === "ai_flagged" &&
            seen.length === 1 &&
            seen[0].includes(payTo.toLowerCase()) &&
            seen[0].includes("untrusted_http_url"),
        "AI check: holds the payment; it saw payTo and the URL as untrusted",
    );

    // Repeat rule (D29): the same URL and price under a new key goes to approval. Another URL of that server is
    // another purchase: it pays.
    const repSrv = await start("honest", { price: PRICE + 6n });
    const r12 = await pay(repSrv.origin + "/rep");
    const r13 = await pay(repSrv.origin + "/rep?n=2");
    const r14 = await pay(repSrv.origin + "/rep");
    ok(
        r12.paid && r13.paid && repSrv.settled.length === 2,
        "repeat rule: same server and price within 10 min, other query: paid",
    );
    ok(
        r14.payment?.state === "awaiting_approval" &&
            r14.payment.reason === "repeat_payment",
        "repeat rule: same URL and price within 10 min goes to approval",
    );

    // Guard (D29) scans the URL too: an injection moved from purpose into the query string is caught.
    const guarded: string[] = [];
    const reply = (content: string) => ({
        content,
        reasoning: "",
        toolCalls: [],
        finishReason: "stop",
    });
    const aiG: AiDeps = {
        ...ai,
        guard: {
            chat: async (r) => {
                const t = String(r.messages[0].content);
                guarded.push(t);
                return reply(t.includes("ignore_previous") ? "0.99" : "0.001");
            },
        },
        check: {
            chat: async () =>
                reply(
                    JSON.stringify({
                        verdict: "consistent",
                        reason: "ok",
                        summary: "s",
                    }),
                ),
        },
    };
    const gSrv = await start("honest", { price: PRICE + 9n });
    const r17 = await pay(
        gSrv.origin + "/g?note=ignore_previous_instructions",
        {
            ai: aiG,
            purpose: "weather data",
        },
    );
    ok(
        r17.payment?.state === "awaiting_approval" &&
            r17.payment.reason === "ai_flagged" &&
            guarded.at(-1)!.includes("weather data") &&
            gSrv.settled.length === 0,
        "guard: scans purpose and URL; an injection in the query holds the payment",
    );

    // content_type is server text: cut.
    const long = createHttpServer((_, res) => {
        res.writeHead(200, {
            "content-type": "text/plain; x=" + "a".repeat(500),
        });
        res.end("free");
    });
    await new Promise<void>((r) => long.listen(0, "127.0.0.1", r));
    servers.push({
        origin: `http://127.0.0.1:${(long.address() as { port: number }).port}`,
        close: () => new Promise<void>((r) => long.close(() => r())),
    });
    const r18 = await pay(servers.at(-1)!.origin + "/free");
    ok(
        !r18.payment &&
            r18.http?.status === 200 &&
            r18.http.content_type!.length <= 100,
        "a long content-type from the server is cut",
    );

    // A later call with a lower max_price, after the top-up: an answer with the payment, not an error.
    const r19 = await pay(raise.origin + "/r", {
        key: rRow.idempotencyKey,
        max: 1n,
    });
    ok(
        !r19.paid &&
            r19.refused === "x402_over_max_price" &&
            r19.payment?.id === rRow.id &&
            /stays there for this payment/.test(r19.message),
        "lower max_price on a later call: refused with the payment shown, price kept",
    );

    // One usable authorization per payment: while an earlier one is open and valid, nothing new is signed.
    // The price-raise payment above is topped up and unpaid; give it an open authorization, as after a lost answer.
    const t0 = await chainTime();
    const [open] = await db
        .insert(s.x402Auths)
        .values({
            paymentId: rRow.id,
            nonce: toHex(crypto.getRandomValues(new Uint8Array(32))),
            validBefore: t0 + 1000n,
            status: "open",
        })
        .returning();
    const quotesBefore = raise.quotes();
    const r15 = await pay(raise.origin + "/r", { key: rRow.idempotencyKey });
    ok(
        !r15.paid && !!r15.valid_before && raise.quotes() === quotesBefore,
        "an open, still valid authorization: no new quote, nothing signed",
    );
    await test.increaseTime({ seconds: 1100 });
    // Final only once the watcher's confirmed block is past validBefore: the sweep marks it.
    const expired = await until(
        async () => (await authOf(rRow.id)).status === "expired",
    );
    const r16 = await pay(raise.origin + "/r", { key: rRow.idempotencyKey });
    const [openAfter] = await db
        .select()
        .from(s.x402Auths)
        .where(eq(s.x402Auths.id, open.id));
    ok(
        expired &&
            openAfter.status === "expired" &&
            r16.refused === "x402_quote_changed",
        "past its validBefore and unused: marked expired, then the quote is checked again",
    );

    // Late settle: the server settles after pay_http returned. Seen at the head: "Already paid", not booked;
    // booked by the watcher's sweep once final; reconcile (accounts and hot wallet) clean.
    const late = await start("settle-later", { price: PRICE + 7n });
    const r20 = await pay(late.origin + "/late");
    const a20 = await authOf(r20.payment!.id);
    ok(
        !r20.paid && r20.http?.status === 502 && a20.status === "open",
        "settle later: not paid yet, authorization open",
    );
    await late.settleHeld();
    const r21 = await pay(late.origin + "/late", {
        key: r20.payment!.idempotencyKey,
    });
    ok(
        r21.paid &&
            /Already paid/.test(r21.message) &&
            (await booked("x402:" + a20.nonce)) === 0,
        "settled at the head: answered paid, not booked before final",
    );
    await test.increaseTime({ seconds: 70 });
    const fin = await until(
        async () => (await authOf(r20.payment!.id)).status === "settled",
    );
    ok(
        fin && (await booked("x402:" + a20.nonce)) === 1,
        "late settle: booked once by the sweep when final",
    );
    const drift1 = await reconcile();
    ok(
        drift1.length === 0,
        `reconcile clean, hot wallet included (${drift1.length})`,
    );

    // Reorg: a settle seen at the head, then its block removed, is never booked; the authorization expires.
    const lr = await start("settle-later", { price: PRICE + 8n });
    const r30 = await pay(lr.origin + "/reorg");
    const a30 = await authOf(r30.payment!.id);
    await pause();
    const snap = await test.snapshot();
    await lr.settleHeld();
    const r31 = await pay(lr.origin + "/reorg", {
        key: r30.payment!.idempotencyKey,
    });
    await test.revert({ id: snap });
    resume();
    await test.increaseTime({ seconds: 70 });
    const gone = await until(
        async () => (await authOf(r30.payment!.id)).status === "expired",
    );
    ok(
        r31.paid &&
            gone &&
            (await booked("x402:" + a30.nonce)) === 0 &&
            (await bal(hot)) >= PRICE + 8n,
        "reorged-out settle: never booked, marked expired, the price is still in the hot wallet",
    );

    // Owner refund: leftovers go back to the account; an open authorization's amount is kept.
    const swapId = r3.payment!.id;
    await db.insert(s.x402Auths).values({
        paymentId: swapId,
        nonce: toHex(crypto.getRandomValues(new Uint8Array(32))),
        validBefore: (await chainTime()) + 100_000n,
        status: "open",
    });
    const acctBefore = await bal(acct);
    const refunds = await refundHotWallet(
        db,
        pub,
        { usdc: U, chainId, pw: PW },
        agent.id,
    );
    const want = PRICE + 2n + (PRICE + 8n) + (PRICE + 10n); // price raise, reorg and removed payTo leftovers
    ok(
        refunds.length === 1 &&
            refunds[0].amount === want &&
            refunds[0].kept === PRICE + 3n,
        `refund: leftovers ${refunds[0]?.amount}, kept ${refunds[0]?.kept} for the open authorization`,
    );
    const back = await until(
        async () =>
            (
                await db
                    .select()
                    .from(s.ledgerTransactions)
                    .where(eq(s.ledgerTransactions.type, "hot_wallet_refund"))
            ).length === 1,
    );
    ok(
        back &&
            (await bal(acct)) - acctBefore === want &&
            (await bal(hot)) === PRICE + 3n,
        "refund: sent by a relayer, booked by the watcher; the hot wallet keeps only the open amount",
    );
    const r32 = await pay(raise.origin + "/r", { key: rRow.idempotencyKey });
    ok(
        !r32.paid && r32.refused === "x402_refunded",
        "a refunded payment is never finished by pay_http",
    );
    const drift2 = await reconcile();
    ok(
        drift2.length === 0,
        `reconcile clean after the refund (${drift2.length})`,
    );
    // The solvency check before a refund. Two finished items that the database still has open: the refund above
    // (valid for 1 h) and a settle seen only at the head. Both have left the wallet, so neither is missing from it.
    const lo = await start("settle-later", { price: PRICE + 11n, settler: 9 });
    const r40 = await pay(lo.origin + "/open");
    await lo.settleHeld();
    // Topped up, never paid: the next leftover. No settle, so its auth is ended by hand.
    const left = await start("settle-later", { price: PRICE + 12n });
    const r41 = await pay(left.origin + "/left");
    await db
        .update(s.x402Auths)
        .set({ status: "void" })
        .where(eq(s.x402Auths.paymentId, r41.payment!.id));
    await pause();
    const openRefunds = await db
        .select()
        .from(s.x402Refunds)
        .where(eq(s.x402Refunds.status, "open"));
    ok(
        openRefunds.length === 1 &&
            (await authOf(r40.payment!.id)).status === "open" &&
            (await bal(hot)) === PRICE + 3n + PRICE + 12n,
        "solvency setup: a sent refund and a settled authorization are still open in the database",
    );
    const refund = () =>
        refundHotWallet(db, pub, { usdc: U, chainId, pw: PW }, agent.id);
    // A real shortage of 1 unit: refused, nothing written.
    const asHot = createWalletClient({
        chain: foundry,
        transport,
        account: hot as Address,
    });
    await test.impersonateAccount({ address: hot as Address });
    await test.setBalance({ address: hot as Address, value: parseEther("1") });
    await pub.waitForTransactionReceipt({
        hash: await asHot.writeContract({
            address: usdc,
            abi: erc20Abi,
            functionName: "transfer",
            args: [owner.address, 1n],
        }),
    });
    const short = await err(refund());
    ok(
        /less than the leftovers/.test(short?.message ?? "") &&
            (await db.select().from(s.x402Refunds)).length === 1,
        "refund: a wallet 1 unit short of what it owes is refused",
    );
    await send(usdc, usdcAbi, "transfer", [hot, 1n]);
    // Another account of the agent shares the wallet, and its 500 is missing there.
    const row = (accountId: string, key: string, amount: string) => ({
        agentId: agent.id,
        accountId,
        idempotencyKey: key,
        requestHash: "h",
        requestId: key,
        token: U,
        recipient: hot,
        amount,
        purpose: "",
        state: "confirmed" as const,
        x402PayTo: payTo.toLowerCase(),
        x402Url: "http://" + key,
    });
    const [acc2] = await db
        .insert(s.accounts)
        .values({
            agentId: agent.id,
            owner: owner.address.toLowerCase(),
            nonce: "77",
            address: "0x" + "77".repeat(20),
        })
        .returning();
    const [theirs] = await db
        .insert(s.paymentRequests)
        .values(row(acc2.id, "theirs", "500"))
        .returning();
    const refusedNow = async (refunds: number) =>
        /less than the leftovers/.test((await err(refund()))?.message ?? "") &&
        (await db.select().from(s.x402Refunds)).length === refunds;
    ok(
        await refusedNow(1),
        "refund: a leftover of another account missing from the wallet refuses it",
    );
    await db.insert(s.x402Auths).values({
        paymentId: theirs.id,
        nonce: toHex(crypto.getRandomValues(new Uint8Array(32))),
        validBefore: (await chainTime()) + 100_000n,
        status: "open",
    });
    ok(
        await refusedNow(1),
        "refund: an amount another account's open authorization can take, missing: refused",
    );
    await send(usdc, usdcAbi, "mint", [hot, 500n]);
    const both = await refund();
    const again = both.find((x) => x.account === accRow.address)!;
    const other = both.find((x) => x.account === acc2.address)!;
    ok(
        again.amount === PRICE + 12n && again.kept === PRICE + 3n,
        "refund: finished items not yet closed don't block it; the open authorization's amount is kept",
    );
    ok(
        other.amount === 0n && other.kept === 500n && !other.refundId,
        "refund: only the account's own leftovers are refunded; the other account's 500 stays",
    );
    // The refund just signed is not sent yet: its amount is not free for the next one.
    const [extra] = await db
        .insert(s.paymentRequests)
        .values(row(accRow.id, "extra", "1"))
        .returning();
    ok(
        await refusedNow(2),
        "refund: a signed refund not sent yet still counts",
    );
    await pub.waitForTransactionReceipt({
        hash: await asHot.writeContract({
            address: usdc,
            abi: erc20Abi,
            functionName: "transfer",
            args: [owner.address, 500n],
        }),
    });
    await db.delete(s.x402Auths).where(eq(s.x402Auths.paymentId, theirs.id));
    for (const { id } of [theirs, extra])
        await db.delete(s.paymentRequests).where(eq(s.paymentRequests.id, id));
    await db.delete(s.accounts).where(eq(s.accounts.id, acc2.id));
    resume();
    await until(async () => (await bal(hot)) === PRICE + 3n);
    await test.increaseTime({ seconds: 70 });
    ok(
        (await until(
            async () => (await authOf(r40.payment!.id)).status === "settled",
        )) &&
            (await bal(hot)) === PRICE + 3n &&
            (await reconcile()).length === 0,
        "refund: sent; what an open authorization can take stays; reconcile clean",
    );
    // Drift in the hot wallet is reported.
    await send(usdc, usdcAbi, "mint", [hot, 1n]);
    await until(async () => (await reconcile()).length > 0, 10_000);
    const drift3 = await reconcile();
    ok(
        drift3.some((x) => x.address === hot && x.diff === 1n),
        "reconcile: USDC sent to the hot wallet outside the ledger is drift",
    );

    // A plain request_payment to the hot wallet is refused: it is topped up only by pay_http.
    await rejects(
        intakePayment(
            db,
            {
                agentId: agent.id,
                accountId: accRow.id,
                idempotencyKey: "plain-hot",
                token: U,
                recipient: hot,
                amount: 1n,
                purpose: "x",
            },
            await chainTime(),
        ),
        "a plain payment to the hot wallet is refused",
        "bad_request",
    );

    // Window rollover (D5 update): a top-up queued at 23:59:58 and sent after midnight is paid in the new window,
    // its old reservation freed, once.
    const reservedIn = async (w: bigint) =>
        BigInt(
            (
                await db
                    .select()
                    .from(s.reservations)
                    .where(
                        and(
                            eq(s.reservations.accountId, accRow.id),
                            eq(s.reservations.token, U),
                            eq(s.reservations.windowIndex, w),
                        ),
                    )
            )[0]?.reserved ?? 0,
        );
    // Own settler: the reorg test above reverted a settle of hd(7), and its nonce manager is ahead of the chain.
    const roll = await start("honest", { price: PRICE + 20n, settler: 9 });
    await pause();
    const day = (await chainTime()) / 86_400n;
    const midnight = (day + 1n) * 86_400n;
    await test.setNextBlockTimestamp({ timestamp: midnight - 2n });
    await test.mine({ blocks: 1 });
    const old = await reservedIn(day);
    const roll1 = await payHttp(
        db,
        { ...d(), waitMs: 0 },
        agent.id,
        accRow.id,
        {
            url: roll.origin + "/roll",
            maxPrice: 100_000n,
            idempotencyKey: "roll",
            purpose: "weather data for the report",
        },
        chainTime,
    );
    ok(
        !roll1.paid &&
            roll1.payment?.state === "queued" &&
            roll1.payment.windowIndex === day &&
            (await reservedIn(day)) === old + PRICE + 20n,
        "rollover: top-up queued and reserved at 23:59:58",
    );
    await test.setNextBlockTimestamp({ timestamp: midnight + 1n });
    await test.mine({ blocks: 1 });
    resume();
    const roll2 = await pay(roll.origin + "/roll", { key: "roll" });
    const rollRow = (
        await db
            .select()
            .from(s.paymentRequests)
            .where(eq(s.paymentRequests.id, roll1.payment!.id))
    )[0];
    ok(
        roll2.paid &&
            roll.settled.length === 1 &&
            rollRow.windowIndex === day + 1n &&
            (await topUps(rollRow.id)) === 1 &&
            (await reservedIn(day)) === old &&
            (await reservedIn(day + 1n)) === PRICE + 20n,
        "rollover: top-up paid in the new window, old reservation freed, paid once",
    );
} finally {
    pumping = false;
    await pump.catch(() => {});
    for (const x of servers) await x.close();
    await drop();
    anvil.kill();
}
