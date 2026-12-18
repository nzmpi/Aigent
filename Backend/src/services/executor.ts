import { and, asc, eq, gte, lte, sql } from "drizzle-orm";
import {
    encodeFunctionData,
    keccak256,
    parseSignature,
    TransactionNotFoundError,
    type Address,
    type Hex,
    type LocalAccount,
    type PublicClient,
} from "viem";
import {
    ACCOUNT_ABI,
    PAY_GAS,
    simulateApproval,
    toIntent,
    typedIntent,
} from "../chain/account.js";
import {
    accounts,
    jobs,
    paymentRequests,
    relayers,
    relayerTxs,
    x402Refunds,
    type KeyKind,
} from "../db/schema.js";
import { USDC_3009_ABI } from "../x402.js";
import { X402_REFUND } from "./x402Refund.js";
import { errLog, errText } from "../errors.js";
import { sweepExpired } from "./approvals.js";
import type { AiDeps } from "./aiCheck.js";
import {
    moveWindow,
    SUBMIT_PAYMENT,
    sweepReceived,
    type Database,
} from "./intake.js";
import { listKeys, loadAccount } from "./keystore.js";
import { failPayment, withPayment } from "./watcher.js";

const SELF_GAS = 21_000n;
export const MAX_ATTEMPTS = 10;
// A cached account -> session key choice is re-read from chain after this, so a revoked key drops out.
const SESSION_RECHECK_MS = 60_000;
// A session-key payment is not sent in the last seconds of a window (D5): room to land, or for about 4 resends
// at the default TX_STUCK_MS, before the deadline. It waits for the next window instead.
const WINDOW_MARGIN_SECONDS = 120n;

export interface ExecOpts {
    chainId: number;
    // A tx unmined this long is bumped (>= 10%), or resent if the node lost it.
    stuckMs: number;
    // Intent deadline = latest block.timestamp + this (inclusive, D18).
    intentTtlSeconds: number;
    // Requests left in `received` this long are finished by the sweep.
    receivedGraceMs: number;
    // The same AI check as the MCP server's: the sweep must hold what intake would hold.
    ai?: AiDeps;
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
                abi: ACCOUNT_ABI,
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

// Failures (already known, nonce too low, underpriced) are only logged: tendRelayers repairs from chain state.
async function broadcast(client: PublicClient, raws: Hex[], log: Log) {
    for (const raw of raws)
        await client
            .sendRawTransaction({ serializedTransaction: raw })
            .catch((e) =>
                log.error(
                    `executor: broadcast of ${keccak256(raw)} failed: ${errLog(e)}`,
                ),
            );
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
            // Not due yet: back to the queue for `secs`, attempts unchanged. Nothing else is written.
            const defer = async (secs: bigint) => {
                await tx
                    .update(jobs)
                    .set({
                        runAt: sql`now() + make_interval(secs => ${Number(secs)})`,
                        updatedAt: sql`now()`,
                    })
                    .where(eq(jobs.id, job!.id));
                return "done" as const;
            };
            // Unlocked read: account address, token and approval of a queued request never change. Its windowIndex
            // changes only here, under the locks below.
            const [ref] = await tx
                .select({
                    p: paymentRequests,
                    address: accounts.address,
                })
                .from(paymentRequests)
                .innerJoin(accounts, eq(accounts.id, paymentRequests.accountId))
                .where(eq(paymentRequests.id, paymentId));
            // Not queued (e.g. a stray job, or still awaiting approval): nothing to send, end the job. Re-checked
            // under the locks below.
            if (ref.p.state !== "queued") {
                await done();
                return "done";
            }
            const ownerSig = ref.p.ownerSig as Hex | null;
            let deadline: bigint;
            let session: LocalAccount | undefined;
            // Before the locks: both branches may read chain, the second may decrypt a key.
            if (ownerSig) {
                // Approved (D3): the deadline the owner signed, no reservation, no window clamp. Simulated again
                // because things can change after approval (balance, policy, an ERC-1271 owner's signers), and a
                // reverted tx would publish a signature that still pays until the deadline.
                deadline = ref.p.approvalDeadline!;
                const revert = await simulateApproval(
                    client,
                    toIntent(ref.p, ref.address, deadline),
                    ownerSig,
                );
                if (revert)
                    throw new Error(
                        `executor: payWithApproval would revert: ${revert}`,
                    );
            } else {
                if (ref.p.windowIndex === null)
                    throw new Error(
                        `executor: queued payment ${paymentId} has no windowIndex`,
                    );
                // Signed for the current window (by chain time) and never past it (D5): a tx that lands later reverts
                // Expired instead of counting in the next one. A payment reserved in an ended window moves below.
                const windowEnd = (now / 86_400n + 1n) * 86_400n - 1n;
                // Too close to the end to land in time: wait for the next window. Sent now, it might revert Expired.
                if (windowEnd - now < WINDOW_MARGIN_SECONDS)
                    return defer(windowEnd + 1n - now);
                const ttlEnd = now + BigInt(o.intentTtlSeconds);
                deadline = ttlEnd < windowEnd ? ttlEnd : windowEnd;
                session = await sessionKey(
                    db,
                    client,
                    ref.address,
                    deadline,
                    o.pw,
                );
            }
            await tx
                .select({ id: accounts.id })
                .from(accounts)
                .where(eq(accounts.id, ref.p.accountId))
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
            const [rel] = await tx
                .select()
                .from(relayers)
                .orderBy(asc(relayers.updatedAt))
                .limit(1)
                .for("update", { skipLocked: true });
            if (!rel) return "busy"; // all relayers locked by other workers; nothing written

            const window = now / 86_400n;
            if (!ownerSig && p.windowIndex! > window) return defer(1n); // intake saw a newer block than this pass: next pass
            if (!ownerSig && p.windowIndex! < window) {
                const st = await moveWindow(tx, p, window, now);
                if (st !== "queued") {
                    await done(); // to approval (or rejected): nothing sent, no reservation left
                    return "done";
                }
            }

            const intent = toIntent(p, ref.address, deadline);
            const data = ownerSig
                ? encodeFunctionData({
                      abi: ACCOUNT_ABI,
                      functionName: "payWithApproval",
                      args: [intent, ownerSig],
                  })
                : encodeFunctionData({
                      abi: ACCOUNT_ABI,
                      functionName: "pay",
                      args: [
                          intent,
                          await session!.signTypedData(
                              typedIntent(o.chainId, intent),
                          ),
                      ],
                  });
            const t = {
                to: ref.address,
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
                .set({
                    state: "submitted",
                    signedDeadline: deadline,
                    updatedAt: sql`now()`,
                })
                .where(eq(paymentRequests.id, paymentId));
            await done();
            return raw;
        });
    } catch (e) {
        if (!job) throw e;
        const why = errText(e); // the agent reads it: never errLog here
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
                                await failPayment(
                                    t,
                                    p,
                                    `submit failed: ${why}`,
                                );
                        },
                    );
            }
            await tx
                .update(jobs)
                .set({
                    attempts,
                    status: last ? "failed" : "pending",
                    runAt: sql`now() + make_interval(secs => ${Math.min(2 ** attempts, 300)})`,
                    lastError: why,
                    updatedAt: sql`now()`,
                })
                .where(eq(jobs.id, id));
        });
        throw e; // submitQueued logs it with errLog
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
            log.error(`executor: submit failed: ${errLog(e)}`);
            continue;
        }
        if (c === "empty" || c === "busy") break;
        if (c !== "done") await broadcast(client, [c], log);
    }
    return n;
}

// transferWithAuthorization: well under this on MockUSDC.
const REFUND_GAS = 150_000n;

/**
 * x402 refunds (M7): sends each due x402_refund job's signed EIP-3009 transfer (hot wallet -> account) from a
 * relayer. Nonce assigned and tx recorded in the claim transaction, as for payments; tendRelayers resends and
 * bumps it like any recorded tx. A failed claim is retried with backoff; out of retries the refund simply expires
 * at its valid_before and the x402 sweep frees its payments.
 */
export async function submitRefunds(
    db: Database,
    client: PublicClient,
    o: ExecOpts,
    log: Log,
) {
    const fees = await client.estimateFeesPerGas();
    for (let n = 0; n < 50; n++) {
        let jobId: string | undefined;
        let raw: Hex | null | "empty";
        try {
            raw = await db.transaction(async (tx) => {
                const [job] = await tx
                    .select()
                    .from(jobs)
                    .where(
                        and(
                            eq(jobs.type, X402_REFUND),
                            eq(jobs.status, "pending"),
                            lte(jobs.runAt, sql`now()`),
                        ),
                    )
                    .orderBy(asc(jobs.runAt))
                    .limit(1)
                    .for("update", { skipLocked: true });
                if (!job) return "empty" as const;
                jobId = job.id;
                const done = () =>
                    tx
                        .update(jobs)
                        .set({
                            status: "done",
                            attempts: job.attempts + 1,
                            updatedAt: sql`now()`,
                        })
                        .where(eq(jobs.id, job.id));
                const [r] = await tx
                    .select({ r: x402Refunds, to: accounts.address })
                    .from(x402Refunds)
                    .innerJoin(accounts, eq(accounts.id, x402Refunds.accountId))
                    .where(
                        eq(
                            x402Refunds.id,
                            (job.payload as { refundId: string }).refundId,
                        ),
                    );
                if (r?.r.status !== "open") {
                    await done();
                    return null;
                }
                const [rel] = await tx
                    .select()
                    .from(relayers)
                    .orderBy(asc(relayers.updatedAt))
                    .limit(1)
                    .for("update", { skipLocked: true });
                if (!rel) return "empty" as const; // all relayers busy: next pass
                const {
                    v,
                    r: sr,
                    s: ss,
                    yParity,
                } = parseSignature(r.r.signature as Hex);
                const t = {
                    to: r.r.token,
                    data: encodeFunctionData({
                        abi: USDC_3009_ABI,
                        functionName: "transferWithAuthorization",
                        args: [
                            r.r.hotWallet as Address,
                            r.to as Address,
                            BigInt(r.r.amount),
                            0n,
                            r.r.validBefore,
                            r.r.nonce as Hex,
                            Number(v ?? BigInt(yParity + 27)),
                            sr,
                            ss,
                        ],
                    }),
                    gas: REFUND_GAS,
                    nonce: rel.nextNonce,
                    maxFeePerGas: fees.maxFeePerGas,
                    maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
                };
                const signer = await key(db, rel.address, "relayer", o.pw);
                const { raw, hash } = await signTx(signer, o.chainId, t);
                await tx.insert(relayerTxs).values({
                    relayer: rel.address,
                    ...t,
                    maxFeePerGas: t.maxFeePerGas.toString(),
                    maxPriorityFeePerGas: t.maxPriorityFeePerGas.toString(),
                    hashes: [hash],
                    sentAt: new Date(),
                });
                await tx
                    .update(relayers)
                    .set({
                        nextNonce: rel.nextNonce + 1n,
                        updatedAt: sql`now()`,
                    })
                    .where(eq(relayers.address, rel.address));
                await done();
                return raw;
            });
        } catch (e) {
            log.error(`executor: refund submit failed: ${errLog(e)}`);
            if (jobId)
                await db
                    .update(jobs)
                    .set({
                        attempts: sql`${jobs.attempts} + 1`,
                        status: sql`case when ${jobs.attempts} + 1 >= ${MAX_ATTEMPTS} then 'failed' else 'pending' end`,
                        runAt: sql`now() + make_interval(secs => least(power(2, ${jobs.attempts} + 1), 300))`,
                        lastError: errText(e),
                        updatedAt: sql`now()`,
                    })
                    .where(and(eq(jobs.id, jobId), eq(jobs.status, "pending")));
            continue;
        }
        if (raw === "empty") break;
        if (raw) await broadcast(client, [raw], log);
    }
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

// One executor pass: expire unapproved requests, finish stale `received` ones, register relayers, repair
// in-flight txs, submit.
export async function executeOnce(
    db: Database,
    client: PublicClient,
    o: ExecOpts,
    log: Log,
) {
    await sweepExpired(db); // first: it needs no node
    const block = await client.getBlock({ blockTag: "latest" });
    await sweepReceived(db, block.timestamp, o.receivedGraceMs, o.ai);
    await ensureRelayers(db, client);
    await tendRelayers(db, client, o, log);
    await submitQueued(db, client, o, log);
    await submitRefunds(db, client, o, log);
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
            log.error(`executor: pass failed: ${errLog(e)}`);
        } finally {
            running = false;
        }
    };
    setInterval(() => void tick(), intervalMs).unref();
    void tick();
}
