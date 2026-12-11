import { and, asc, eq, gte, lte, sql } from "drizzle-orm";
import {
    encodeFunctionData,
    keccak256,
    parseAbi,
    TransactionNotFoundError,
    type Address,
    type Hex,
    type LocalAccount,
    type PublicClient,
} from "viem";
import {
    accounts,
    jobs,
    paymentRequests,
    relayers,
    relayerTxs,
    type KeyKind,
} from "../db/schema.js";
import { SUBMIT_PAYMENT, sweepReceived, type Database } from "./intake.js";
import { listKeys, loadAccount } from "./keystore.js";
import { failPayment, withPayment } from "./watcher.js";

const ABI = parseAbi([
    "struct PaymentIntent { address account; address token; address recipient; uint256 amount; bytes32 requestId; uint256 deadline; }",
    "function pay(PaymentIntent intent, bytes sessionSig)",
    "function sessionKeyExpiry(address key) view returns (uint256)",
]);
const INTENT_TYPES = {
    PaymentIntent: [
        { name: "account", type: "address" },
        { name: "token", type: "address" },
        { name: "recipient", type: "address" },
        { name: "amount", type: "uint256" },
        { name: "requestId", type: "bytes32" },
        { name: "deadline", type: "uint256" },
    ],
} as const;
// Fixed, no estimate: a pay() that will revert is still mined, and the watcher fails it on our hash (D9).
// shortcut: an ETH payment to a recipient contract with a heavy receive() can run out of gas; estimate then.
const PAY_GAS = 300_000n;
const SELF_GAS = 21_000n;
export const MAX_ATTEMPTS = 10;
// A cached account -> session key choice is re-read from chain after this, so a revoked key drops out.
const SESSION_RECHECK_MS = 60_000;

export interface ExecOpts {
    chainId: number;
    // A tx unmined this long is bumped (>= 10%), or resent if the node lost it.
    stuckMs: number;
    // Intent deadline = latest block.timestamp + this (inclusive, D18).
    intentTtlSeconds: number;
    // Requests left in `received` this long are finished by the sweep.
    receivedGraceMs: number;
    pw?: string; // key store password override, tests only
}

type Log = { error: (...a: unknown[]) => void };
type Fees = { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
type TxFields = Fees & { to: string; data: string; gas: bigint; nonce: bigint };

// Decrypt each key once: scrypt costs ~30 ms. The promise is cached so concurrent callers share it.
const keys = new Map<string, Promise<LocalAccount>>();
function key(db: Database, address: string, kind: KeyKind, pw?: string) {
    let k = keys.get(address);
    if (!k) {
        k = loadAccount(db, address, kind, pw);
        keys.set(address, k);
        k.catch(() => keys.delete(address));
    }
    return k;
}

// account address -> the valid session key with the latest expiry (several can be active, D18).
const sessions = new Map<string, { key: string; expiry: bigint; at: number }>();
async function sessionKey(
    db: Database,
    client: PublicClient,
    account: string,
    validAt: bigint,
    pw?: string,
) {
    let s = sessions.get(account);
    if (!s || s.expiry < validAt || Date.now() - s.at > SESSION_RECHECK_MS) {
        s = undefined;
        for (const k of await listKeys(db, "session")) {
            const expiry = await client.readContract({
                address: account as Address,
                abi: ABI,
                functionName: "sessionKeyExpiry",
                args: [k.address as Address],
            });
            if (expiry >= validAt && (!s || expiry > s.expiry))
                s = { key: k.address, expiry, at: Date.now() };
        }
        if (!s)
            throw new Error(`executor: no valid session key for ${account}`);
        sessions.set(account, s);
    }
    return key(db, s.key, "session", pw);
}

async function signTx(signer: LocalAccount, chainId: number, t: TxFields) {
    const raw = await signer.signTransaction({
        type: "eip1559",
        chainId,
        to: t.to as Address,
        data: t.data as Hex,
        gas: t.gas,
        nonce: Number(t.nonce),
        maxFeePerGas: t.maxFeePerGas,
        maxPriorityFeePerGas: t.maxPriorityFeePerGas,
        value: 0n,
    });
    return { raw, hash: keccak256(raw) };
}

// Errors (already known, nonce too low, underpriced) are only logged: tendRelayers repairs from chain state.
async function broadcast(client: PublicClient, raws: Hex[], log: Log) {
    for (const raw of raws)
        await client
            .sendRawTransaction({ serializedTransaction: raw })
            .catch((e) => log.error(`executor: broadcast failed: ${e}`));
}

// A relayer key in key_store gets a nonce row, starting at its pending nonce.
async function ensureRelayers(db: Database, client: PublicClient) {
    const have = new Set(
        (await db.select({ a: relayers.address }).from(relayers)).map(
            (r) => r.a,
        ),
    );
    for (const k of await listKeys(db, "relayer"))
        if (!have.has(k.address))
            await db
                .insert(relayers)
                .values({
                    address: k.address,
                    nextNonce: BigInt(
                        await client.getTransactionCount({
                            address: k.address as Address,
                            blockTag: "pending",
                        }),
                    ),
                })
                .onConflictDoNothing();
}

type Claim = "empty" | "busy" | "done" | Hex;

/**
 * Claims one due submit job (SKIP LOCKED) and, in the same transaction: locks the account row then the
 * request row (as intake and the watcher do), takes the least recently used free relayer and its next
 * nonce, signs intent and tx, records the tx with its hash, and moves the request queued -> submitted.
 * Returns the raw tx to broadcast after commit.
 */
async function claimOne(
    db: Database,
    client: PublicClient,
    o: ExecOpts,
    now: bigint,
    fees: Fees,
): Promise<Claim> {
    let job: typeof jobs.$inferSelect | undefined;
    try {
        return await db.transaction(async (tx): Promise<Claim> => {
            [job] = await tx
                .select()
                .from(jobs)
                .where(
                    and(
                        eq(jobs.type, SUBMIT_PAYMENT),
                        eq(jobs.status, "pending"),
                        lte(jobs.runAt, sql`now()`),
                    ),
                )
                .orderBy(asc(jobs.runAt))
                .limit(1)
                .for("update", { skipLocked: true });
            if (!job) return "empty";
            const done = () =>
                tx
                    .update(jobs)
                    .set({
                        status: "done",
                        attempts: job!.attempts + 1,
                        updatedAt: sql`now()`,
                    })
                    .where(eq(jobs.id, job!.id));
            const paymentId = (job.payload as { paymentId: string }).paymentId;
            // Unlocked read: account address, token and windowIndex of a queued request never change.
            const [ref] = await tx
                .select({
                    accountId: paymentRequests.accountId,
                    address: accounts.address,
                    windowIndex: paymentRequests.windowIndex,
                })
                .from(paymentRequests)
                .innerJoin(accounts, eq(accounts.id, paymentRequests.accountId))
                .where(eq(paymentRequests.id, paymentId));
            // Never past the reserved window (D5): a late tx reverts with Expired instead of counting in the next one.
            const ttlEnd = now + BigInt(o.intentTtlSeconds);
            // M5: an approved request (D3) has no reservation; skip the clamp for it instead.
            if (ref.windowIndex === null)
                throw new Error(
                    `executor: queued payment ${paymentId} has no windowIndex`,
                );
            const windowEnd = (ref.windowIndex + 1n) * 86_400n - 1n;
            const deadline = ttlEnd < windowEnd ? ttlEnd : windowEnd;
            // Before the locks: this may read chain and decrypt a key.
            const session = await sessionKey(
                db,
                client,
                ref.address,
                deadline,
                o.pw,
            );
            await tx
                .select({ id: accounts.id })
                .from(accounts)
                .where(eq(accounts.id, ref.accountId))
                .for("no key update");
            const [p] = await tx
                .select()
                .from(paymentRequests)
                .where(eq(paymentRequests.id, paymentId))
                .for("update");
            if (p.state !== "queued") {
                await done();
                return "done";
            }
            const acct = { address: ref.address };
            const [rel] = await tx
                .select()
                .from(relayers)
                .orderBy(asc(relayers.updatedAt))
                .limit(1)
                .for("update", { skipLocked: true });
            if (!rel) return "busy"; // all relayers locked by other workers; nothing written

            const intent = {
                account: acct.address as Address,
                token: p.token as Address,
                recipient: p.recipient as Address,
                amount: BigInt(p.amount),
                requestId: p.requestId as Hex,
                deadline,
            };
            const sig = await session.signTypedData({
                domain: {
                    name: "AgentAccount",
                    version: "1",
                    chainId: o.chainId,
                    verifyingContract: intent.account,
                },
                types: INTENT_TYPES,
                primaryType: "PaymentIntent",
                message: intent,
            });
            // M5 hook: a request the owner approved (D3) carries the owner signature and calls
            // payWithApproval(intent, ownerSig) here instead; the rest of the path is the same.
            const data = encodeFunctionData({
                abi: ABI,
                functionName: "pay",
                args: [intent, sig],
            });
            const t = {
                to: acct.address,
                data,
                gas: PAY_GAS,
                nonce: rel.nextNonce,
                ...fees,
            };
            const signer = await key(db, rel.address, "relayer", o.pw);
            const { raw, hash } = await signTx(signer, o.chainId, t);
            await tx.insert(relayerTxs).values({
                relayer: rel.address,
                paymentId,
                ...t,
                maxFeePerGas: t.maxFeePerGas.toString(),
                maxPriorityFeePerGas: t.maxPriorityFeePerGas.toString(),
                hashes: [hash],
                sentAt: new Date(),
            });
            await tx
                .update(relayers)
                .set({ nextNonce: rel.nextNonce + 1n, updatedAt: sql`now()` })
                .where(eq(relayers.address, rel.address));
            await tx
                .update(paymentRequests)
                .set({ state: "submitted", updatedAt: sql`now()` })
                .where(eq(paymentRequests.id, paymentId));
            await done();
            return raw;
        });
    } catch (e) {
        if (!job) throw e;
        // The claim rolled back, nothing was sent: retry the job later with backoff. Out of retries:
        // the request goes queued -> failed with its reservation released (D9), in the same transaction.
        const id = job.id;
        // Claim lock order: job row (only while still pending), then account, then request.
        await db.transaction(async (tx) => {
            const [held] = await tx
                .select()
                .from(jobs)
                .where(and(eq(jobs.id, id), eq(jobs.status, "pending")))
                .for("update");
            if (!held) return; // another worker finished it
            const attempts = held.attempts + 1;
            const last = attempts >= MAX_ATTEMPTS;
            if (last) {
                const paymentId = (held.payload as { paymentId: string })
                    .paymentId;
                const [ref] = await tx
                    .select()
                    .from(paymentRequests)
                    .where(eq(paymentRequests.id, paymentId));
                if (ref)
                    await withPayment(
                        tx,
                        ref.accountId,
                        ref.requestId,
                        async (t, p) => {
                            if (p?.state === "queued")
                                await failPayment(t, p, `submit failed: ${e}`);
                        },
                    );
            }
            await tx
                .update(jobs)
                .set({
                    attempts,
                    status: last ? "failed" : "pending",
                    runAt: sql`now() + make_interval(secs => ${Math.min(2 ** attempts, 300)})`,
                    lastError: String(e),
                    updatedAt: sql`now()`,
                })
                .where(eq(jobs.id, id));
        });
        throw e;
    }
}

// Claims and broadcasts due submit jobs until none is left (or `max`).
export async function submitQueued(
    db: Database,
    client: PublicClient,
    o: ExecOpts,
    log: Log,
    max = 50,
) {
    const [block, fees] = await Promise.all([
        client.getBlock({ blockTag: "latest" }),
        client.estimateFeesPerGas(),
    ]);
    const f = {
        maxFeePerGas: fees.maxFeePerGas,
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
    };
    let n = 0;
    for (; n < max; n++) {
        let c: Claim;
        try {
            c = await claimOne(db, client, o, block.timestamp, f);
        } catch (e) {
            log.error(e);
            continue;
        }
        if (c === "empty" || c === "busy") break;
        if (c !== "done") await broadcast(client, [c], log);
    }
    return n;
}

// +10% rounded up (at least +1 wei): the replacement minimum of geth-style mempools.
const bump = (x: bigint) => x + ((x + 9n) / 10n || 1n);
const max = (a: bigint, b: bigint) => (a > b ? a : b);
// Bumps stop at this multiple of the current fee estimate, so a stalled chain cannot run fees up without bound.
const FEE_CAP = 3n;

/**
 * Per relayer, under its row lock (SKIP LOCKED): for every nonce from the chain's mined nonce up to
 * next_nonce, fill a gap (no tx recorded) with a zero-value self-transfer, resend a tx the node lost
 * (dropped) and bump a stuck one by >= 10%, keeping the nonce. Each new hash is recorded before broadcast.
 */
export async function tendRelayers(
    db: Database,
    client: PublicClient,
    o: ExecOpts,
    log: Log,
) {
    const all = await db.select({ a: relayers.address }).from(relayers);
    for (const { a } of all) {
        const raws: Hex[] = [];
        await db.transaction(async (tx) => {
            const [rel] = await tx
                .select()
                .from(relayers)
                .where(eq(relayers.address, a))
                .for("update", { skipLocked: true });
            if (!rel) return;
            const mined = BigInt(
                await client.getTransactionCount({
                    address: a as Address,
                    blockTag: "latest",
                }),
            );
            // The key was used outside the executor: never reuse a mined nonce.
            if (rel.nextNonce < mined)
                await tx
                    .update(relayers)
                    .set({ nextNonce: mined })
                    .where(eq(relayers.address, a));
            if (rel.nextNonce <= mined) return;
            const rows = new Map(
                (
                    await tx
                        .select()
                        .from(relayerTxs)
                        .where(
                            and(
                                eq(relayerTxs.relayer, a),
                                gte(relayerTxs.nonce, mined),
                            ),
                        )
                ).map((r) => [r.nonce, r]),
            );
            const cur = await client.estimateFeesPerGas();
            const signer = await key(db, a, "relayer", o.pw);
            for (let nonce = mined; nonce < rel.nextNonce; nonce++) {
                const r = rows.get(nonce);
                if (!r) {
                    const t = {
                        to: a,
                        data: "0x",
                        gas: SELF_GAS,
                        nonce,
                        maxFeePerGas: cur.maxFeePerGas,
                        maxPriorityFeePerGas: cur.maxPriorityFeePerGas,
                    };
                    const { raw, hash } = await signTx(signer, o.chainId, t);
                    await tx.insert(relayerTxs).values({
                        relayer: a,
                        ...t,
                        maxFeePerGas: t.maxFeePerGas.toString(),
                        maxPriorityFeePerGas: t.maxPriorityFeePerGas.toString(),
                        hashes: [hash],
                        sentAt: new Date(),
                    });
                    raws.push(raw);
                    continue;
                }
                if (Date.now() - r.sentAt.getTime() < o.stuckMs) continue;
                const known = await client
                    .getTransaction({ hash: r.hashes.at(-1) as Hex })
                    .then(
                        () => true,
                        (e) => {
                            if (e instanceof TransactionNotFoundError)
                                return false;
                            throw e;
                        },
                    );
                const oldMax = BigInt(r.maxFeePerGas);
                const oldTip = BigInt(r.maxPriorityFeePerGas);
                // Dropped: resend at no less than before. Stuck in the mempool: replace with a >= 10% bump,
                // unless that passes FEE_CAP x the current estimate: then rebroadcast unchanged (same hash).
                const capped =
                    known && bump(oldMax) > FEE_CAP * cur.maxFeePerGas;
                const t = capped
                    ? {
                          ...r,
                          maxFeePerGas: oldMax,
                          maxPriorityFeePerGas: oldTip,
                      }
                    : {
                          ...r,
                          maxFeePerGas: max(
                              known ? bump(oldMax) : oldMax,
                              cur.maxFeePerGas,
                          ),
                          maxPriorityFeePerGas: max(
                              known ? bump(oldTip) : oldTip,
                              cur.maxPriorityFeePerGas,
                          ),
                      };
                const { raw, hash } = await signTx(signer, o.chainId, t);
                await tx
                    .update(relayerTxs)
                    .set({
                        maxFeePerGas: t.maxFeePerGas.toString(),
                        maxPriorityFeePerGas: t.maxPriorityFeePerGas.toString(),
                        hashes: r.hashes.includes(hash)
                            ? r.hashes
                            : [...r.hashes, hash],
                        sentAt: new Date(),
                    })
                    .where(
                        and(
                            eq(relayerTxs.relayer, a),
                            eq(relayerTxs.nonce, nonce),
                        ),
                    );
                raws.push(raw);
            }
        });
        await broadcast(client, raws, log);
    }
}

// One executor pass: finish stale `received` requests, register relayers, repair in-flight txs, submit.
export async function executeOnce(
    db: Database,
    client: PublicClient,
    o: ExecOpts,
    log: Log,
) {
    const block = await client.getBlock({ blockTag: "latest" });
    await sweepReceived(db, block.timestamp / 86_400n, o.receivedGraceMs);
    await ensureRelayers(db, client);
    await tendRelayers(db, client, o, log);
    await submitQueued(db, client, o, log);
}

// Background loop, one pass at a time. More workers = more processes; SKIP LOCKED keeps them apart.
export function startExecutor(
    db: Database,
    client: PublicClient,
    o: ExecOpts,
    intervalMs: number,
    log: Log,
) {
    let running = false;
    const tick = async () => {
        if (running) return;
        running = true;
        try {
            await executeOnce(db, client, o, log);
        } catch (e) {
            log.error(e);
        } finally {
            running = false;
        }
    };
    setInterval(() => void tick(), intervalMs).unref();
    void tick();
}
