import { createPublicClient, http, type PublicClient } from "viem";
import { config } from "../config.js";

// Ported from NAR chain/client.ts, one RPC (anvil).
let client: PublicClient | undefined;
export const getClient = (): PublicClient =>
    (client ??= createPublicClient({
        // Else a contract's OffchainLookup (EIP-3668) makes the backend fetch a web address the contract picks.
        ccipRead: false,
        transport: http(config.RPC_URL, { timeout: 15_000, retryCount: 2 }),
    }) as PublicClient);
