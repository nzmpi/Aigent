// Local x402 test server for the demo (M7). Usage: npm run x402-server -- [honest|raise|swap|wrong-resource|settle-then-error]
// Env (from .demo.env): RPC_URL, USDC_ADDRESS; optional X402_PORT (4021), X402_PRICE (10000 = 0.01 USDC).
// Only on a local anvil (chain 31337). Keys are anvil's public test keys: payTo is mnemonic index 4 (allowlisted by
// demo-setup), the swapped payTo index 6 (not allowlisted), the settler that pays gas index 7.
import { createPublicClient, http, nonceManager, type Address } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { MODES, startX402Server, type Mode } from "./lib/x402Server.js";

const MNEMONIC = "test test test test test test test test test test test junk";
const mode = (process.argv[2] ?? "honest") as Mode;
const rpcUrl = process.env.RPC_URL ?? "http://127.0.0.1:8545";
const usdc = process.env.USDC_ADDRESS as Address | undefined;
if (!MODES.includes(mode) || !usdc) {
    console.error(
        `usage: USDC_ADDRESS=... npm run x402-server -- [${MODES.join("|")}]`,
    );
    process.exit(1);
}
if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(rpcUrl).hostname)) {
    console.error("RPC_URL is not local; refusing");
    process.exit(1);
}
const client = createPublicClient({ transport: http(rpcUrl) });
const chainId = await client.getChainId();
if (chainId !== 31337) {
    console.error(`chain id ${chainId}: only anvil 31337`);
    process.exit(1);
}
const hd = (i: number) =>
    mnemonicToAccount(MNEMONIC, { addressIndex: i, nonceManager });
const s = await startX402Server({
    mode,
    port: Number(process.env.X402_PORT ?? 4021),
    chainId,
    rpcUrl,
    client,
    usdc,
    payTo: hd(4).address,
    swapTo: hd(6).address,
    price: BigInt(process.env.X402_PRICE ?? 10_000),
    settler: hd(7),
    log: (l) => console.log(l),
});
console.log(`x402 test server (${mode}) on ${s.origin}, any GET path`);
