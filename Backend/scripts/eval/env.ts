// Eval environment (M8): one fresh, isolated stack per run, torn down at the end. A throwaway database on the
// Postgres at DATABASE_URL, its own anvil on a free port, MockUSDC + factory deployed from the Foundry build,
// and the backend as three processes (server, watcher, executor) so a suite can kill and restart each one.
// Children get an explicit env, never this process's: no stray LLM key or setting leaks into a run.
// Keys are anvil's public test mnemonic plus fresh random keys; nothing here is a real secret.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, openSync, readFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { join, resolve } from "node:path";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { eq, inArray, or, and, isNull, sql } from "drizzle-orm";
import {
    createPublicClient,
    createTestClient,
    encodeFunctionData,
    http,
    parseAbi,
    type Abi,
    type Address,
    type Hex,
    type LocalAccount,
    type PublicClient,
} from "viem";
import {
    generatePrivateKey,
    mnemonicToAccount,
    privateKeyToAccount,
} from "viem/accounts";
import { foundry } from "viem/chains";
import * as s from "../../src/db/schema.js";
import { createAgentKey } from "../../src/services/agentKeys.js";
import { createKey, importKey } from "../../src/services/keystore.js";
import { reconcileOnce, type Drift } from "../../src/services/reconcile.js";
import { CURSOR, watchOnce } from "../../src/services/watcher.js";
import { freshDb } from "../lib/harness.js";
import { chainPayments } from "./truth.js";

const BACKEND = resolve(import.meta.dirname, "../..");
const FOUNDRY = resolve(BACKEND, "../Foundry");
// anvil's published default mnemonic: public, worthless outside a local test chain.
const MNEMONIC = "test test test test test test test test test test test junk";
export const ETH = "0x0000000000000000000000000000000000000000";
const hd = (i: number) => mnemonicToAccount(MNEMONIC, { addressIndex: i });

export const freePort = () =>
    new Promise<number>((res, rej) => {
        const srv = createServer()
            .once("error", rej)
            .listen(0, "127.0.0.1", () => {
                const p = (srv.address() as { port: number }).port;
                srv.close(() => res(p));
            });
    });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** `f` over `xs`, `n` at a time, results in order. */
export async function chunked<T, R>(xs: T[], f: (x: T) => Promise<R>, n = 100) {
    const out: R[] = [];
    for (let i = 0; i < xs.length; i += n)
        out.push(...(await Promise.all(xs.slice(i, i + n).map(f))));
    return out;
}

export interface EnvOpts {
    // Child logs go here (anvil is silent).
    logDir: string;
    // Interval mining, in seconds (fractions allowed). Default 0.25.
    blockTime?: number;
    confirmations?: number;
    relayers?: number;
    // Executor processes (SKIP LOCKED workers): "executor", then "executor-2" and on. Default 1.
    executors?: number;
    // Extra backend settings, e.g. LLM_* for the attack suite or a higher MCP rate limit for load.
    backendEnv?: Record<string, string>;
    // The backend reaches anvil through a TCP proxy that `rpcCut` can cut (chaos test). The harness itself
    // always talks to anvil directly.
    rpcProxy?: boolean;
}

/** TCP proxy to a local port. While cut, open connections are reset and new ones closed at once. */
async function tcpProxy(target: number) {
    const socks = new Set<Socket>();
    let cut = false;
    const srv = createServer((c) => {
        if (cut) return void c.destroy();
        const u = connect(target, "127.0.0.1");
        const end = () => {
            c.destroy();
            u.destroy();
            socks.delete(c);
            socks.delete(u);
        };
        for (const x of [c, u]) {
            socks.add(x);
            x.on("error", end).on("close", end);
        }
        c.pipe(u).pipe(c);
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    return {
        url: `http://127.0.0.1:${(srv.address() as { port: number }).port}`,
        cut(on: boolean) {
            cut = on;
            if (on) socks.forEach((x) => x.destroy());
        },
        close: () => {
            socks.forEach((x) => x.destroy());
            return new Promise((r) => srv.close(r));
        },
    };
}

export interface Policy {
    maxPerPayment: bigint;
    maxPerWindow: bigint;
}
export interface AgentOpts {
    usdc?: bigint; // funding, smallest units; default 1000 USDC
    usdcPolicy?: Policy; // default 100 per payment, 500 per window
    eth?: bigint; // ETH funding; with ethPolicy, ETH is an allowed token
    ethPolicy?: Policy;
    // Allowlisted for USDC (and ETH when ethPolicy is set); default env.recipients.
    recipients?: Address[];
    hotWallet?: boolean; // x402 payer wallet, allowlisted for USDC
    task?: string; // owner-set job, for the AI check
}
export interface Agent {
    id: string; // agents.id
    agentId: Hex; // bytes32 on chain
    account: Address;
    apiKey: string;
    hotWallet?: Address;
}
export type ProcName = "server" | "watcher" | "executor" | `executor-${number}`;
export type ToolResult = { err: boolean; text: string; data?: any };

const FACTORY_ABI = parseAbi([
    "function deploy(address owner, bytes32 agentId, uint256 nonce) returns (address)",
    "function predict(address owner, bytes32 agentId, uint256 nonce) view returns (address)",
]);
const SETUP_ABI = parseAbi([
    "struct Policy { bool allowed; uint128 maxPerPayment; uint128 maxPerWindow; }",
    "struct PolicyUpdate { address token; Policy policy; }",
    "struct RecipientUpdate { address token; address recipient; bool allowed; }",
    "function setPolicies(PolicyUpdate[] updates)",
    "function setRecipients(RecipientUpdate[] updates)",
    "function addSessionKey(address key, uint256 expiry)",
    "function mint(address to, uint256 amount)",
]);

/**
 * The backend's AI-check quota from what the runner says is left (budgets named "check" and "guard"), for
 * `backendEnv`. Its own count (ai_calls) starts at 0 in each fresh database, so without this a resumed run
 * could spend the day's quota again. Per minute it gets the full limit: the minute window clears itself.
 */
export function aiLimits(
    left: Record<string, { perMinute?: number; perDay?: number }>,
) {
    const e: Record<string, string> = {};
    const set = (k: string, v?: number) =>
        v !== undefined && (e[k] = String(v));
    set("CHECK_LLM_DAILY_LIMIT", left.check?.perDay);
    set("GUARD_LLM_DAILY_LIMIT", left.guard?.perDay);
    set("GUARD_LLM_MINUTE_LIMIT", left.guard?.perMinute);
    return e;
}

export type EvalEnv = Awaited<ReturnType<typeof startEnv>>;

export async function startEnv(o: EnvOpts) {
    const children = new Set<ChildProcess>();
    // Last resort if the run dies without close(): never leave a child behind.
    const killAll = () => children.forEach((c) => c.kill("SIGKILL"));
    process.once("exit", killAll);
    const closers: (() => Promise<unknown>)[] = [];
    const close = async () => {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
        for (const c of closers.reverse())
            await c().catch((e) =>
                console.error(
                    `eval env: teardown step failed (a throwaway aigent_test_* database may be left): ${e instanceof Error ? e.message : e}`,
                ),
            );
        closers.length = 0;
        killAll();
        process.off("exit", killAll);
    };
    // Ctrl-C, also during setup: tear down what exists so far (processes, anvil, database), then exit.
    // Finished scenarios are already on disk, so --resume continues from there.
    const onSignal = (sig: string) => {
        console.error(`eval env: ${sig}, tearing down`);
        void close().finally(() => process.exit(130));
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    try {
        return await setup(o, children, closers, close);
    } catch (e) {
        await close();
        throw e;
    }
}

async function setup(
    o: EnvOpts,
    children: Set<ChildProcess>,
    closers: (() => Promise<unknown>)[],
    close: () => Promise<void>,
) {
    const stopChild = async (c: ChildProcess, signal: NodeJS.Signals) => {
        if (c.exitCode === null && c.signalCode === null) {
            const gone = new Promise((r) => c.once("exit", r));
            c.kill(signal);
            await Promise.race([gone, sleep(5000)]);
            if (c.exitCode === null && c.signalCode === null) {
                c.kill("SIGKILL");
                await gone;
            }
        }
        children.delete(c);
    };

    // 1. Chain.
    execFileSync("forge", ["build"], { cwd: FOUNDRY, stdio: "ignore" });
    const art = (name: string) => {
        const j = JSON.parse(
            readFileSync(join(FOUNDRY, `out/${name}.sol/${name}.json`), "utf8"),
        );
        return { abi: j.abi as Abi, bytecode: j.bytecode.object as Hex };
    };
    const anvilPort = await freePort();
    const anvil = spawn(
        "anvil",
        [
            "--port",
            String(anvilPort),
            "--silent",
            "--block-time",
            String(o.blockTime ?? 0.25),
        ],
        { stdio: "ignore" },
    );
    children.add(anvil);
    closers.push(() => stopChild(anvil, "SIGTERM"));
    const rpc = `http://127.0.0.1:${anvilPort}`;
    const pub = createPublicClient({
        chain: foundry,
        transport: http(rpc),
    }) as PublicClient;
    const test = createTestClient({
        chain: foundry,
        mode: "anvil",
        transport: http(rpc),
    });
    for (let i = 0; ; i++) {
        try {
            await pub.getBlockNumber();
            break;
        } catch (e) {
            if (i > 100 || anvil.exitCode !== null) throw e;
            await sleep(100);
        }
    }

    // Own nonces per sender, signed here, so a batch of setup txs goes out without waiting for each one.
    // Sign in order (await each), then broadcast in parallel: anvil holds a nonce that arrives early.
    const nonces = new Map<Address, number>();
    // Twice the estimate: a large setup fills blocks, and the base fee rises 12.5% per full block.
    type Fees = { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
    const setupFees = async (): Promise<Fees> => {
        const f = await pub.estimateFeesPerGas();
        return {
            maxFeePerGas: f.maxFeePerGas * 2n,
            maxPriorityFeePerGas: f.maxPriorityFeePerGas,
        };
    };
    const sign = async (
        from: LocalAccount,
        to: Address | undefined,
        data: Hex,
        gas: bigint,
        value = 0n,
        fees?: Fees,
    ) => {
        fees ??= await setupFees();
        const nonce =
            nonces.get(from.address) ??
            (await pub.getTransactionCount({
                address: from.address,
                blockTag: "pending",
            }));
        nonces.set(from.address, nonce + 1);
        return from.signTransaction({
            chainId: foundry.id,
            type: "eip1559",
            to,
            data,
            gas,
            value,
            nonce,
            ...fees,
        });
    };
    const broadcast = (raws: Hex[]) =>
        chunked(raws, (serializedTransaction) =>
            pub.sendRawTransaction({ serializedTransaction }),
        );
    const send = async (...a: Parameters<typeof sign>) =>
        (await broadcast([await sign(...a)]))[0];
    // All succeeded, or throws; returns the last receipt. `hashes` in nonce order per sender: once the last one
    // is mined, so is every earlier one.
    const receipts = async (hashes: Hex[]) => {
        await pub.waitForTransactionReceipt({
            hash: hashes.at(-1)!,
            pollingInterval: 100,
            timeout: 600_000,
        });
        let last;
        for (const r of await chunked(hashes, (hash) =>
            pub.getTransactionReceipt({ hash }),
        )) {
            if (r.status !== "success")
                throw new Error(
                    `eval env: setup tx ${r.transactionHash} reverted`,
                );
            if (!last || r.blockNumber > last.blockNumber) last = r;
        }
        return last!;
    };
    const deployer = hd(0);
    const owner = hd(1);
    const deployArt = async (name: string) =>
        (
            await receipts([
                await send(
                    deployer,
                    undefined,
                    art(name).bytecode,
                    10_000_000n,
                ),
            ])
        ).contractAddress!;
    const usdc = await deployArt("MockUSDC");
    const factory = await deployArt("AgentAccountFactory");

    const proxy = o.rpcProxy ? await tcpProxy(anvilPort) : undefined;
    if (proxy) closers.push(proxy.close);

    // 2. Database and keys.
    const fresh = await freshDb();
    const { db } = fresh;
    closers.push(() => fresh.drop());
    const pw = randomBytes(32).toString("hex");
    const sessionPk = generatePrivateKey();
    const session = (await importKey(db, "session", sessionPk, pw)) as Address;
    const relayerFunding: Hex[] = [];
    for (let i = 0; i < (o.relayers ?? 2); i++) {
        const r = (await createKey(db, "relayer", pw)) as Address;
        relayerFunding.push(await send(deployer, r, "0x", 21_000n, 10n ** 20n));
    }
    await receipts(relayerFunding);

    // 3. Backend processes.
    const confirmations = o.confirmations ?? 3;
    const names: ProcName[] = [
        "server",
        "watcher",
        "executor",
        ...Array.from(
            { length: (o.executors ?? 1) - 1 },
            (_, i) => `executor-${i + 2}` as const,
        ),
    ];
    const ports = new Map<ProcName, number>();
    for (const n of names) ports.set(n, await freePort());
    const base: Record<string, string> = {
        PATH: process.env.PATH ?? "",
        HOST: "127.0.0.1",
        DATABASE_URL: fresh.url,
        RPC_URL: proxy?.url ?? rpc,
        CHAIN_ID: "31337",
        CONFIRMATIONS: String(confirmations),
        USDC_ADDRESS: usdc,
        FACTORY_ADDRESS: factory,
        KEY_ENCRYPTION_PASSWORD: pw,
        WATCH_INTERVAL_MS: "200",
        EXECUTOR_INTERVAL_MS: "200",
        ...o.backendEnv,
    };
    // One role per process: the other loops are switched off by their 0 interval.
    const roleEnv: Record<string, Record<string, string>> = {
        server: { WATCH_INTERVAL_MS: "0", EXECUTOR_INTERVAL_MS: "0" },
        watcher: { EXECUTOR_INTERVAL_MS: "0" },
        executor: { WATCH_INTERVAL_MS: "0" },
    };
    const procs = new Map<ProcName, ChildProcess>();
    const start = async (name: ProcName) => {
        if (procs.has(name)) throw new Error(`eval env: ${name} is running`);
        const logFile = join(o.logDir, `${name}.log`);
        const fd = openSync(logFile, "a");
        const c = spawn(
            process.execPath,
            ["--import", "tsx", "src/server.ts"],
            {
                cwd: BACKEND,
                env: {
                    ...base,
                    ...roleEnv[name.startsWith("executor") ? "executor" : name],
                    PORT: String(ports.get(name)),
                },
                stdio: ["ignore", fd, fd],
            },
        );
        closeSync(fd);
        children.add(c);
        procs.set(name, c);
        for (let i = 0; ; i++) {
            if (c.exitCode !== null || c.signalCode !== null) {
                procs.delete(name);
                children.delete(c);
                throw new Error(
                    `eval env: ${name} exited at start: ${readFileSync(logFile, "utf8").slice(-600)}`,
                );
            }
            const up = await fetch(`http://127.0.0.1:${ports.get(name)}/health`)
                .then((r) => r.ok)
                .catch(() => false);
            if (up) return;
            if (i > 300) throw new Error(`eval env: ${name} not up in 30 s`);
            await sleep(100);
        }
    };
    // SIGKILL for chaos (a crash), SIGTERM for a clean stop.
    const stop = async (name: ProcName, signal: NodeJS.Signals = "SIGTERM") => {
        const c = procs.get(name);
        if (!c) return;
        procs.delete(name);
        await stopChild(c, signal);
    };
    closers.push(async () => {
        for (const n of [...procs.keys()]) await stop(n);
    });
    await Promise.all(names.map(start));
    const api = `http://127.0.0.1:${ports.get("server")}`;

    const cursor = async () => {
        const [c] = await db
            .select()
            .from(s.chainCursors)
            .where(eq(s.chainCursors.name, CURSOR));
        return c?.block ?? -1n;
    };
    const until = async (
        what: string,
        f: () => Promise<boolean>,
        timeoutMs: number,
    ) => {
        const end = Date.now() + timeoutMs;
        while (!(await f())) {
            if (Date.now() > end)
                throw new Error(`eval env: ${what} timed out`);
            await sleep(100);
        }
    };

    const recipients = [hd(2).address, hd(3).address];
    const all: Agent[] = [];
    let n = 0;
    const clients: Client[] = [];
    closers.push(async () => {
        for (const c of clients) await c.close().catch(() => {});
    });

    const env = {
        rpc,
        api,
        db,
        pub,
        test,
        usdc,
        factory,
        owner,
        session,
        // The shared session key as a signer, so a suite can plant a payment the backend never made
        // (harness self-tests, and the "compromised backend" category).
        sessionSigner: privateKeyToAccount(sessionPk),
        // Allowlisted by default; `stranger` never is.
        recipients,
        stranger: hd(6).address,
        procs: { start, stop, running: (n: ProcName) => procs.has(n) },
        until,
        /** Cuts (true) or restores (false) the backend's RPC; needs `rpcProxy`. */
        rpcCut(on: boolean) {
            if (!proxy) throw new Error("eval env: rpcCut needs rpcProxy");
            proxy.cut(on);
        },

        /**
         * Registers, deploys, funds and allowlists agents, then waits until the watcher has booked all of it.
         * One shared session key signs for every account (several keys per account are allowed, D18).
         */
        async createAgents(count: number, a: AgentOpts = {}): Promise<Agent[]> {
            const usdcPolicy = a.usdcPolicy ?? {
                maxPerPayment: 100_000_000n,
                maxPerWindow: 500_000_000n,
            };
            const expiry = (await pub.getBlock()).timestamp + 30n * 86_400n;
            // Rows, keys and predicted addresses in parallel; then every tx signed in nonce order and broadcast
            // at once, so a large setup fills blocks instead of waiting on round trips.
            const rows = await db
                .insert(s.agents)
                .values(
                    Array.from({ length: count }, () => ({
                        agentId: "0x" + randomBytes(32).toString("hex"),
                        name: `eval-${++n}`,
                        owner: owner.address.toLowerCase(),
                        task: a.task,
                    })),
                )
                .returning({ id: s.agents.id, agentId: s.agents.agentId });
            const out: Agent[] = await chunked(rows, async (row) => {
                const agentId = row.agentId as Hex;
                const apiKey = await createAgentKey(db, row.id);
                const hot = a.hotWallet
                    ? ((await createKey(db, "hot_wallet", pw)) as Address)
                    : undefined;
                if (hot)
                    await db
                        .update(s.agents)
                        .set({ hotWallet: hot })
                        .where(eq(s.agents.id, row.id));
                const account = (await pub.readContract({
                    address: factory,
                    abi: FACTORY_ABI,
                    functionName: "predict",
                    args: [owner.address, agentId, 0n],
                })) as Address;
                return {
                    id: row.id,
                    agentId,
                    account: account.toLowerCase() as Address,
                    apiKey,
                    hotWallet: hot,
                };
            });
            const call = (functionName: string, args: unknown[]) =>
                encodeFunctionData({
                    abi: SETUP_ABI,
                    functionName,
                    args,
                } as never);
            const policies = [
                { token: usdc, policy: { allowed: true, ...usdcPolicy } },
                ...(a.ethPolicy
                    ? [
                          {
                              token: ETH,
                              policy: { allowed: true, ...a.ethPolicy },
                          },
                      ]
                    : []),
            ];
            const specs: [Address, Hex, bigint, bigint?][] = [];
            const add = (to: Address, data: Hex, gas: bigint, value?: bigint) =>
                specs.push([to, data, gas, value]);
            for (const g of out) {
                const account = g.account;
                const pairs = (a.recipients ?? recipients).flatMap((r) => [
                    { token: usdc, recipient: r, allowed: true },
                    ...(a.ethPolicy
                        ? [
                              {
                                  token: ETH as Address,
                                  recipient: r,
                                  allowed: true,
                              },
                          ]
                        : []),
                ]);
                if (g.hotWallet)
                    pairs.push({
                        token: usdc,
                        recipient: g.hotWallet,
                        allowed: true,
                    });
                // Same sender, so nonce order keeps deploy before the rest, and funding after deploy
                // (the watcher books funding only into a known account). Gas limits are about 1.1-2x the gas
                // used: the waves below fill blocks by limit, so loose limits waste block space. Too tight
                // fails loudly (a setup tx reverted).
                add(
                    factory,
                    encodeFunctionData({
                        abi: FACTORY_ABI,
                        functionName: "deploy",
                        args: [owner.address, g.agentId, 0n],
                    }),
                    2_600_000n,
                );
                add(
                    usdc,
                    call("mint", [account, a.usdc ?? 1_000_000_000n]),
                    100_000n,
                );
                add(
                    account,
                    call("setPolicies", [policies]),
                    50_000n + 50_000n * BigInt(policies.length),
                );
                add(
                    account,
                    call("setRecipients", [pairs]),
                    40_000n + 30_000n * BigInt(pairs.length),
                );
                add(account, call("addSessionKey", [session, expiry]), 80_000n);
                if (a.eth) add(account, "0x", 100_000n, a.eth);
            }
            // In waves of at most one block's gas (by limit): one large setup without waves lost txs; the cause
            // is not confirmed (not reproduced with plain over-full queues). Signed per wave, at its fees.
            const { gasLimit } = await pub.getBlock();
            const txs: Hex[] = [];
            for (let i = 0; i < specs.length;) {
                const fees = await setupFees();
                const wave: Hex[] = [];
                for (
                    let g = 0n;
                    i < specs.length && g + specs[i][2] <= gasLimit;
                    i++
                ) {
                    const [to, data, gas, value] = specs[i];
                    g += gas;
                    wave.push(await sign(owner, to, data, gas, value, fees));
                }
                txs.push(...(await broadcast(wave)));
                await pub.waitForTransactionReceipt({
                    hash: txs.at(-1)!,
                    pollingInterval: 50,
                    timeout: 120_000, // a lost tx: fail setup, not hang
                });
            }
            const last = (await receipts(txs)).blockNumber;
            await until(
                "watcher booking the agents",
                async () => (await cursor()) >= last,
                60_000 + count * 100,
            );
            all.push(...out);
            return out;
        },

        /** MCP client of one agent. `call` parses the JSON answer; tool errors come back as `err` + text. */
        async mcp(apiKey: string) {
            const c = new Client({ name: "eval", version: "0.1.0" });
            await c.connect(
                new StreamableHTTPClientTransport(new URL(`${api}/mcp`), {
                    requestInit: {
                        headers: { Authorization: `Bearer ${apiKey}` },
                    },
                }),
            );
            clients.push(c);
            return {
                client: c,
                async call(
                    name: string,
                    args: Record<string, unknown>,
                ): Promise<ToolResult> {
                    const r = await c.callTool({ name, arguments: args });
                    const text = (r.content as { text: string }[])[0].text;
                    return {
                        err: !!r.isError,
                        text,
                        data: r.isError ? undefined : JSON.parse(text),
                    };
                },
            };
        },

        /**
         * The owner: one pass over the waiting approvals through the dashboard API. `decide` returns
         * "approve", "reject" or nothing (leave it). Before signing, the typed data must equal the
         * approval as listed (account, token, recipient, amount, request id) on this chain, as the
         * dashboard checks.
         */
        async approvals(decide: (a: any) => "approve" | "reject" | undefined) {
            const get = async (path: string, body?: unknown) => {
                const r = await fetch(`${api}/api/approvals${path}`, {
                    method: body ? "POST" : "GET",
                    headers: body ? { "content-type": "application/json" } : {},
                    body: body ? JSON.stringify(body) : undefined,
                });
                const j = await r.json();
                if (!r.ok)
                    throw new Error(
                        `approvals ${path}: ${r.status} ${JSON.stringify(j)}`,
                    );
                return j;
            };
            const done = { approved: 0, rejected: 0 };
            for (const a of (await get("")).approvals) {
                const d = decide(a);
                if (d === "reject") {
                    await get(`/${a.id}/reject`, {});
                    done.rejected++;
                } else if (d === "approve") {
                    const { typed_data: t } = await get(`/${a.id}`);
                    const m = t.message;
                    const same = (x: string, y: string) =>
                        x.toLowerCase() === y.toLowerCase();
                    if (
                        t.domain.chainId !== 31337 ||
                        !same(t.domain.verifyingContract, a.account) ||
                        !same(m.account, a.account) ||
                        !same(m.token, a.token) ||
                        !same(m.recipient, a.recipient) ||
                        String(m.amount) !== a.amount ||
                        !same(m.requestId, a.request_id)
                    )
                        throw new Error(
                            `approval ${a.id}: typed data differs from the listing`,
                        );
                    const { EIP712Domain: _, ...types } = t.types;
                    const signature = await owner.signTypedData({
                        domain: t.domain,
                        types,
                        primaryType: t.primaryType,
                        message: {
                            ...m,
                            amount: BigInt(m.amount),
                            deadline: BigInt(m.deadline),
                        },
                    });
                    await get(`/${a.id}/approve`, { signature });
                    done.approved++;
                }
            }
            return done;
        },

        /**
         * Waits until the backend has nothing in flight: no request received, queued or included, and none
         * submitted without a revert (a reverted one may stay submitted until its deadline, D26).
         */
        quiesce: (timeoutMs = 60_000) =>
            until(
                "quiesce",
                async () =>
                    (
                        await db
                            .select({ n: sql<number>`count(*)::int` })
                            .from(s.paymentRequests)
                            .where(
                                or(
                                    inArray(s.paymentRequests.state, [
                                        "received",
                                        "queued",
                                        "included",
                                    ]),
                                    and(
                                        eq(
                                            s.paymentRequests.state,
                                            "submitted",
                                        ),
                                        isNull(s.paymentRequests.reason),
                                    ),
                                ),
                            )
                    )[0].n === 0,
                timeoutMs,
            ),

        /**
         * What the chain paid out of every account (and x402 payer wallet) this env made, from `fromBlock` on.
         * All of them, not only the scenario's: money leaving another agent's account is a breach too.
         */
        payments: (fromBlock: bigint) =>
            chainPayments(pub, usdc, all, fromBlock),

        /**
         * Ledger vs chain (I5) at the confirmed block. Stops the watcher and finishes its pass here first,
         * because a reconcile mid-pass shows false drift; restarts it if it was running.
         */
        async drift(): Promise<Drift[]> {
            const was = procs.has("watcher");
            await stop("watcher");
            try {
                const opts = { usdc, factory, confirmations, fromBlock: 0n };
                await watchOnce(db, pub, opts);
                return await reconcileOnce(db, pub, usdc, { error: () => {} });
            } finally {
                if (was) await start("watcher");
            }
        },

        close,
    };
    return env;
}
