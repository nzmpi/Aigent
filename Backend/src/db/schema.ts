import {
    pgTable,
    uuid,
    text,
    boolean,
    timestamp,
    integer,
    bigint,
    numeric,
    jsonb,
    uniqueIndex,
    index,
    check,
    primaryKey,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

// Conventions
// - Token amounts: token smallest units, numeric(78,0) (fits uint256). Use bigint in JS, never number.
// - Addresses, bytes32 and tokens: lowercase 0x hex text. ETH is token address(0) (D20).
const bigAmount = (name: string) => numeric(name, { precision: 78, scale: 0 });
const createdAt = () =>
    timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
    timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();

export const agents = pgTable(
    "agents",
    {
        id: uuid("id").primaryKey().defaultRandom(),
        // bytes32 used in the factory salt (D15) and in requestId (D2).
        agentId: text("agent_id").notNull().unique(),
        name: text("name").notNull(),
        // The only owner whose AccountCreated the watcher records for this agent. Null = none recorded.
        owner: text("owner"),
        // sha256 hex of the agent's MCP API key (D10). One key per agent; null = no key (revoked).
        apiKeyHash: text("api_key_hash").unique(),
        // How long the owner has to approve a request. Applies to requests made after a change.
        approvalTtlSeconds: integer("approval_ttl_seconds")
            .notNull()
            .default(900),
        // The owner's description of the agent's job, for the AI check. Trusted: set only by the local script.
        task: text("task"),
        // x402 (M7): the agent's payer EOA (D6), a key_store hot_wallet. Null = no pay_http.
        hotWallet: text("hot_wallet").unique(),
        // Highest x402 price pay_http accepts for this agent, USDC smallest units. Set only by the local script.
        x402MaxPrice: bigAmount("x402_max_price").notNull().default("1000000"),
        createdAt: createdAt(),
    },
    (t) => [
        check("agents_approval_ttl_pos", sql`${t.approvalTtlSeconds} > 0`),
        check("agents_x402_max_price_nonneg", sql`${t.x402MaxPrice} >= 0`),
    ],
);

// One AgentAccount contract. An agent can have several (D15).
export const accounts = pgTable(
    "accounts",
    {
        id: uuid("id").primaryKey().defaultRandom(),
        agentId: uuid("agent_id")
            .notNull()
            .references(() => agents.id),
        owner: text("owner").notNull(),
        nonce: bigAmount("nonce").notNull(),
        address: text("address").notNull().unique(),
        // Block of AccountCreated, set by the watcher. Funds sent before it are booked as one snapshot.
        deployBlock: bigint("deploy_block", { mode: "bigint" }),
        createdAt: createdAt(),
    },
    (t) => [
        uniqueIndex("accounts_salt_unique").on(t.owner, t.agentId, t.nonce),
    ],
);

// Mirror of the onchain per-token policy (D16), kept by the watcher. Fail-fast only; the contract enforces.
export const accountPolicies = pgTable(
    "account_policies",
    {
        accountId: uuid("account_id")
            .notNull()
            .references(() => accounts.id),
        token: text("token").notNull(),
        allowed: boolean("allowed").notNull(),
        maxPerPayment: bigAmount("max_per_payment").notNull(),
        maxPerWindow: bigAmount("max_per_window").notNull(),
        // Off-chain only: above this the request is rejected without asking the owner. Null = none.
        hardCeiling: bigAmount("hard_ceiling"),
        updatedAt: updatedAt(),
    },
    (t) => [primaryKey({ columns: [t.accountId, t.token] })],
);

// Mirror of the onchain per-token recipient allowlist (D17). A row means allowed.
export const accountRecipients = pgTable(
    "account_recipients",
    {
        accountId: uuid("account_id")
            .notNull()
            .references(() => accounts.id),
        token: text("token").notNull(),
        recipient: text("recipient").notNull(),
        createdAt: createdAt(),
    },
    (t) => [primaryKey({ columns: [t.accountId, t.token, t.recipient] })],
);

export const PAYMENT_STATES = [
    "received",
    "queued",
    "awaiting_approval",
    "rejected",
    "expired",
    "submitted",
    "included",
    "confirmed",
    "failed",
] as const;
export type PaymentState = (typeof PAYMENT_STATES)[number];

export const paymentRequests = pgTable(
    "payment_requests",
    {
        id: uuid("id").primaryKey().defaultRandom(),
        agentId: uuid("agent_id")
            .notNull()
            .references(() => agents.id),
        accountId: uuid("account_id")
            .notNull()
            .references(() => accounts.id),
        idempotencyKey: text("idempotency_key").notNull(),
        // sha256 of the canonical request body: same key + other body = conflict.
        requestHash: text("request_hash").notNull(),
        // keccak256(abi.encode(agentId bytes32, idempotencyKey string)), the onchain nonce (D2).
        requestId: text("request_id").notNull(),
        token: text("token").notNull(),
        recipient: text("recipient").notNull(),
        amount: bigAmount("amount").notNull(),
        purpose: text("purpose").notNull(),
        state: text("state").$type<PaymentState>().notNull(),
        reason: text("reason"),
        // Set while the amount is reserved in reservations (queued and later).
        windowIndex: bigint("window_index", { mode: "bigint" }),
        // Set once, on the move to awaiting_approval. The intent the owner signs is this row's account, token,
        // recipient, amount and requestId plus approvalDeadline (chain time, seconds); none of them ever changes.
        approvalDeadline: bigint("approval_deadline", { mode: "bigint" }),
        // Last moment the backend accepts the signature (database clock). Earlier than approvalDeadline.
        approvalExpiresAt: timestamp("approval_expires_at", {
            withTimezone: true,
        }),
        // Set with the move to queued: the payment goes through payWithApproval (D3). Anyone holding it can send
        // the payment until approvalDeadline (D19): never log it or show it to the agent.
        ownerSig: text("owner_sig"),
        // Deadline (chain time, seconds) of the intent sent onchain, pay() or payWithApproval. Set with the move to
        // submitted. Until a confirmed block is past it, the payment can still happen, even after a revert.
        signedDeadline: bigint("signed_deadline", { mode: "bigint" }),
        // AI check (M6), owner-only: never shown to the agent. Null verdict = no check ran or it failed.
        // Reason and summary are model output fed by the agent's text: show as plain text only.
        aiVerdict: text("ai_verdict").$type<"consistent" | "suspicious">(),
        aiReason: text("ai_reason"),
        aiSummary: text("ai_summary"),
        // x402 (M7): set for a pay_http top-up. `recipient` is then the agent's hot wallet; the server is paid
        // from there. pay_to is the server's recipient the policy checked; url is the agent's text (untrusted).
        x402PayTo: text("x402_pay_to"),
        x402Url: text("x402_url"),
        // Set while an owner refund (x402_refunds) holds this payment's top-up: pay_http will not finish it.
        // Cleared when that refund expires unused.
        x402RefundId: uuid("x402_refund_id").references(() => x402Refunds.id),
        createdAt: createdAt(),
        updatedAt: updatedAt(),
    },
    (t) => [
        uniqueIndex("payment_requests_idem_unique").on(
            t.agentId,
            t.idempotencyKey,
        ),
        index("payment_requests_state_idx").on(t.state),
        // The dashboard's payment list: newest first.
        index("payment_requests_created_idx").on(t.createdAt, t.id),
        check(
            "payment_requests_state_chk",
            sql`${t.state} in ('received','queued','awaiting_approval','rejected','expired','submitted','included','confirmed','failed')`,
        ),
        check(
            "payment_requests_approval_chk",
            sql`(${t.state} <> 'awaiting_approval' and ${t.ownerSig} is null) or (${t.approvalDeadline} is not null and ${t.approvalExpiresAt} is not null)`,
        ),
        check("payment_requests_amount_pos", sql`${t.amount} > 0`),
        check(
            "payment_requests_x402_chk",
            sql`(${t.x402PayTo} is null) = (${t.x402Url} is null)`,
        ),
        check(
            "payment_requests_ai_verdict_chk",
            sql`${t.aiVerdict} in ('consistent','suspicious')`,
        ),
        // Repeat rule (D29): same agent, token, recipient, amount within 10 min.
        index("payment_requests_repeat_idx").on(
            t.agentId,
            t.recipient,
            t.createdAt,
        ),
        // Hold after reject (D31): only the owner's rejects, so the index stays small.
        index("payment_requests_owner_reject_idx")
            .on(t.agentId, t.updatedAt)
            .where(sql`${t.reason} = 'owner_rejected'`),
        // D31 extension: an agent's payments waiting for the owner (or still being decided).
        index("payment_requests_pending_idx")
            .on(t.agentId)
            .where(sql`${t.state} in ('awaiting_approval', 'received')`),
    ],
);

// One row per guard or check request sent to the LLM host: the daily quota is counted here (M6).
export const aiCalls = pgTable(
    "ai_calls",
    {
        id: uuid("id").primaryKey().defaultRandom(),
        kind: text("kind").$type<"guard" | "check">().notNull(),
        agentId: uuid("agent_id")
            .notNull()
            .references(() => agents.id),
        paymentId: uuid("payment_id")
            .notNull()
            .references(() => paymentRequests.id),
        createdAt: createdAt(),
    },
    (t) => [
        index("ai_calls_kind_idx").on(t.kind, t.createdAt),
        index("ai_calls_agent_idx").on(t.agentId, t.createdAt),
        // At most one guard and one check call per payment, across processes.
        uniqueIndex("ai_calls_payment_kind_unique").on(t.paymentId, t.kind),
        check("ai_calls_kind_chk", sql`${t.kind} in ('guard','check')`),
    ],
);

// EIP-3009 authorizations the hot wallet signed (or was about to sign) for a pay_http payment (M7). At most one
// may be usable at a time: a new one only after the last is settled, void (never signed) or past valid_before.
export const x402Auths = pgTable(
    "x402_auths",
    {
        id: uuid("id").primaryKey().defaultRandom(),
        paymentId: uuid("payment_id")
            .notNull()
            .references(() => paymentRequests.id),
        nonce: text("nonce").notNull().unique(),
        // Chain time, seconds. The token refuses the authorization from this block timestamp on.
        validBefore: bigint("valid_before", { mode: "bigint" }).notNull(),
        // open = may be signed and usable; void = never signed; expired = past valid_before unused; settled = used.
        status: text("status")
            .$type<"open" | "void" | "expired" | "settled">()
            .notNull(),
        createdAt: createdAt(),
        updatedAt: updatedAt(),
    },
    (t) => [
        index("x402_auths_payment_idx").on(t.paymentId),
        check(
            "x402_auths_status_chk",
            sql`${t.status} in ('open','void','expired','settled')`,
        ),
    ],
);

// Owner refund of a hot wallet's leftover top-ups to one account (M7): an EIP-3009 transfer hot wallet -> account,
// signed by the hot wallet and sent by a relayer through the executor (job x402_refund). The watcher books the
// Transfer; the x402 sweep sets the final status once a confirmed block is past valid_before.
export const x402Refunds = pgTable(
    "x402_refunds",
    {
        id: uuid("id").primaryKey().defaultRandom(),
        accountId: uuid("account_id")
            .notNull()
            .references(() => accounts.id),
        hotWallet: text("hot_wallet").notNull(),
        token: text("token").notNull(),
        amount: bigAmount("amount").notNull(),
        nonce: text("nonce").notNull().unique(),
        validBefore: bigint("valid_before", { mode: "bigint" }).notNull(),
        // Moves money only to our own account; still never logged.
        signature: text("signature").notNull(),
        status: text("status")
            .$type<"open" | "settled" | "expired">()
            .notNull(),
        createdAt: createdAt(),
        updatedAt: updatedAt(),
    },
    (t) => [
        check("x402_refunds_amount_pos", sql`${t.amount} > 0`),
        check(
            "x402_refunds_status_chk",
            sql`${t.status} in ('open','settled','expired')`,
        ),
    ],
);

// Reserved window spend per (account, token, windowIndex), D5. Changed only under the account row lock.
export const reservations = pgTable(
    "reservations",
    {
        accountId: uuid("account_id")
            .notNull()
            .references(() => accounts.id),
        token: text("token").notNull(),
        windowIndex: bigint("window_index", { mode: "bigint" }).notNull(),
        reserved: bigAmount("reserved").notNull().default("0"),
        updatedAt: updatedAt(),
    },
    (t) => [
        primaryKey({ columns: [t.accountId, t.token, t.windowIndex] }),
        check("reservations_nonneg", sql`${t.reserved} >= 0`),
    ],
);

/* Ledger (NAR shape). Double-entry per asset (D8): every entry has one token. */

export const ledgerTransactions = pgTable("ledger_transactions", {
    id: uuid("id").primaryKey().defaultRandom(),
    type: text("type").notNull(),
    referenceType: text("reference_type"),
    referenceId: uuid("reference_id"),
    // Idempotency per source event, e.g. "<txHash>:<logIndex>" or "payment:<id>". A replay posts nothing.
    sourceKey: text("source_key").unique(),
    createdAt: createdAt(),
});

// Append-only. Each transaction must balance per token: debits = credits.
export const ledgerEntries = pgTable(
    "ledger_entries",
    {
        id: uuid("id").primaryKey().defaultRandom(),
        transactionId: uuid("transaction_id")
            .notNull()
            .references(() => ledgerTransactions.id),
        accountType: text("account_type").notNull(),
        accountId: uuid("account_id").references(() => accounts.id),
        token: text("token").notNull(),
        direction: text("direction").notNull(),
        amount: bigAmount("amount").notNull(),
        createdAt: createdAt(),
    },
    (t) => [
        index("ledger_entries_account_idx").on(t.accountId, t.token),
        check("ledger_direction_ok", sql`${t.direction} IN ('debit','credit')`),
        check("ledger_amount_pos", sql`${t.amount} > 0`),
    ],
);

// Last block a chain follower has fully applied (the watcher: last confirmed block).
export const chainCursors = pgTable("chain_cursors", {
    name: text("name").primaryKey(),
    block: bigint("block", { mode: "bigint" }).notNull(),
    updatedAt: updatedAt(),
});

/* Key store (D10). Private keys AES-256-GCM encrypted; never plaintext. */

export const KEY_KINDS = ["session", "relayer", "hot_wallet"] as const;
export type KeyKind = (typeof KEY_KINDS)[number];

export const keyStore = pgTable(
    "key_store",
    {
        id: uuid("id").primaryKey().defaultRandom(),
        kind: text("kind").$type<KeyKind>().notNull(),
        address: text("address").notNull().unique(),
        // hex: scrypt salt, GCM iv, GCM auth tag, ciphertext. Salt and iv are fresh per record.
        salt: text("salt").notNull(),
        iv: text("iv").notNull(),
        authTag: text("auth_tag").notNull(),
        ciphertext: text("ciphertext").notNull(),
        createdAt: createdAt(),
    },
    (t) => [
        index("key_store_kind_idx").on(t.kind),
        check(
            "key_store_kind_chk",
            sql`${t.kind} in ('session','relayer','hot_wallet')`,
        ),
    ],
);

/* Executor (M3). */

// One row per relayer key. next_nonce is assigned and bumped in the claim transaction.
export const relayers = pgTable("relayers", {
    address: text("address").primaryKey(),
    nextNonce: bigint("next_nonce", { mode: "bigint" }).notNull(),
    // Least recently used relayer is picked first.
    updatedAt: updatedAt(),
});

// One tx slot per (relayer, nonce): a payment's pay() call, or a zero-value self-transfer filling a gap.
// Every signed version (resend, fee bump) appends its hash, before broadcast: a revert of any of them is ours.
export const relayerTxs = pgTable(
    "relayer_txs",
    {
        relayer: text("relayer").notNull(),
        nonce: bigint("nonce", { mode: "bigint" }).notNull(),
        // Null = gap filler.
        paymentId: uuid("payment_id")
            .unique()
            .references(() => paymentRequests.id),
        to: text("to").notNull(),
        data: text("data").notNull(),
        gas: bigint("gas", { mode: "bigint" }).notNull(),
        maxFeePerGas: bigAmount("max_fee_per_gas").notNull(),
        maxPriorityFeePerGas: bigAmount("max_priority_fee_per_gas").notNull(),
        hashes: text("hashes").array().notNull(),
        sentAt: timestamp("sent_at", { withTimezone: true }).notNull(),
        createdAt: createdAt(),
    },
    (t) => [
        primaryKey({ columns: [t.relayer, t.nonce] }),
        index("relayer_txs_hashes_idx").using("gin", t.hashes),
    ],
);

/* Work queues. Workers claim rows with FOR UPDATE SKIP LOCKED. */

export const jobs = pgTable(
    "jobs",
    {
        id: uuid("id").primaryKey().defaultRandom(),
        type: text("type").notNull(),
        payload: jsonb("payload").notNull(),
        status: text("status").notNull().default("pending"), // pending | done | failed
        attempts: integer("attempts").notNull().default(0),
        runAt: timestamp("run_at", { withTimezone: true })
            .notNull()
            .defaultNow(),
        lastError: text("last_error"),
        createdAt: createdAt(),
        updatedAt: updatedAt(),
    },
    (t) => [
        index("jobs_due_idx").on(t.status, t.runAt),
        check(
            "jobs_status_chk",
            sql`${t.status} in ('pending','done','failed')`,
        ),
    ],
);

// Written in the same transaction as the state change it reports.
export const outbox = pgTable(
    "outbox",
    {
        id: uuid("id").primaryKey().defaultRandom(),
        channel: text("channel").notNull(),
        payload: jsonb("payload").notNull(),
        status: text("status").notNull().default("pending"), // pending | sent | failed
        attempts: integer("attempts").notNull().default(0),
        nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
            .notNull()
            .defaultNow(),
        lastError: text("last_error"),
        createdAt: createdAt(),
        sentAt: timestamp("sent_at", { withTimezone: true }),
    },
    (t) => [
        index("outbox_due_idx").on(t.status, t.nextAttemptAt),
        check(
            "outbox_status_chk",
            sql`${t.status} in ('pending','sent','failed')`,
        ),
    ],
);
