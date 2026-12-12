import { createHash, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { agents } from "../db/schema.js";
import type { Database } from "./intake.js";

export const hashKey = (key: string) =>
    createHash("sha256").update(key).digest("hex");

// One key per agent (D10): a new key replaces the old one. The plaintext is returned once, never stored.
export async function createAgentKey(db: Database, agentId: string) {
    const key = "aig_" + randomBytes(32).toString("base64url");
    const [r] = await db
        .update(agents)
        .set({ apiKeyHash: hashKey(key) })
        .where(eq(agents.id, agentId))
        .returning({ id: agents.id });
    if (!r) throw new Error("Unknown agent");
    return key;
}

export const revokeAgentKey = (db: Database, agentId: string) =>
    db.update(agents).set({ apiKeyHash: null }).where(eq(agents.id, agentId));

// Returns agents.id, or undefined for an unknown or revoked key.
export async function agentForKey(db: Database, key: string) {
    const [r] = await db
        .select({ id: agents.id })
        .from(agents)
        .where(eq(agents.apiKeyHash, hashKey(key)));
    return r?.id;
}
