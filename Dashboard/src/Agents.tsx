import { useQueries, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { Address } from "viem";
import { zeroAddress } from "viem";
import {
    AGENTS_PAGE,
    useAgents,
    useRecipients,
    type AgentAccount,
    type AgentToken,
    type ApiError,
} from "./api.ts";
import {
    CHAIN,
    tokenInfo,
    isAllowedFor,
    ownsAccount,
    readKeyExpiry,
    readPolicy,
    revokeKey,
    setPolicy,
    setRecipientOf,
} from "./chain.ts";
import { formatAmount, plain, short, uint } from "./intent.ts";
import { useOwnerTx, type OwnerTx } from "./ownerTx.ts";
import {
    bestKey,
    byToken,
    capHint,
    fullAddress,
    capText,
    keyState,
    keyWords,
    meter,
    parseCap,
    recipientInput,
} from "./policy.ts";
import { Banner, Chip, Message, Pager, Spinner } from "./ui.tsx";
import type { Wallet } from "./wallet.ts";

const AVATARS = ["bg-info", "bg-warn", "bg-[#c4b5fd]", "bg-[#6b7280]"];
const avatar = (name: string) =>
    AVATARS[[...name].reduce((n, c) => n + c.codePointAt(0)!, 0) % 4];

// Symbol and scale only from the pinned USDC and ETH, never from what the backend or the token says.
const norm = (t: AgentToken): AgentToken => ({
    ...t,
    symbol: tokenInfo(t.token)?.symbol,
    decimals: tokenInfo(t.token)?.decimals,
});
const sortTokens = (ts: AgentToken[]) => ts.map(norm).sort(byToken);

const amountOf = (raw: string | null, t: AgentToken) =>
    raw === null
        ? "—"
        : t.decimals === undefined
          ? `${formatAmount(raw)} units`
          : formatAmount(raw, t.decimals);
const unit = (t: AgentToken) => plain(t.symbol ?? "units").slice(0, 12);
const input =
    "h-11 w-full min-w-0 rounded-xl border border-control bg-bg px-3 text-base text-ink tabular-nums aria-invalid:border-danger";

/** The card's session key chip, from the key with the latest expiry. */
function KeyChip({ a, now }: { a: AgentAccount; now: bigint }) {
    if (!a.session_keys) return <Chip tone="neutral">Unknown</Chip>;
    const best = bestKey(a.session_keys, now);
    return best ? (
        <Chip tone={best.tone}>
            {best.active && <span className="sr-only">Session key </span>}
            {best.text}
        </Chip>
    ) : (
        <Chip tone="neutral">No key</Chip>
    );
}

export function Card({
    a,
    on,
    pick,
    now,
    dup,
}: {
    a: AgentAccount;
    on: boolean;
    pick: () => void;
    now: bigint;
    dup?: boolean;
}) {
    const name = plain(a.agent);
    const t = sortTokens(a.tokens)[0];
    const cap = t && uint(t.max_per_window);
    const per = t && uint(t.max_per_payment);
    const spent = t?.spent_in_window == null ? null : uint(t.spent_in_window);
    const pct = t && cap !== null ? meter(spent, cap) : null;
    return (
        <button
            aria-pressed={on}
            onClick={pick}
            className={`flex min-w-0 cursor-pointer flex-col gap-3.5 rounded-[20px] border p-4.5 text-left transition duration-160 ease-in-out ${on ? "border-strong bg-raised" : "border-line bg-card hover:bg-hover"}`}
        >
            <span className="flex w-full items-center gap-2.5">
                <span
                    aria-hidden="true"
                    className={`grid size-9 shrink-0 place-items-center rounded-[10px] font-bold text-bg ${avatar(name)}`}
                >
                    {[...name][0]?.toUpperCase()}
                </span>
                <span className="min-w-0 flex-1 truncate font-semibold">
                    {name}
                    {dup && (
                        <span className="ml-1.5 font-mono text-xs font-normal text-muted">
                            {a.address.slice(-4)}
                        </span>
                    )}
                </span>
                <KeyChip a={a} now={now} />
            </span>
            {t ? (
                <>
                    <span className="text-[26px] font-bold tracking-[-0.02em] wrap-anywhere tabular-nums">
                        {amountOf(t.balance, t)}{" "}
                        <span className="text-[13px] font-medium tracking-normal text-muted">
                            {unit(t)}
                        </span>
                    </span>
                    <span className="w-full">
                        <span className="flex justify-between gap-2 text-xs text-muted tabular-nums">
                            <span className="min-w-0 wrap-anywhere">
                                {cap === 0n && per === 0n
                                    ? "Every payment needs approval"
                                    : `Today ${amountOf(t.spent_in_window, t)} / ${amountOf(t.max_per_window, t)}`}
                            </span>
                            <span className="shrink-0">
                                {amountOf(t.max_per_payment, t)}/tx
                            </span>
                        </span>
                        {pct !== null && (
                            <span
                                role="meter"
                                aria-label="Daily limit used"
                                aria-valuenow={pct}
                                aria-valuemin={0}
                                aria-valuemax={100}
                                className="mt-1.5 block h-1.5 overflow-hidden rounded-full bg-line"
                            >
                                <span
                                    className={`block h-full rounded-full transition-[width] duration-400 ease-in-out ${pct >= 80 ? "bg-warn" : "bg-info"}`}
                                    style={{ width: pct + "%" }}
                                />
                            </span>
                        )}
                    </span>
                </>
            ) : (
                <span className="text-muted">No policy yet</span>
            )}
        </button>
    );
}

// One line under a control: where its transaction is. Mounted always, so screen readers hear each change.
function Status({
    tx,
    scope,
    own,
}: {
    tx: OwnerTx;
    scope: (s: string) => boolean;
    own?: string;
}) {
    const s = tx.step && scope(tx.step.scope) ? tx.step : undefined;
    return (
        <p role="status" className="min-h-5 text-[13px]" data-for={own}>
            {s?.step === "wallet" ? (
                <span className="flex items-center gap-2 text-info">
                    <Spinner /> Waiting for wallet{"…"}
                </span>
            ) : s?.step === "pending" ? (
                <span className="flex flex-wrap gap-x-2 text-info">
                    Pending <span className="font-mono">{short(s.hash!)}</span>
                </span>
            ) : s?.step === "saved" ? (
                <span className="font-semibold text-ok">{s.text}</span>
            ) : s?.step === "unknown" ? (
                <span className="text-warn">
                    Sent, not confirmed yet{" "}
                    <span className="font-mono">{short(s.hash!)}</span>
                </span>
            ) : null}
        </p>
    );
}
function Failed({
    tx,
    scope,
    onRetry,
}: {
    tx: OwnerTx;
    scope: (s: string) => boolean;
    // The policy form retries with what is typed now, not with what the failed try had.
    onRetry?: () => void;
}) {
    const s = tx.step;
    if (!s || !scope(s.scope) || (s.step !== "failed" && s.step !== "unknown"))
        return null;
    return s.step === "failed" ? (
        <Banner
            tone="danger"
            action={
                <button
                    className="btn btn-ghost my-1"
                    onClick={onRetry ?? tx.retry}
                >
                    Retry
                </button>
            }
        >
            {s.text}
        </Banner>
    ) : (
        <button className="btn btn-ghost" onClick={tx.recheck}>
            Check again
        </button>
    );
}

export function Token({
    a,
    t: raw,
    active = true,
    wallet,
    owner,
    tx,
    recipients,
    added,
    remember,
    resetIn,
}: {
    a: AgentAccount;
    t: AgentToken;
    active?: boolean; // the Agents view is shown: only then do the reads run
    wallet?: Wallet;
    owner: boolean;
    tx: OwnerTx;
    recipients: string[];
    added: Set<string>;
    remember: (key: string) => void;
    resetIn: number | null;
}) {
    const t = norm(raw);
    const account = a.address as Address;
    const token = t.token as Address;
    const ready = !!wallet && wallet.chainId === CHAIN.id && owner;
    const mirrorCaps = {
        per: uint(t.max_per_payment),
        window: uint(t.max_per_window),
    };

    // What the chain says now, through the wallet. Editing needs it to match the backend's own token info.
    const chain = useQuery({
        queryKey: ["policy", account, token, wallet?.address],
        queryFn: () => readPolicy(wallet!.provider, account, token),
        enabled: ready && active,
        refetchInterval: 5_000,
    });
    const c = chain.isError ? undefined : chain.data;
    const known = t.decimals !== undefined && t.symbol !== undefined;
    const sameToken =
        !!c && known && c.symbol === t.symbol && c.decimals === t.decimals;
    const decimals = t.decimals ?? 0;
    const cur = sameToken ? c.caps : undefined;
    const shown = (v: bigint | null) =>
        v === null ? "" : capText(v, decimals);

    const [form, setForm] = useState<{ per?: string; window?: string }>({});
    const per = form.per ?? shown(cur?.maxPerPayment ?? mirrorCaps.per);
    const win = form.window ?? shown(cur?.maxPerWindow ?? mirrorCaps.window);
    const wantPer = known ? parseCap(per, decimals) : null;
    const wantWin = known ? parseCap(win, decimals) : null;
    const changed =
        !!cur &&
        (wantPer !== cur.maxPerPayment || wantWin !== cur.maxPerWindow);
    const valid = wantPer !== null && wantWin !== null;
    const scopeP = `policy:${account}:${token}`;
    const mine = (s: string) => s === scopeP;

    const save = () => {
        if (!wallet || !valid || !changed || tx.busy) return;
        void tx.run(
            scopeP,
            async () => {
                // Read again right before sending: the wallet or the chain may have moved since the page showed it.
                const now = await readPolicy(wallet.provider, account, token);
                if (
                    now.owner !== wallet.address.toLowerCase() ||
                    now.symbol !== t.symbol ||
                    now.decimals !== t.decimals
                )
                    throw new Error("Not as shown");
                return setPolicy(
                    wallet.provider,
                    wallet.address,
                    account,
                    token,
                    {
                        allowed: now.caps.allowed,
                        maxPerPayment: wantPer!,
                        maxPerWindow: wantWin!,
                    },
                );
            },
            async () => {
                const now = await readPolicy(wallet.provider, account, token);
                return (
                    now.caps.maxPerPayment === wantPer &&
                    now.caps.maxPerWindow === wantWin
                );
            },
            "Saved",
        );
    };

    // Allowlist: the backend's list, each entry asked of the chain again before it counts as live.
    const rows = [
        ...new Set([
            ...recipients,
            ...[...added]
                .filter((k) => k.startsWith(token + ":"))
                .map((k) => k.slice(token.length + 1)),
        ]),
    ];
    const live = useQueries({
        queries: rows.map((r) => ({
            queryKey: ["allowed", account, token, r, wallet?.address],
            queryFn: () =>
                isAllowedFor(wallet!.provider, account, token, r as Address),
            enabled: ready && active,
            refetchInterval: 5_000,
        })),
    });
    const entries = rows.filter(
        (_, i) =>
            !ready || live[i].isPending || live[i].isError || live[i].data,
    );
    const [text, setText] = useState("");
    const [bad, setBad] = useState("");
    const box = useRef<HTMLInputElement>(null);
    const prefixA = `allow:${account}:${token}:`;
    const scopeA = (s: string) => s.startsWith(prefixA);
    const flip = (recipient: Address, allowed: boolean) => {
        if (!wallet || tx.busy || !ready) return;
        void tx.run(
            prefixA + recipient,
            () =>
                setRecipientOf(
                    wallet.provider,
                    wallet.address,
                    account,
                    token,
                    recipient,
                    allowed,
                ),
            async () =>
                (await isAllowedFor(
                    wallet.provider,
                    account,
                    token,
                    recipient,
                )) === allowed,
            allowed ? "Added to the allowlist" : "Removed from the allowlist",
        );
    };
    const add = () => {
        const r = recipientInput(text);
        if (!r) return setBad("Not a valid address");
        if (entries.includes(r)) return setBad("Already on the allowlist");
        setBad("");
        flip(r, true);
    };
    // The saved limits are the chain's now: the inputs show them again.
    useEffect(() => {
        if (tx.step?.step === "saved" && mine(tx.step.scope)) setForm({});
    }, [tx.step?.step === "saved" ? tx.step.scope : ""]);
    // After a finished change, the focused button may be gone: keep the keyboard on the page.
    useEffect(() => {
        const s = tx.step;
        if (s?.step !== "saved" || !scopeA(s.scope)) return;
        const r = s.scope.slice(prefixA.length);
        if (s.text?.startsWith("Added")) {
            remember(`${token}:${r}`);
            setText("");
        }
        if (!document.activeElement || document.activeElement === document.body)
            box.current?.focus();
    }, [tx.step?.step === "saved" ? tx.step.scope : ""]);

    const base = plain(t.symbol ?? "units");
    return (
        <section
            aria-label={`${base} ${token === zeroAddress ? "" : fullAddress(token)}`}
            className="flex flex-col gap-3"
        >
            <h3 className="flex flex-wrap items-center gap-x-2 text-sm font-bold">
                {unit(t)}
                {token !== zeroAddress && (
                    <span className="font-mono text-xs font-normal wrap-anywhere text-muted">
                        {fullAddress(token)}
                    </span>
                )}
                {(c ? !c.caps.allowed : !t.allowed) && (
                    <Chip tone="neutral">Not allowed</Chip>
                )}
            </h3>
            {!known ? (
                <p className="text-[13px] text-muted">
                    Unknown token: its limits can't be checked here.
                </p>
            ) : (
                <div>
                    <div className="grid grid-cols-2 gap-2.5">
                        {(
                            [
                                [
                                    "Per tx",
                                    per,
                                    (v: string) =>
                                        setForm((f) => ({ ...f, per: v })),
                                    wantPer,
                                ],
                                [
                                    "Per 24h",
                                    win,
                                    (v: string) =>
                                        setForm((f) => ({ ...f, window: v })),
                                    wantWin,
                                ],
                            ] as const
                        ).map(([label, value, set, parsed]) => (
                            <label
                                key={label}
                                className="flex min-w-0 flex-col gap-1.5 text-xs text-muted"
                            >
                                {label}
                                <input
                                    className={input}
                                    value={value}
                                    inputMode="decimal"
                                    autoComplete="off"
                                    spellCheck={false}
                                    disabled={!ready || !sameToken}
                                    aria-invalid={parsed === null}
                                    aria-describedby={`${scopeP}-hint`}
                                    onChange={(e) => set(e.target.value)}
                                />
                            </label>
                        ))}
                    </div>
                    <p
                        id={`${scopeP}-hint`}
                        className="mt-2 text-xs text-muted tabular-nums"
                    >
                        {capHint(wantPer, wantWin, decimals, resetIn)}
                    </p>
                    <div className="mt-3 flex flex-col gap-2">
                        <button
                            className="btn btn-primary w-full"
                            aria-disabled={
                                !valid ||
                                !changed ||
                                tx.busy ||
                                !ready ||
                                !sameToken
                            }
                            onClick={save}
                        >
                            Save in wallet
                        </button>
                        <Status tx={tx} scope={mine} />
                        <Failed tx={tx} scope={mine} onRetry={save} />
                    </div>
                </div>
            )}

            <div>
                <h4 className="mb-2 text-xs font-semibold text-muted">
                    Allowlist
                </h4>
                <ul className="flex flex-col gap-1">
                    {entries.map((r) => {
                        const i = rows.indexOf(r);
                        return (
                            <li
                                key={r}
                                className="flex items-center gap-2.5 rounded-xl py-0.5 pr-0.5 pl-3 transition duration-160 ease-in-out hover:bg-hover"
                            >
                                <span
                                    className="min-w-0 flex-1 font-mono text-xs wrap-anywhere"
                                    title={r}
                                >
                                    {r}
                                </span>
                                <button
                                    className="btn border-transparent bg-transparent px-0 text-lg text-muted hover:text-ink"
                                    aria-label={`Remove ${short(r)}`}
                                    aria-disabled={
                                        !ready || tx.busy || live[i]?.isPending
                                    }
                                    onClick={() => flip(r as Address, false)}
                                >
                                    {"×"}
                                </button>
                            </li>
                        );
                    })}
                </ul>
                {!entries.length && (
                    <p className="text-[13px] text-muted">
                        Empty: all payments need approval
                    </p>
                )}
                <div className="mt-2 flex gap-2">
                    <label className="min-w-0 flex-1">
                        <span className="sr-only">
                            Add address to the {base} allowlist
                        </span>
                        <input
                            ref={box}
                            className={`${input} font-mono`}
                            value={text}
                            placeholder={"0x… address"}
                            autoComplete="off"
                            spellCheck={false}
                            disabled={!ready}
                            aria-invalid={!!bad}
                            aria-describedby={`${scopeP}-add`}
                            onChange={(e) => {
                                setText(e.target.value);
                                setBad("");
                            }}
                            onKeyDown={(e) => e.key === "Enter" && add()}
                        />
                    </label>
                    <button
                        className="btn btn-ghost"
                        aria-disabled={!ready || tx.busy || !text.trim()}
                        onClick={add}
                    >
                        Add
                    </button>
                </div>
                <p
                    id={`${scopeP}-add`}
                    role={bad ? "alert" : undefined}
                    className="mt-1 min-h-5 text-[13px] text-danger"
                >
                    {bad}
                </p>
                <Status tx={tx} scope={scopeA} />
                <Failed tx={tx} scope={scopeA} />
            </div>
        </section>
    );
}

export function Keys({
    a,
    active = true,
    wallet,
    owner,
    tx,
    now,
}: {
    a: AgentAccount;
    active?: boolean;
    wallet?: Wallet;
    owner: boolean;
    tx: OwnerTx;
    now: bigint;
}) {
    const account = a.address as Address;
    const ready = !!wallet && wallet.chainId === CHAIN.id && owner;
    const [asking, setAsking] = useState<string>();
    const keys = a.session_keys ?? [];
    // Through the wallet the expiry is the chain's own answer; 0 means no key.
    const live = useQueries({
        queries: keys.map((k) => ({
            queryKey: ["key", account, k.key, wallet?.address],
            queryFn: () =>
                readKeyExpiry(wallet!.provider, account, k.key as Address),
            enabled: ready && active,
            refetchInterval: 5_000,
        })),
    });
    const shownKeys = keys
        .map((k, i) => ({
            key: k.key,
            expiry: live[i].data ?? BigInt(k.expiry),
        }))
        .filter((k) => k.expiry > 0n);
    const prefixK = `revoke:${account}:`;
    const scope = (s: string) => s.startsWith(prefixK);
    const revoke = (key: string) => {
        setAsking(undefined);
        if (!wallet) return;
        void tx.run(
            prefixK + key,
            async () => {
                if (
                    (await readKeyExpiry(
                        wallet.provider,
                        account,
                        key as Address,
                    )) === 0n
                )
                    throw new Error("No such key");
                return revokeKey(
                    wallet.provider,
                    wallet.address,
                    account,
                    key as Address,
                );
            },
            async () =>
                (await readKeyExpiry(
                    wallet.provider,
                    account,
                    key as Address,
                )) === 0n,
            "Revoked",
        );
    };
    return (
        <section aria-labelledby="sk">
            <h3 id="sk" className="mb-2 text-xs font-semibold text-muted">
                Session key
            </h3>
            {a.session_keys === null ? (
                <p className="text-[13px] text-warn">
                    Can't read the keys. Node offline?
                </p>
            ) : !shownKeys.length ? (
                <p className="text-[13px] text-muted">No active key</p>
            ) : (
                <ul className="flex flex-col gap-2">
                    {shownKeys.map((k) => {
                        const st = keyState(k.expiry, now);
                        return (
                            <li key={k.key}>
                                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                                    <span className="min-w-0 flex-1">
                                        <span
                                            className="font-mono text-[13px]"
                                            title={k.key}
                                        >
                                            {short(k.key)}
                                        </span>{" "}
                                        <span className="text-[13px] text-muted">
                                            {"·"} {keyWords(st)}
                                        </span>
                                    </span>
                                    <button
                                        className="btn btn-danger"
                                        aria-disabled={!ready || tx.busy}
                                        onClick={() =>
                                            ready &&
                                            !tx.busy &&
                                            setAsking(k.key)
                                        }
                                    >
                                        Revoke
                                        <span className="sr-only">
                                            {" "}
                                            key {short(k.key)}
                                        </span>
                                    </button>
                                </div>
                                {asking === k.key && (
                                    <div
                                        role="alertdialog"
                                        aria-label="Confirm revoke"
                                        onKeyDown={(e) =>
                                            e.key === "Escape" &&
                                            setAsking(undefined)
                                        }
                                        className="mt-2.5 flex flex-wrap items-center gap-2 rounded-xl bg-danger-bg py-1.5 pr-1.5 pl-3.5"
                                    >
                                        <span className="min-w-0 flex-1 font-semibold text-danger wrap-anywhere">
                                            Revoke key {k.key}?
                                        </span>
                                        <button
                                            className="btn btn-ghost"
                                            autoFocus
                                            onClick={() => setAsking(undefined)}
                                        >
                                            Cancel
                                        </button>
                                        <button
                                            className="btn btn-solid-danger"
                                            onClick={() => revoke(k.key)}
                                        >
                                            Revoke
                                        </button>
                                    </div>
                                )}
                            </li>
                        );
                    })}
                </ul>
            )}
            <div className="mt-2 flex flex-col gap-2">
                <Status tx={tx} scope={scope} />
                <Failed tx={tx} scope={scope} />
            </div>
        </section>
    );
}

export function Panel({
    a,
    active = true,
    wallet,
    tx,
    now,
    resetIn,
}: {
    a: AgentAccount;
    active?: boolean; // this view is shown: hidden, it makes no wallet or backend call
    wallet?: Wallet;
    tx: OwnerTx;
    now: bigint;
    resetIn: number | null;
}) {
    const rightChain = !!wallet && wallet.chainId === CHAIN.id;
    const owns = useQuery({
        queryKey: ["owns", a.address, wallet?.address],
        queryFn: () =>
            ownsAccount(
                wallet!.provider,
                wallet!.address,
                a.address as Address,
            ),
        enabled: rightChain && active,
        refetchInterval: 5_000,
    });
    const owner = !!owns.data;
    const recs = useRecipients(a.address, active);
    const [added, setAdded] = useState<Set<string>>(new Set());
    const banner = !wallet
        ? "Connect the owner wallet to change limits"
        : !rightChain
          ? `Switch wallet to ${CHAIN.name}`
          : owns.isError
            ? "Can't read the account through the wallet"
            : owns.data === false
              ? "This wallet is not the owner"
              : null;
    return (
        <aside
            aria-labelledby="panel-name"
            className="card flex min-w-0 max-w-105 flex-[1_1_300px] flex-col gap-5.5 p-6"
        >
            <div>
                <h2 id="panel-name" className="text-xl font-bold wrap-anywhere">
                    {plain(a.agent)}
                </h2>
                <p className="mt-0.5 font-mono text-xs text-muted wrap-anywhere">
                    {a.address}
                </p>
            </div>
            {banner && <Banner tone="warn">{banner}</Banner>}
            {a.tokens.length ? (
                sortTokens(a.tokens).map((t) => (
                    <Token
                        key={t.token}
                        a={a}
                        t={t}
                        active={active}
                        wallet={wallet}
                        owner={owner}
                        tx={tx}
                        recipients={(recs.data?.recipients ?? [])
                            .filter((r) => r.token === t.token)
                            .map((r) => r.recipient)}
                        added={added}
                        remember={(k) => setAdded((s) => new Set(s).add(k))}
                        resetIn={resetIn}
                    />
                ))
            ) : (
                <p className="text-[13px] text-muted">
                    No policy set for any token yet.
                </p>
            )}
            {recs.isError && (
                <p role="alert" className="text-[13px] text-danger">
                    Can't load the allowlist.
                </p>
            )}
            <Keys
                a={a}
                active={active}
                wallet={wallet}
                owner={owner}
                tx={tx}
                now={now}
            />
            <p className="text-xs text-muted">
                Changes are owner transactions.
            </p>
        </aside>
    );
}

export function Agents({
    wallet,
    active,
}: {
    wallet?: Wallet;
    active: boolean; // this view is the one shown: only then does it ask the backend
}) {
    // Here, not in the panel: it must outlive a switch of card, and the page keeps this view mounted.
    const tx = useOwnerTx(wallet);
    const [page, setPage] = useState(0);
    const [picked, setPicked] = useState<string>();
    const list = useAgents(page, active);
    const d = list.data;
    const sel = d?.accounts.find((a) => a.id === picked) ?? d?.accounts[0];
    // The chain's clock, kept running between answers.
    const elapsed = d
        ? Math.floor((Date.now() - list.dataUpdatedAt) / 1000)
        : 0;
    const now = d?.chain_time ? BigInt(d.chain_time) + BigInt(elapsed) : 0n;
    const resetIn =
        d?.window_resets_at && d.chain_time
            ? Number(BigInt(d.window_resets_at) - now)
            : null;
    useEffect(() => {
        if (d && page > 0 && page * AGENTS_PAGE >= d.total) setPage(0);
    }, [d?.total]);

    return (
        <>
            <h1
                id="view-agents"
                tabIndex={-1}
                className="mb-5 text-[28px] font-bold tracking-[-0.02em] outline-none"
            >
                Agents
            </h1>
            {list.isPending ? (
                <div
                    className="flex flex-wrap items-start gap-5"
                    aria-busy="true"
                >
                    <div className="grid min-w-0 flex-[999_1_520px] grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-3">
                        {[0, 1, 2].map((i) => (
                            <div
                                key={i}
                                className="card flex h-36 flex-col gap-3 p-4.5"
                            >
                                <div className="skeleton h-9 w-2/3" />
                                <div className="skeleton h-6 w-1/2" />
                                <div className="skeleton mt-auto h-2" />
                            </div>
                        ))}
                    </div>
                </div>
            ) : list.isError && !d ? (
                <Message
                    tone="danger"
                    title={
                        (list.error as ApiError).code === "offline"
                            ? "Backend offline"
                            : "Backend error"
                    }
                    retry={() => void list.refetch()}
                />
            ) : d && !d.accounts.length ? (
                <Message tone="ok" title="No agents yet" />
            ) : (
                d &&
                sel && (
                    <>
                        {list.isError && (
                            <p role="alert" className="mb-3 text-danger">
                                Backend offline. Showing the last answer.
                            </p>
                        )}
                        <div className="flex flex-wrap items-start gap-5">
                            <div className="min-w-0 flex-[999_1_520px]">
                                <section
                                    aria-label="Agents"
                                    className="grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-3"
                                >
                                    {d.accounts.map((a) => (
                                        <Card
                                            key={a.id}
                                            a={a}
                                            on={a.id === sel.id}
                                            pick={() => setPicked(a.id)}
                                            now={now}
                                            dup={d.accounts.some(
                                                (b) =>
                                                    b.id !== a.id &&
                                                    b.agent === a.agent,
                                            )}
                                        />
                                    ))}
                                </section>
                                <Pager
                                    page={page}
                                    size={AGENTS_PAGE}
                                    shown={d.accounts.length}
                                    total={d.total}
                                    go={setPage}
                                />
                            </div>
                            <Panel
                                key={sel.id}
                                a={sel}
                                active={active}
                                wallet={wallet}
                                tx={tx}
                                now={now}
                                resetIn={resetIn}
                            />
                        </div>
                    </>
                )
            )}
        </>
    );
}
