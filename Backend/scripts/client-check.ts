// The shared chain client must not follow a contract's OffchainLookup (EIP-3668) to a web address of its choosing.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { encodeErrorResult, parseAbi } from "viem";
import { ok } from "./lib/harness.js";

let gateway = 0;
const gw = createServer((_, res) => {
    gateway++;
    res.end("{}");
}).listen(0, "127.0.0.1");
await new Promise((r) => gw.once("listening", r));
const gwUrl = `http://127.0.0.1:${(gw.address() as AddressInfo).port}/{sender}/{data}`;
// A node whose every eth_call answers with an OffchainLookup revert pointing at the gateway.
const data = encodeErrorResult({
    abi: parseAbi([
        "error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData)",
    ]),
    errorName: "OffchainLookup",
    args: [
        "0x" + "a1".repeat(20),
        [gwUrl],
        "0x01",
        "0x12345678",
        "0x",
    ] as never,
});
const node = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
        const { id } = JSON.parse(b);
        res.setHeader("content-type", "application/json");
        res.end(
            JSON.stringify({
                jsonrpc: "2.0",
                id,
                error: { code: 3, message: "execution reverted", data },
            }),
        );
    });
}).listen(0, "127.0.0.1");
await new Promise((r) => node.once("listening", r));
process.env.RPC_URL = `http://127.0.0.1:${(node.address() as AddressInfo).port}`;
const { getClient } = await import("../src/chain/client.js");
const failed = await getClient()
    .call({ to: ("0x" + "a1".repeat(20)) as `0x${string}`, data: "0x01" })
    .then(
        () => false,
        () => true,
    );
ok(failed, "the OffchainLookup revert is an error");
ok(gateway === 0, "and the backend never calls the contract's web address");
gw.close();
node.close();
