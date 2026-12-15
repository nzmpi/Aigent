// Off-chain approval settings. No HTTP endpoint: the API has no login (D11), so only someone with the
// database URL can change them.
// Usage: approval-settings.ts ttl <agentId bytes32> <seconds, max 86400>
//        approval-settings.ts ceiling <account address> <token address> <smallest units | none>
//        approval-settings.ts task <agentId bytes32> <text, max 1000 chars | none>   (for the AI check, M6)
import { and, eq, inArray } from "drizzle-orm";
import { db, pool } from "../src/db/index.js";
import { accountPolicies, accounts, agents } from "../src/db/schema.js";

const [what, id = "", a = "", b = ""] = process.argv.slice(2);
const text = process.argv.slice(4).join(" ").trim();
let changed: unknown[] | undefined;
// At most 24 h: the onchain deadline follows it, and a signature stays usable until then.
if (what === "ttl" && /^[1-9]\d{0,4}$/.test(a) && Number(a) <= 86_400)
    changed = await db
        .update(agents)
        .set({ approvalTtlSeconds: Number(a) })
        .where(eq(agents.agentId, id.toLowerCase()))
        .returning({ id: agents.id });
// The owner's words: the AI check treats them as trusted.
else if (what === "task" && text.length > 0 && text.length <= 1000)
    changed = await db
        .update(agents)
        .set({ task: text === "none" ? null : text })
        .where(eq(agents.agentId, id.toLowerCase()))
        .returning({ id: agents.id });
else if (what === "ceiling" && /^(none|\d{1,78})$/.test(b))
    changed = await db
        .update(accountPolicies)
        .set({ hardCeiling: b === "none" ? null : b })
        .where(
            and(
                inArray(
                    accountPolicies.accountId,
                    db
                        .select({ id: accounts.id })
                        .from(accounts)
                        .where(eq(accounts.address, id.toLowerCase())),
                ),
                eq(accountPolicies.token, a.toLowerCase()),
            ),
        )
        .returning({ id: accountPolicies.accountId });
await pool.end();
if (!changed?.length) {
    console.error(
        changed
            ? "nothing changed: unknown agent, account, or token without a policy"
            : "usage: ttl <agentId> <seconds, max 86400> | ceiling <account> <token> <smallest units | none> | task <agentId> <text | none>",
    );
    process.exit(1);
}
console.log("ok");
