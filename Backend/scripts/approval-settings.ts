// Off-chain approval settings. No HTTP endpoint: the API has no login (D11), so only someone with the
// database URL can change them.
// Usage: approval-settings.ts ttl <agentId bytes32> <seconds>
//        approval-settings.ts ceiling <account address> <token address> <smallest units | none>
import { and, eq, inArray } from "drizzle-orm";
import { db, pool } from "../src/db/index.js";
import { accountPolicies, accounts, agents } from "../src/db/schema.js";

const [what, id = "", a = "", b = ""] = process.argv.slice(2);
let changed: unknown[] | undefined;
if (what === "ttl" && /^[1-9]\d{0,7}$/.test(a))
    changed = await db
        .update(agents)
        .set({ approvalTtlSeconds: Number(a) })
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
            : "usage: ttl <agentId> <seconds> | ceiling <account> <token> <smallest units | none>",
    );
    process.exit(1);
}
console.log("ok");
