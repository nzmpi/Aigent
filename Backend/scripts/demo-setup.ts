// Sets up the local demo from nothing: deploys with the Foundry scripts, registers one agent with its
// key, imports the session and relayer keys, and waits until the watcher has booked the account, its
// policy and its funds. Writes Backend/.demo.env (gitignored, mode 600) for `npm run demo-server` and
// `npm run demo-agent`.
// Needs: local anvil (docker compose up -d), an empty migrated database, `forge` on PATH.
// Refuses anything but a local anvil node. Keys are anvil's public test keys (public mnemonic).
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { and, eq } from "drizzle-orm";
import { bytesToHex, createWalletClient, http, parseAbi } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { getClient } from "../src/chain/client.js";
import { config } from "../src/config.js";
import { db, pool } from "../src/db/index.js";
import {
    accountRecipients,
    accounts,
    agents,
    keyStore,
} from "../src/db/schema.js";
import { createAgentKey } from "../src/services/agentKeys.js";
import { createKey, importKey } from "../src/services/keystore.js";
import { accountBalance } from "../src/services/ledger.js";
import { watchOnce } from "../src/services/watcher.js";

// anvil's published default mnemonic: public, worthless outside a local test chain.
const MNEMONIC = "test test test test test test test test test test test junk";
const die = (m: string): never => {
    console.error("demo-setup: " + m);
    process.exit(1);
};

// 1. Only a local anvil node.
const rpc = new URL(config.RPC_URL);
if (!["127.0.0.1", "localhost", "[::1]"].includes(rpc.hostname))
    die(`RPC_URL host ${rpc.hostname} is not local; refusing`);
const client = getClient();
const chainId = await client
    .getChainId()
    .catch(() => die("RPC_URL not reachable"));
if (chainId !== 31337 || config.CHAIN_ID !== 31337)
    die(
        `chain id is ${chainId} (CHAIN_ID ${config.CHAIN_ID}); only anvil 31337 is allowed`,
    );
await client
    .request({ method: "anvil_nodeInfo" } as never)
    .catch(() => die("node is not anvil; refusing"));
const dbUrl = new URL(config.DATABASE_URL!);
if (!["127.0.0.1", "localhost", "[::1]"].includes(dbUrl.hostname))
    die(`DATABASE_URL host ${dbUrl.hostname} is not local; refusing`);

// 2. Empty database (a second run would mix two chains).
if (
    (await db.select().from(agents)).length ||
    (await db.select().from(keyStore)).length
)
    die(
        "database is not empty. Fresh start: docker compose down -v && docker compose up -d --wait && npm run db:migrate",
    );

// 3. Deploy and fund with the Foundry scripts.
const hd = (i: number) => {
    const a = mnemonicToAccount(MNEMONIC, { addressIndex: i });
    return { address: a.address, key: bytesToHex(a.getHdKey().privateKey!) };
};
const foundry = resolve(import.meta.dirname, "../../Foundry");
const env = {
    ...process.env,
    RPC_URL: config.RPC_URL,
    DEPLOYER_PRIVATE_KEY: hd(0).key,
    OWNER_PRIVATE_KEY: hd(1).key,
    DEMO_MNEMONIC: MNEMONIC,
    // Set here, so a stray shell variable cannot change the caps printed below.
    N_AGENTS: "1",
    AGENT_NONCE: "0",
    AGENT_USDC_FUND: "1000000000",
    USDC_MAX_PER_PAYMENT: "100000000",
    USDC_MAX_PER_WINDOW: "500000000",
    AGENT_ETH_FUND: "1000000000000000000",
    ETH_MAX_PER_PAYMENT: "100000000000000000",
    ETH_MAX_PER_WINDOW: "500000000000000000",
    SESSION_KEY_TTL: "2592000",
};
for (const s of ["Deploy", "DemoAgents"])
    try {
        execFileSync(
            "forge",
            [
                "script",
                `script/${s}.s.sol`,
                "--rpc-url",
                config.RPC_URL,
                "--broadcast",
            ],
            { cwd: foundry, env, stdio: "pipe" },
        );
    } catch (e) {
        // Output may echo the environment: print only the tail of stderr, never the env.
        die(
            `forge ${s} failed: ${String((e as { stderr?: Buffer }).stderr ?? e).slice(-400)}`,
        );
    }
const read = (f: string) =>
    JSON.parse(readFileSync(resolve(foundry, "deployments", f), "utf8"));
const dep = read("anvil.json");
const demo = read("demo-agents.json");

// 4. Agent, key, session and relayer keys.
const password = randomBytes(32).toString("hex");
const [agent] = await db
    .insert(agents)
    .values({
        agentId: demo.agentIds[0].toLowerCase(),
        name: "demo-agent",
        owner: demo.owner.toLowerCase(),
        // For the AI check (M6); change it with `npm run approval-settings -- task`.
        task: "Pays for dataset storage, compute and API credits of a research project, in USDC, to the allowlisted vendors.",
    })
    .returning({ id: agents.id });
const apiKey = await createAgentKey(db, agent.id);
await importKey(db, "session", hd(10).key, password);
await importKey(db, "relayer", hd(5).key, password);

// x402 (M7): the agent's payer wallet, and the local test server's payTo (mnemonic index 4), allowlisted for USDC.
const hot = await createKey(db, "hot_wallet", password);
await db.update(agents).set({ hotWallet: hot }).where(eq(agents.id, agent.id));
const X402_PAY_TO = hd(4).address;
const owner = createWalletClient({
    account: mnemonicToAccount(MNEMONIC, { addressIndex: 1 }),
    transport: http(config.RPC_URL),
});
await client.waitForTransactionReceipt({
    hash: await owner.writeContract({
        chain: null,
        address: demo.accounts[0],
        abi: parseAbi([
            "struct RecipientUpdate { address token; address recipient; bool allowed; }",
            "function setRecipients(RecipientUpdate[] updates)",
        ]),
        functionName: "setRecipients",
        args: [
            [
                {
                    token: dep.usdc,
                    recipient: hot as `0x${string}`,
                    allowed: true,
                },
                { token: dep.usdc, recipient: X402_PAY_TO, allowed: true },
            ],
        ],
    }),
});

// 5. Let the watcher book the account, policy and funds (blocks are 1 s; 3 confirmations).
const opts = {
    usdc: dep.usdc,
    factory: dep.factory,
    confirmations: config.CONFIRMATIONS,
    fromBlock: 0n,
};
const account = demo.accounts[0].toLowerCase();
let funded = false;
for (let i = 0; i < 60 && !funded; i++) {
    await watchOnce(db, client, opts);
    const [a] = await db
        .select()
        .from(accounts)
        .where(eq(accounts.address, account));
    funded =
        !!a &&
        (await accountBalance(db, a.id, dep.usdc.toLowerCase())) > 0n &&
        (
            await db
                .select()
                .from(accountRecipients)
                .where(
                    and(
                        eq(accountRecipients.accountId, a.id),
                        eq(accountRecipients.recipient, hot),
                    ),
                )
        ).length > 0;
    if (!funded) await new Promise((r) => setTimeout(r, 1000));
}
if (!funded) die("the watcher did not book the account in 60 s");

// `mode` applies only when the file is created: remove an old one first.
const envFile = resolve(import.meta.dirname, "../.demo.env");
rmSync(envFile, { force: true });
writeFileSync(
    envFile,
    [
        `RPC_URL=${config.RPC_URL}`,
        `CHAIN_ID=31337`,
        `USDC_ADDRESS=${dep.usdc}`,
        `FACTORY_ADDRESS=${dep.factory}`,
        `KEY_ENCRYPTION_PASSWORD=${password}`,
        `AGENT_API_KEY=${apiKey}`,
        // The local x402 test server (npm run x402-server); the only origin pay_http may fetch.
        `X402_ALLOWED_ORIGINS=http://127.0.0.1:4021`,
        "",
    ].join("\n"),
    { mode: 0o600 },
);
console.log("demo ready. Secrets are in Backend/.demo.env (gitignored).");
console.log(`account   ${account}`);
console.log(
    `usdc      ${dep.usdc}   (VITE_USDC_ADDRESS for the Dashboard, then restart it)`,
);
console.log(`allowlisted recipients: ${hd(2).address} ${hd(3).address}`);
console.log("caps: 100 USDC per payment, 500 USDC per 24 h; balance 1000 USDC");
console.log(
    `x402: payer wallet ${hot}, test server payTo ${X402_PAY_TO} (both allowlisted); price ceiling 1 USDC`,
);
console.log(
    'next: npm run demo-server   (then, in another shell)   npm run demo-agent -- "<task>"',
);
await pool.end();
