// Off-chain approval settings. No HTTP endpoint: the API has no login (D11), so only someone with the
// database URL can change them.
// Usage: approval-settings.ts ttl <agentId bytes32> <seconds, max 86400>
//        approval-settings.ts ceiling <account address> <token address> <smallest units | none>
//        approval-settings.ts task <agentId bytes32> <text, max 1000 chars | none>   (for the AI check, M6)
//        approval-settings.ts x402-max <agentId bytes32> <USDC smallest units>      (pay_http price ceiling, M7)
//        approval-settings.ts hot-wallet <agentId bytes32>   (creates the agent's x402 payer wallet, M7; needs
//                                                             KEY_ENCRYPTION_PASSWORD; prints the address to allowlist)
//        approval-settings.ts sweep-hot-wallet <agentId bytes32>   (sends leftover x402 top-ups back to the accounts, M7;
//                                                             needs RPC_URL, USDC_ADDRESS, KEY_ENCRYPTION_PASSWORD, and
//                                                             the executor and watcher running to send and book it)
import { and, eq, inArray, isNull } from "drizzle-orm";
import { db, pool } from "../src/db/index.js";
import { accountPolicies, accounts, agents } from "../src/db/schema.js";
import { getClient } from "../src/chain/client.js";
import { config } from "../src/config.js";
import { createKey } from "../src/services/keystore.js";
import { refundHotWallet } from "../src/services/x402Refund.js";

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
else if (what === "x402-max" && /^\d{1,78}$/.test(a))
    changed = await db
        .update(agents)
        .set({ x402MaxPrice: a })
        .where(eq(agents.agentId, id.toLowerCase()))
        .returning({ id: agents.id });
// One per agent, never replaced: funds left in an old one would be stranded.
else if (what === "hot-wallet") {
    const [ag] = await db
        .select({ id: agents.id, hot: agents.hotWallet })
        .from(agents)
        .where(eq(agents.agentId, id.toLowerCase()));
    if (ag && !ag.hot) {
        const hot = await createKey(db, "hot_wallet");
        changed = await db
            .update(agents)
            .set({ hotWallet: hot })
            .where(and(eq(agents.id, ag.id), isNull(agents.hotWallet)))
            .returning({ id: agents.id });
        console.log(
            `hot wallet ${hot}: allowlist it for USDC on the agent's account, with the x402 servers' payTo`,
        );
    } else changed = [];
} else if (what === "sweep-hot-wallet" && config.USDC_ADDRESS) {
    const [ag] = await db
        .select({ id: agents.id })
        .from(agents)
        .where(eq(agents.agentId, id.toLowerCase()));
    changed = [];
    if (ag)
        for (const r of await refundHotWallet(
            db,
            getClient(),
            { usdc: config.USDC_ADDRESS, chainId: config.CHAIN_ID },
            ag.id,
        )) {
            console.log(
                `account ${r.account}: refund ${r.amount}${r.refundId ? ` (refund ${r.refundId}, sent by the executor)` : ""}, kept ${r.kept} for authorizations that may still settle`,
            );
            if (r.refundId) changed.push(r);
        }
} else if (what === "ceiling" && /^(none|\d{1,78})$/.test(b))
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
            ? "nothing changed: unknown agent, agent already has a hot wallet, account, or token without a policy"
            : "usage: ttl <agentId> <seconds, max 86400> | ceiling <account> <token> <smallest units | none> | task <agentId> <text | none> | x402-max <agentId> <smallest units> | hot-wallet <agentId> | sweep-hot-wallet <agentId>",
    );
    process.exit(1);
}
console.log("ok");
