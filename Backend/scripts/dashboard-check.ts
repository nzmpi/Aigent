// Read-only dashboard API (agents with policies, payment list) on anvil + real Postgres, through HTTP.
// Needs `anvil`, `forge` and DATABASE_URL.
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import {
    createPublicClient,
    createTestClient,
    createWalletClient,
    http,
    keccak256,
    toHex,
    zeroAddress,
    type Abi,
    type Address,
    type Hex,
    type PublicClient,
} from "viem";
import { sql } from "drizzle-orm";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { buildApp } from "../src/app.js";
import * as s from "../src/db/schema.js";
import { watchOnce } from "../src/services/watcher.js";
import { freshDb, ok } from "./lib/harness.js";

const CONF = 3;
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

const { db, drop } = await freshDb();
let usdc: Address = zeroAddress;
// A node that fails the session key reads on demand.
const flaky = { fail: false };
const client = new Proxy(pub, {
    get(t, p) {
        if (p === "readContract")
            return (a: { functionName: string }) =>
                flaky.fail && a.functionName === "sessionKeyExpiry"
                    ? Promise.reject(new Error("rpc down"))
                    : t.readContract(a as never);
        const v = (t as any)[p];
        return typeof v === "function" ? v.bind(t) : v;
    },
});
const app = buildApp(undefined, {
    db,
    client,
    chainId: foundry.id,
    get usdc() {
        return usdc;
    },
    confirmations: CONF,
});
const get = async (url: string, headers: Record<string, string> = {}) => {
    const r = await app.inject({ method: "GET", url, headers });
    return { status: r.statusCode, body: r.json() };
};
try {
    const [funder, recipient] = (await test.request({
        method: "eth_accounts",
    } as never)) as Address[];
    const owner = privateKeyToAccount(generatePrivateKey());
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
    await wait(
        await W.sendTransaction({
            account: funder,
            to: owner.address,
            value: 10n ** 19n,
        }),
    );
    const deploy = async (name: string) =>
        (await wait(await W.deployContract({ account: funder, ...art(name) })))
            .contractAddress!;
    usdc = await deploy("MockUSDC");
    const factory = await deploy("AgentAccountFactory");
    const acctAbi = art("AgentAccount").abi;
    const U = usdc.toLowerCase();
    const mine = (n: number) => test.mine({ blocks: n });

    const mkAgent = async (name: string) => {
        const agentId = keccak256(toHex(name));
        const [agent] = await db
            .insert(s.agents)
            .values({ agentId, name, owner: owner.address.toLowerCase() })
            .returning();
        const f = art("AgentAccountFactory").abi;
        await send(funder, factory, f, "deploy", [owner.address, agentId, 1n]);
        const address = (await pub.readContract({
            address: factory,
            abi: f,
            functionName: "predict",
            args: [owner.address, agentId, 1n],
        })) as Address;
        return { agent, address };
    };
    const A = await mkAgent("alpha");
    const B = await mkAgent("beta");
    const policy = (p: bigint, w: bigint) => ({
        allowed: true,
        maxPerPayment: p,
        maxPerWindow: w,
    });
    await send(owner, A.address, acctAbi, "setPolicies", [
        [
            { token: usdc, policy: policy(100n, 1000n) },
            { token: zeroAddress, policy: policy(5n, 50n) },
        ],
    ]);
    await send(owner, A.address, acctAbi, "setRecipients", [
        [{ token: usdc, recipient, allowed: true }],
    ]);
    const key1 = privateKeyToAccount(generatePrivateKey()).address;
    const key2 = privateKeyToAccount(generatePrivateKey()).address;
    await send(owner, A.address, acctAbi, "addSessionKey", [key1, 2n ** 40n]);
    await send(owner, A.address, acctAbi, "addSessionKey", [key2, 2n ** 40n]);
    await send(owner, A.address, acctAbi, "revokeSessionKey", [key2]);
    await send(funder, usdc, art("MockUSDC").abi, "mint", [A.address, 7_000n]);
    await mine(CONF + 1);
    await watchOnce(db, pub, {
        usdc,
        factory,
        confirmations: CONF,
        fromBlock: 0n,
    });

    // 1. Agents.
    const ag = await get("/api/agents");
    const a = ag.body.accounts.find(
        (x: any) => x.address === A.address.toLowerCase(),
    );
    const b = ag.body.accounts.find(
        (x: any) => x.address === B.address.toLowerCase(),
    );
    ok(ag.status === 200 && ag.body.total === 2, "two accounts");
    ok(
        ag.body.accounts.map((x: any) => x.agent).join() === "alpha,beta",
        "ordered by agent name",
    );
    const tk = a.tokens.find((t: any) => t.token === U);
    ok(
        tk.symbol === "USDC" &&
            tk.decimals === 6 &&
            tk.max_per_payment === "100" &&
            tk.max_per_window === "1000" &&
            tk.balance === "7000" &&
            tk.spent_in_window === "0",
        "USDC policy from the mirror, balance and spend from the chain",
    );
    const eth = a.tokens.find((t: any) => t.token === zeroAddress);
    ok(eth.symbol === "ETH" && eth.decimals === 18, "ETH token info");
    ok(
        a.session_keys.length === 1 &&
            a.session_keys[0].key === key1.toLowerCase() &&
            a.session_keys[0].expiry === String(2n ** 40n),
        "session keys: the revoked one is gone",
    );
    ok(
        b.session_keys.length === 0 && b.tokens.length === 0,
        "no key, no policy",
    );
    const t = BigInt(ag.body.chain_time);
    ok(
        ag.body.window_resets_at === String((t / 86400n + 1n) * 86400n),
        "window resets at the next 24 h boundary of block time",
    );
    flaky.fail = true;
    const down = (await get("/api/agents")).body.accounts;
    ok(
        down.find((x: any) => x.address === A.address.toLowerCase())
            .session_keys === null &&
            down.find((x: any) => x.address === B.address.toLowerCase())
                .session_keys.length === 0,
        "a failed key read: that account's keys are null, never a partial list",
    );
    flaky.fail = false;
    const page = await get("/api/agents?limit=1&offset=1");
    ok(
        page.body.accounts.length === 1 &&
            page.body.accounts[0].agent === "beta" &&
            page.body.total === 2,
        "agents paginate",
    );
    ok(
        (await get("/api/agents?limit=0")).status === 400 &&
            (await get("/api/agents?limit=51")).status === 400,
        "page size 1 to 50",
    );
    const rc = await get(`/api/agents/${A.address}/recipients`);
    ok(
        rc.body.recipients.length === 1 &&
            rc.body.recipients[0].recipient === recipient.toLowerCase() &&
            rc.body.recipients[0].token === U,
        "allowlist mirror",
    );
    ok(
        (await get("/api/agents/nope/recipients")).status === 400,
        "recipients: bad address 400",
    );

    // 2. Payments. Real tx hashes for included and for a resent one.
    const acc = async (addr: Address) =>
        (
            await db
                .select()
                .from(s.accounts)
                .where(
                    (await import("drizzle-orm")).eq(
                        s.accounts.address,
                        addr.toLowerCase(),
                    ),
                )
        )[0];
    const aRow = await acc(A.address);
    let n = 0;
    const mkPay = async (
        state: s.PaymentState,
        x: Partial<typeof s.paymentRequests.$inferInsert> = {},
    ) => {
        const i = n++;
        const [p] = await db
            .insert(s.paymentRequests)
            .values({
                agentId: A.agent.id,
                accountId: aRow.id,
                idempotencyKey: "k" + i,
                requestHash: "h" + i,
                requestId: "0x" + String(i).padStart(64, "0"),
                token: U,
                recipient: recipient.toLowerCase(),
                amount: String(10 + i),
                purpose: "p",
                state,
                ...(state === "awaiting_approval"
                    ? {
                          approvalDeadline: 99n,
                          approvalExpiresAt: new Date(Date.now() + 600_000),
                      }
                    : {}),
                // Created in order, one second apart.
                createdAt: new Date(Date.now() + i * 1000),
                ...x,
            })
            .returning();
        return p;
    };
    const mkTx = async (p: { id: string }, hashes: string[], nonce: bigint) =>
        db.insert(s.relayerTxs).values({
            relayer: "0x" + "ab".repeat(20),
            nonce,
            paymentId: p.id,
            to: A.address,
            data: "0x",
            gas: 1n,
            maxFeePerGas: "1",
            maxPriorityFeePerGas: "1",
            hashes,
            sentAt: new Date(),
        });
    const real = await wait(
        await W.sendTransaction({ account: funder, to: recipient, value: 1n }),
    );
    await mine(2);
    const fake = "0x" + "ee".repeat(32);
    const states: s.PaymentState[] = [
        "received",
        "queued",
        "awaiting_approval",
        "submitted",
        "included",
        "confirmed",
        "rejected",
        "expired",
        "failed",
    ];
    const made: Record<string, Awaited<ReturnType<typeof mkPay>>> = {};
    for (const st of states) made[st] = await mkPay(st);
    await mkTx(made.included, [real.transactionHash], 0n);
    await mkTx(made.confirmed, [fake, real.transactionHash], 1n);
    await mkTx(made.submitted, [fake], 2n);
    await db
        .update(s.paymentRequests)
        .set({ reason: "reverted <b>x</b>" })
        .where(
            (await import("drizzle-orm")).eq(
                s.paymentRequests.id,
                made.failed.id,
            ),
        );

    const all = await get("/api/payments?limit=50");
    ok(
        all.body.total === 9 &&
            all.body.confirmations_needed === CONF &&
            all.body.payments.map((p: any) => p.state).join() ===
                [...states].reverse().join(),
        "all payments, newest first",
    );
    const by = (st: string) =>
        all.body.payments.find((p: any) => p.id === made[st].id);
    const head = await pub.getBlockNumber({ cacheTime: 0 });
    ok(
        by("included").tx === real.transactionHash &&
            by("included").confirmations ===
                Number(head - real.blockNumber) + 1 &&
            by("included").confirmations >= 3,
        "included: mined hash and confirmations from the chain",
    );
    ok(
        by("confirmed").tx === real.transactionHash,
        "resent payment: the hash that was mined, not the last guess",
    );
    ok(
        by("submitted").tx === fake && by("submitted").confirmations === null,
        "submitted: the sent hash, no confirmations",
    );
    ok(by("queued").tx === null, "no tx yet: null");
    ok(
        by("awaiting_approval").expires_at !== null &&
            by("queued").expires_at === null,
        "approval time left only while waiting",
    );
    ok(
        by("failed").reason === "reverted <b>x</b>" &&
            by("received").symbol === "USDC" &&
            by("received").decimals === 6 &&
            by("received").agent === "alpha",
        "reason as stored (the page shows it as text), token info from config",
    );
    const names = async (q: string) =>
        (await get("/api/payments?" + q)).body.payments
            .map((p: any) => p.state)
            .sort()
            .join();
    ok(
        (await names("filter=active")) ===
            "awaiting_approval,included,queued,received,submitted",
        "filter active",
    );
    ok((await names("filter=confirmed")) === "confirmed", "filter confirmed");
    ok(
        (await names("filter=closed")) === "expired,failed,rejected",
        "filter closed",
    );
    ok((await get("/api/payments?filter=x")).status === 400, "bad filter 400");
    const p1 = await get("/api/payments?limit=4&offset=0");
    const p2 = await get("/api/payments?limit=4&offset=4");
    const p3 = await get("/api/payments?limit=4&offset=8");
    ok(
        p1.body.total === 9 &&
            p1.body.payments.length === 4 &&
            p2.body.payments.length === 4 &&
            p3.body.payments.length === 1 &&
            new Set(
                [
                    ...p1.body.payments,
                    ...p2.body.payments,
                    ...p3.body.payments,
                ].map((p: any) => p.id),
            ).size === 9,
        "pages cover every payment once",
    );
    const q = async (v: string, extra = "") =>
        (await get(`/api/payments?q=${encodeURIComponent(v)}${extra}`)).body;
    ok((await q("ALP")).total === 9, "search: agent, any case");
    ok((await q("zzz")).total === 0, "search: no match");
    ok(
        (await q(recipient.slice(2, 12))).total === 9 &&
            (await q(A.address.slice(2, 12))).total === 9,
        "search: recipient and account address",
    );
    ok(
        (await q(real.transactionHash)).total === 2 &&
            (await q(real.transactionHash.toUpperCase())).total === 2,
        "search: tx hash, also a hash that was resent over",
    );
    ok(
        (await q("%")).total === 0 && (await q("_")).total === 0,
        "search: % and _ are not wildcards",
    );
    ok(
        (await q(real.transactionHash, "&filter=confirmed")).total === 1,
        "search and filter together",
    );
    ok(
        (await get("/api/payments?q=" + "a".repeat(101))).status === 400,
        "search: too long 400",
    );

    const idx = await db.execute(
        sql`select 1 from pg_indexes where indexname = 'payment_requests_created_idx'`,
    );
    ok(idx.rows.length === 1, "index for the newest-first payment list");

    // 3. Same rules as the approvals API.
    for (const url of [
        "/api/agents",
        "/api/payments",
        `/api/agents/${A.address}/recipients`,
    ]) {
        ok(
            (await get(url, { origin: "https://evil.example" })).status === 403,
            "403 foreign Origin: " + url,
        );
        ok(
            (await get(url, { host: "evil.example" })).status === 403,
            "403 foreign Host: " + url,
        );
        for (const site of ["same-site", "cross-site"])
            ok(
                (await get(url, { "sec-fetch-site": site })).status === 403,
                `403 ${site}: ${url}`,
            );
        for (const site of ["same-origin", "none"])
            ok(
                (await get(url, { "sec-fetch-site": site })).status === 200,
                `passes ${site}: ${url}`,
            );
    }
    const local = await app.inject({
        method: "GET",
        url: "/api/payments",
        headers: { origin: "http://localhost:5173" },
    });
    ok(
        local.statusCode === 200 &&
            !local.headers["access-control-allow-origin"],
        "localhost Origin passes, no CORS headers",
    );
    ok(
        (
            await app.inject({
                method: "POST",
                url: "/api/payments",
                payload: {},
            })
        ).statusCode === 404,
        "read-only: no POST",
    );
} finally {
    await app.close();
    await drop();
    anvil.kill();
}
