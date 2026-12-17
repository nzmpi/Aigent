import { useEffect, useRef, useState } from "react";
import { Agents } from "./Agents.tsx";
import { Payments } from "./Payments.tsx";
import { useView, VIEWS } from "./route.ts";
import type { EIP1193Provider } from "viem";
import { ApiError, useApproval, useApprovals, type Row } from "./api.ts";
import { CHAIN, tokenInfo, USDC } from "./chain.ts";
import { briefAmount, plain, short } from "./intent.ts";
import { progress } from "./judge.ts";
import type { Tx } from "./Allowlist.tsx";
import { PaymentCard, type Action } from "./PaymentCard.tsx";
import {
    Banner,
    clock,
    Dot,
    Message,
    timeColor,
    UsdcBanner,
    useSecondsLeft,
} from "./ui.tsx";
import { usePayment } from "./usePayment.ts";
import { useWallet } from "./wallet.ts";

const AVATARS = ["bg-info", "bg-warn", "bg-[#c4b5fd]", "bg-[#6b7280]"];
const avatar = (name: string) =>
    AVATARS[[...name].reduce((n, c) => n + c.codePointAt(0)!, 0) % 4];
// Name and scale only from the pinned USDC and ETH, never from the backend.
const rowAmount = (r: Row) =>
    `${briefAmount(r.amount, tokenInfo(r.token)?.decimals)} ${tokenInfo(r.token)?.symbol ?? "units"}`;

function QueueItem({
    r,
    current,
    pick,
}: {
    r: Row;
    current: boolean;
    pick: () => void;
}) {
    const left = useSecondsLeft(r.expires_at);
    const agent = plain(r.agent);
    return (
        <button
            aria-current={current}
            onClick={pick}
            className={`flex w-full cursor-pointer items-center gap-3 rounded-2xl border p-3.5 text-left transition duration-160 ease-in-out ${current ? "border-strong bg-raised" : "border-transparent hover:bg-hover"}`}
        >
            <span
                aria-hidden="true"
                className={`grid size-9 shrink-0 place-items-center rounded-xl font-bold text-bg ${avatar(agent)}`}
            >
                {[...agent][0]?.toUpperCase()}
            </span>
            <span className="min-w-0 flex-1">
                <span className="block truncate font-semibold">{agent}</span>
                <span className="block text-[13px] wrap-anywhere text-muted tabular-nums">
                    {rowAmount(r)}
                </span>
            </span>
            <span
                className={`text-[13px] font-semibold tabular-nums ${timeColor(left)}`}
            >
                {left ? clock(left) : "Expired"}
            </span>
        </button>
    );
}

const Loading = () => (
    <div className="flex flex-wrap items-start gap-5" aria-busy="true">
        <div className="flex min-w-0 flex-[1_1_280px] flex-col gap-2 min-[900px]:max-w-85">
            {["w-1/2", "w-2/5", "w-3/5"].map((w) => (
                <div key={w} className="flex items-center gap-3 p-3.5">
                    <div className="skeleton size-9" />
                    <div className="flex flex-1 flex-col gap-1.5">
                        <div className={`skeleton h-3 ${w}`} />
                        <div className="skeleton h-2.5 w-1/3" />
                    </div>
                </div>
            ))}
        </div>
        <CardLoading />
    </div>
);
const CardLoading = () => (
    <div
        className="card flex min-h-90 min-w-0 flex-[999_1_520px] flex-col gap-4 p-7"
        aria-busy="true"
    >
        <div className="skeleton h-3 w-24" />
        <div className="skeleton h-11 w-56 max-w-full" />
        <div className="skeleton mt-4 h-4 w-3/4" />
        <div className="skeleton h-4 w-1/2" />
        <div className="skeleton mt-auto h-11" />
    </div>
);

// A payment approved here reached its end, maybe while another one is open.
function Toast({ id, close }: { id: string; close: () => void }) {
    const d = useApproval(id).data;
    const confirmed = d?.state === "confirmed";
    useEffect(() => {
        if (d?.state === "failed") close();
        if (!confirmed) return;
        const t = setTimeout(close, 6_000);
        return () => clearTimeout(t);
    }, [d?.state]);
    if (!d || !confirmed) return null;
    return (
        <div className="pointer-events-auto flex w-90 max-w-full items-center gap-3 rounded-2xl border border-control bg-raised py-1.5 pr-1.5 pl-4 shadow-[0_12px_32px_rgb(0_0_0/.4)]">
            <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                strokeWidth="2.6"
                className="shrink-0 stroke-ok"
                aria-hidden="true"
            >
                <path d="M5 12l5 5 9-10" />
            </svg>
            <p className="min-w-0 flex-1 wrap-anywhere">
                Confirmed · {rowAmount(d)}
            </p>
            <button
                className="btn px-0 text-lg text-muted"
                aria-label="Dismiss"
                onClick={close}
            >
                ×
            </button>
        </div>
    );
}

export default function App() {
    const { found, wallet, connect, disconnect } = useWallet();
    const view = useView();
    // A new view starts at its title, for the keyboard and screen readers. Not on the first load.
    const first = useRef(true);
    useEffect(() => {
        document.title = `${view[0].toUpperCase() + view.slice(1)} \u00b7 Aigent`;
        if (first.current) return void (first.current = false);
        document.getElementById("view-" + view)?.focus();
    }, [view]);
    const [walletError, setWalletError] = useState(false);
    const list = useApprovals();
    const queue = list.data ?? [];

    // The open payment stays open after its decision, when it has left the queue.
    const [picked, setPicked] = useState<string>();
    const id = picked ?? queue[0]?.id;
    useEffect(() => {
        if (!picked && id) setPicked(id);
    }, [picked, id]);

    const [actions, setActions] = useState<Record<string, Action>>({});
    const [toasts, setToasts] = useState<string[]>([]);
    const [txs, setTxs] = useState<Record<string, Tx>>({});
    // One wallet or backend call at a time. The ref stops a second click at once, the state shows it.
    const lock = useRef(false);
    const [busy, setBusy] = useState(false);
    async function once(f: () => Promise<void>) {
        if (lock.current) return;
        lock.current = true;
        setBusy(true);
        try {
            await f();
        } finally {
            lock.current = false;
            setBusy(false);
        }
    }
    const act = (id: string) => (a: Action) => {
        setActions((all) => ({ ...all, [id]: a }));
        if (a.mine) setToasts((t) => [...new Set([...t, id])]);
    };

    const p = usePayment(
        queue.find((r) => r.id === id),
        id,
        wallet,
    );
    const d = p.query.data;

    const join = (w: EIP1193Provider) => {
        setWalletError(false);
        connect(w).catch(() => setWalletError(true));
    };
    const wrongChain = wallet && wallet.chainId !== CHAIN.id;
    const banner = !found.length
        ? "Install a browser wallet"
        : walletError
          ? "Wallet not connected"
          : !wallet
            ? "Connect the owner wallet to approve"
            : wrongChain
              ? `Switch wallet to ${CHAIN.name}`
              : p.notOwner
                ? "This wallet is not the owner"
                : null;

    // Stacked layout: the card is below the queue, so go there once it is loaded.
    const jump = useRef(false);
    useEffect(() => {
        if (!jump.current || !d) return;
        jump.current = false;
        document.getElementById("amount")?.focus();
    });
    function pick(id: string) {
        // The owner has seen a finished allowlist result: the next payment does not repeat it.
        if (entry && /saved|failed/.test(txs[entry]?.step ?? ""))
            setTxs(({ [entry]: _, ...rest }) => rest);
        setPicked(id);
        jump.current = matchMedia("(max-width: 899px)").matches;
    }

    const entry =
        p.intent && p.intent.account + p.intent.token + p.intent.recipient;
    const state = d && progress(d, actions[d.id]?.mine);
    return (
        <>
            <header className="sticky top-0 z-10 border-b border-raised bg-bg/80 backdrop-blur-md">
                <div className="mx-auto flex max-w-310 flex-wrap items-center gap-x-6 gap-y-3 px-4 py-3 sm:px-6">
                    <div className="flex items-center gap-2.5">
                        <svg width="26" height="26" aria-hidden="true">
                            <rect
                                width="26"
                                height="26"
                                rx="8"
                                className="fill-ink"
                            />
                            <path
                                d="M7.5 18 13 7.5 18.5 18M9.8 14h6.4"
                                className="stroke-bg"
                                strokeWidth="2.2"
                                fill="none"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                            />
                        </svg>
                        <span className="text-base font-bold tracking-[-0.01em]">
                            Aigent
                        </span>
                    </div>
                    <nav aria-label="Main" className="flex flex-wrap gap-1">
                        {VIEWS.map((v) => (
                            <a
                                key={v}
                                href={"#/" + v}
                                aria-current={v === view ? "page" : undefined}
                                className={`inline-flex min-h-11 items-center gap-2 rounded-[10px] px-3.5 font-medium capitalize transition duration-160 ease-in-out ${v === view ? "bg-raised text-ink" : "text-muted hover:text-ink"}`}
                            >
                                {v}
                                {v === "approvals" &&
                                    queue.length > 0 &&
                                    !list.isError && (
                                        <span className="rounded-full bg-warn px-2 text-[11px] font-bold text-[#1a1205] tabular-nums">
                                            {queue.length}
                                            <span className="sr-only">
                                                {" "}
                                                waiting
                                            </span>
                                        </span>
                                    )}
                            </a>
                        ))}
                    </nav>
                    <div className="ml-auto flex flex-wrap items-center gap-2">
                        <span className="chip border border-line bg-card px-3 py-1.5 text-muted">
                            <Dot
                                className={
                                    !wallet
                                        ? "bg-muted"
                                        : wrongChain
                                          ? "bg-danger"
                                          : "bg-ok"
                                }
                            />
                            {CHAIN.name}
                        </span>
                        {wallet ? (
                            <button
                                className="btn btn-ghost px-3"
                                aria-label={`Wallet ${short(wallet.address)}${p.isOwner ? ", owner" : p.notOwner ? ", not the owner" : ""}. Disconnect`}
                                title="Disconnect"
                                onClick={disconnect}
                            >
                                <Dot
                                    className={
                                        p.isOwner
                                            ? "bg-ok"
                                            : wrongChain || p.notOwner
                                              ? "bg-danger"
                                              : "bg-muted"
                                    }
                                />
                                <span className="font-mono text-[13px] font-normal">
                                    {short(wallet.address)}
                                </span>
                            </button>
                        ) : found.length ? (
                            found.map((w, i) => (
                                <button
                                    key={i}
                                    className="btn btn-primary px-3.5"
                                    onClick={() => join(w.provider)}
                                >
                                    Connect{" "}
                                    {found.length > 1
                                        ? plain(w.name).slice(0, 20)
                                        : "wallet"}
                                </button>
                            ))
                        ) : (
                            <button className="btn btn-primary px-3.5" disabled>
                                Connect wallet
                            </button>
                        )}
                    </div>
                </div>
            </header>

            <main className="mx-auto max-w-310 px-4 pt-7 pb-12 sm:px-6">
                {/* Stays mounted when hidden: what the owner started here goes on while another view is open. */}
                <UsdcBanner problem={USDC.problem} />
                <div hidden={view !== "approvals"}>
                    {banner && (
                        <div className="mb-5">
                            <Banner tone="warn">{banner}</Banner>
                        </div>
                    )}
                    <h1
                        id="view-approvals"
                        tabIndex={-1}
                        className="mb-5 flex items-center gap-3 text-[28px] font-bold tracking-[-0.02em] outline-none"
                    >
                        Approvals
                        {queue.length > 0 && !list.isError && (
                            <span className="rounded-full bg-warn px-2.5 py-0.5 text-sm tracking-normal text-[#1a1205] tabular-nums">
                                {queue.length}
                                <span className="sr-only"> waiting</span>
                            </span>
                        )}
                    </h1>

                    {list.isPending ? (
                        <Loading />
                    ) : list.isError ? (
                        <Message
                            tone="danger"
                            title={
                                (list.error as ApiError).code === "offline"
                                    ? "Backend offline"
                                    : "Backend error"
                            }
                            retry={() => void list.refetch()}
                        />
                    ) : !id ? (
                        <Message tone="ok" title="All clear" />
                    ) : (
                        <div className="flex flex-wrap items-start gap-5">
                            <section
                                aria-label="Queue"
                                className="flex min-w-0 flex-[1_1_280px] flex-col gap-2 min-[900px]:max-w-85"
                            >
                                {queue.map((r) => (
                                    <QueueItem
                                        key={r.id}
                                        r={r}
                                        current={r.id === id}
                                        pick={() => pick(r.id)}
                                    />
                                ))}
                                {!queue.length && (
                                    <Message tone="ok" title="All clear" />
                                )}
                            </section>
                            {d ? (
                                <PaymentCard
                                    key={d.id}
                                    d={d}
                                    p={p}
                                    wallet={wallet}
                                    action={actions[d.id] ?? {}}
                                    setAction={act(d.id)}
                                    busy={busy}
                                    once={once}
                                    tx={entry ? txs[entry] : undefined}
                                    setTx={(t) =>
                                        entry &&
                                        setTxs((all) => ({
                                            ...all,
                                            [entry]: t,
                                        }))
                                    }
                                    connect={
                                        found.length === 1
                                            ? () => join(found[0].provider)
                                            : undefined
                                    }
                                />
                            ) : p.query.isError ? (
                                <div className="min-w-0 flex-[999_1_520px]">
                                    <Message
                                        tone="danger"
                                        title="Can't load this payment"
                                        retry={() => void p.query.refetch()}
                                    />
                                </div>
                            ) : (
                                <CardLoading />
                            )}
                        </div>
                    )}
                </div>
                {/* Stays mounted: a change sent from here goes on, and its lock holds, while another view is open. */}
                <div hidden={view !== "agents"}>
                    <Agents wallet={wallet} active={view === "agents"} />
                </div>
                {view === "payments" && <Payments />}
            </main>

            {/* Both stay mounted, so screen readers hear every change. */}
            <p role="status" className="sr-only">
                {list.data && !list.isError && `${queue.length} waiting. `}
                {state?.text}
            </p>
            <div
                role="status"
                className="pointer-events-none fixed right-4 bottom-4 left-4 z-20 flex flex-col items-end gap-2"
            >
                {toasts.map((id) => (
                    <Toast
                        key={id}
                        id={id}
                        close={() =>
                            setToasts((t) => t.filter((x) => x !== id))
                        }
                    />
                ))}
            </div>
        </>
    );
}
