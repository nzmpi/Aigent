// Creates (or updates) an agent and prints a new MCP API key once. A new key replaces the old one.
// Usage: tsx --env-file-if-exists=.env scripts/agent-key.ts <agentId bytes32> <name> <owner address>
// Revoke the key: ... scripts/agent-key.ts --revoke <agentId bytes32>
// `owner` must be set (lowercased): the watcher records no accounts for an agent without it (D23).
import { eq } from "drizzle-orm";
import { isAddress, isHex } from "viem";
import { db, pool } from "../src/db/index.js";
import { agents } from "../src/db/schema.js";
import { createAgentKey, revokeAgentKey } from "../src/services/agentKeys.js";

const [agentId, name, owner] = process.argv.slice(2);
if (agentId === "--revoke" && name) {
    const [a] = await db
        .select({ id: agents.id, key: agents.apiKeyHash })
        .from(agents)
        .where(eq(agents.agentId, name.toLowerCase()));
    if (!a?.key) {
        console.error(
            a ? "agent has no key; nothing revoked" : "no such agent",
        );
        process.exit(1);
    }
    await revokeAgentKey(db, a.id);
    console.log("key revoked");
    await pool.end();
    process.exit(0);
}
if (
    !agentId ||
    !name ||
    !owner ||
    !isHex(agentId, { strict: true }) ||
    agentId.length !== 66 ||
    !isAddress(owner, { strict: false })
) {
    console.error(
        "usage: agent-key.ts <agentId 0x+64 hex> <name> <owner 0x address> | --revoke <agentId>",
    );
    process.exit(1);
}
// A different non-null owner is never overwritten silently (D23): the watcher trusts it.
const [cur] = await db
    .select({ owner: agents.owner })
    .from(agents)
    .where(eq(agents.agentId, agentId.toLowerCase()));
if (cur?.owner && cur.owner !== owner.toLowerCase()) {
    console.error(`agent already has owner ${cur.owner}; not changed`);
    process.exit(1);
}
const [a] = await db
    .insert(agents)
    .values({
        agentId: agentId.toLowerCase(),
        name,
        owner: owner.toLowerCase(),
    })
    .onConflictDoUpdate({
        target: agents.agentId,
        set: { name, owner: owner.toLowerCase() },
    })
    .returning({ id: agents.id });
console.log(await createAgentKey(db, a.id));
await pool.end();
