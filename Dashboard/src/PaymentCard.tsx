import { useQueryClient } from "@tanstack/react-query";
import {
    useEffect,
    useRef,
    type ReactNode,
    type MutableRefObject,
} from "react";
import { getAddress } from "viem";
import { approve, ApiError, reject, type Detail, type Row } from "./api.ts";
import { Allowlist } from "./Allowlist.tsx";
import { CHAIN, chainIdOf, readChain, signIntent } from "./chain.ts";
import { deadlineOk, plain } from "./intent.ts";
import {
    ago,
    at,
    Banner,
    Chip,
    clock,
    Spinner,
    timeColor,
    useSecondsLeft,
    Warning,
    type Tone,
} from "./ui.tsx";
import type { Payment } from "./usePayment.ts";
import type { Wallet } from "./wallet.ts";

/** What the owner is doing with one payment on this page. `mine`: decided here, not elsewhere. */
export interface Action {
    step?: "signing" | "sending" | "confirm" | "rejecting";
    error?: string;
    mine?: boolean;
}

// EIP-1193: the user said no.
export const refused = (e: unknown): boolean =>
    (e as { code?: number; cause?: unknown } | null)?.code === 4001 ||
    ((e as Error | null)?.cause !== undefined && refused((e as Error).cause));

const WHY: Record<string, string> = {
    recipient_not_allowlisted: "Recipient not on the allowlist",
    over_payment_cap: "Over the per-payment cap",
    over_window_cap: "Over the 24-hour limit",
};
function reasonChip(d: Detail) {
    if (d.reason === "recipient_not_allowlisted") return "New recipient";
    if (d.reason === "over_window_cap") return "Over daily limit";
    const cap = BigInt(d.max_per_payment ?? 0);
    if (d.reason !== "over_payment_cap" || !cap) return "Needs approval";
    const tenths = (BigInt(d.amount) * 10n) / cap;
    return tenths < 11n
        ? "Over per-tx cap"
        : `${tenths / 10n}${tenths % 10n && tenths < 100n ? "." + (tenths % 10n) : ""}× per-tx cap`;
}

/** The state after the decision, in words. Only what the backend reports. */
export function progress(
    d: Detail,
    mine: boolean | undefined,
): { tone: Tone; text: string } | null {
    const by = mine ? "Approved" : "Already approved";
    const until = (d.typed_data as { message?: { deadline?: string } } | null)
        ?.message?.deadline;
    switch (d.state) {
        case "queued":
            return { tone: "ok", text: `${by} · queued` };
        case "submitted":
            return d.reason
                ? {
                      tone: "warn",
                      text: `Reverted, but can still be paid until ${at(Number(until) * 1000)}`,
                  }
                : { tone: "info", text: `${by} · submitted` };
        case "included":
            return { tone: "info", text: `${by} · in a block` };
        case "confirmed":
            return { tone: "ok", text: "Confirmed" };
        case "failed":
            return {
                tone: "danger",
                text: `Failed: ${plain(d.reason ?? "").slice(0, 200)}`,
            };
        case "rejected":
            return {
                tone: "neutral",
                text: mine ? "Rejected" : "Already rejected",
            };
        default:
            return null;
    }
}

function Countdown({ d }: { d: Detail }) {
    const left = useSecondsLeft(d.expires_at);
    const total = (Date.parse(d.expires_at) - Date.parse(d.created_at)) / 1000;
    const R = 2 * Math.PI * 33;
    return (
        <div
            role="timer"
            aria-label={`Expires in ${clock(left)}`}
            className={`relative size-19 shrink-0 ${timeColor(left)}`}
        >
            <svg
                viewBox="0 0 76 76"
                fill="none"
                strokeWidth="5"
                className="-rotate-90"
                aria-hidden="true"
            >
                <circle cx="38" cy="38" r="33" className="stroke-line" />
                {left > 0 && (
                    <circle
                        cx="38"
                        cy="38"
                        r="33"
                        stroke="currentColor"
                        strokeLinecap="round"
                        strokeDasharray={R}
                        strokeDashoffset={R * (1 - Math.min(1, left / total))}
                        className="transition-[stroke-dashoffset] duration-1000 ease-linear"
                    />
                )}
            </svg>
            <span className="absolute inset-0 grid place-items-center text-[15px] font-bold tabular-nums">
                {clock(left)}
            </span>
        </div>
    );
}

const EQUAL: Record<Row["state"], string> = {
    received: "received",
    awaiting_approval: "also waiting",
    queued: "queued",
    submitted: "submitted",
    included: "in a block",
    confirmed: "confirmed",
    rejected: "rejected",
    expired: "expired",
    failed: "failed",
};
function EqualPayments({ list }: { list: Detail["equal_payments"] }) {
    if (!list.length) return null;
    return (
        <div className="mt-5 rounded-xl bg-warn-bg px-4 py-3 text-warn">
            <p className="flex items-center gap-1.5 font-semibold">
                <Warning /> Possible duplicate
            </p>
            <ul className="mt-1">
                {list.slice(0, 3).map((e, i) => (
                    <li key={i}>
                        {e.payable_until
                            ? `Same payment reverted, but can still be paid until ${at(Number(e.payable_until) * 1000)}`
                            : `Same payment ${EQUAL[e.state]}, ${ago(e.updated_at)}`}
                    </li>
                ))}
                {list.length > 3 && <li>And more</li>}
            </ul>
        </div>
    );
}

function Term({ name, children }: { name: string; children: ReactNode }) {
    return (
        <>
            <dt className="text-muted">{name}</dt>
            <dd className="min-w-0">{children}</dd>
        </>
    );
}

export function PaymentCard({
    d,
    p,
    wallet,
    action,
    setAction,
    lock,
    busy,
    connect,
}: {
    d: Detail;
    p: Payment;
    wallet?: Wallet;
    action: Action;
    setAction: (a: Action) => void;
    lock: MutableRefObject<boolean>; // one wallet or backend call at a time, on the whole page
    busy: boolean; // the lock is held by some payment
    connect?: () => void; // absent = no wallet installed
}) {
    const qc = useQueryClient();
    const left = useSecondsLeft(d.expires_at);
    const pending = d.state === "awaiting_approval";
    const expired = d.state === "expired" || (pending && left === 0);
    const done = progress(d, action.mine);
    const amount = `${p.amount(d.amount)} ${p.symbol}`;

    // A step replaces the focused button: keep the keyboard in the action area.
    const area = useRef<HTMLDivElement>(null);
    const view = done ? "done" : (action.step ?? action.error ?? "idle");
    const shown = useRef(view);
    useEffect(() => {
        if (shown.current === view) return;
        shown.current = view;
        const now = document.activeElement;
        if (now && now !== document.body && now !== area.current) return;
        const to =
            area.current?.querySelector<HTMLElement>("button:enabled") ??
            area.current;
        to?.focus({ preventScroll: true });
    }, [view]);

    // The backend confirmed `state`: show it now, then follow the polling.
    async function settled(state?: Row["state"]) {
        if (state) {
            await qc.cancelQueries({ queryKey: ["approval", d.id] });
            qc.setQueryData<Detail>(
                ["approval", d.id],
                (old) => old && { ...old, state },
            );
        }
        void qc.invalidateQueries({ queryKey: ["approvals"] });
        const fresh = qc.invalidateQueries({ queryKey: ["approval", d.id] });
        if (!state) await fresh;
    }
    const once = async (f: () => Promise<void>) => {
        if (lock.current) return;
        lock.current = true;
        try {
            await f();
        } finally {
            lock.current = false;
        }
    };
    const failed = async (e: unknown) => {
        const code = e instanceof ApiError ? e.code : "internal";
        if (code === "expired" || code === "not_pending") {
            await settled();
            return setAction({});
        }
        // Lost and 5xx answers do not say whether the backend acted: the refreshed state does.
        setAction({
            error:
                code === "bad_signature"
                    ? "Signature rejected. Nothing sent."
                    : code === "simulation_failed"
                      ? "Would fail onchain. Nothing sent."
                      : "No confirmation from the backend",
        });
        void settled();
    };

    const sign = () =>
        once(async () => {
            const { intent, chain } = p;
            if (!wallet || !intent || !chain) return;
            setAction({ step: "signing" });
            let signature: string;
            try {
                // Again, right before signing: the wallet may have moved since the last read.
                const [now, chainId] = await Promise.all([
                    readChain(wallet.provider, intent),
                    chainIdOf(wallet.provider),
                ]);
                if (
                    chainId !== CHAIN.id ||
                    now.owner !== wallet.address.toLowerCase() ||
                    now.symbol !== chain.symbol ||
                    now.decimals !== chain.decimals ||
                    !deadlineOk(intent, now.time)
                )
                    return setAction({
                        error: "Request doesn't match. Nothing sent.",
                    });
                signature = await signIntent(
                    wallet.provider,
                    wallet.address,
                    intent,
                );
            } catch (e) {
                return setAction({
                    error: refused(e)
                        ? "Wallet refused. Nothing sent."
                        : "Wallet error. Nothing sent.",
                });
            }
            setAction({ step: "sending" });
            try {
                await approve(d.id, signature);
            } catch (e) {
                return failed(e);
            }
            await settled("queued");
            setAction({ mine: true });
        });
    const doReject = () =>
        once(async () => {
            setAction({ step: "rejecting" });
            try {
                await reject(d.id);
            } catch (e) {
                return failed(e);
            }
            await settled("rejected");
            setAction({ mine: true });
        });

    function actions() {
        if (done)
            return (
                <Banner tone={done.tone} alert={false}>
                    {done.text}
                </Banner>
            );
        if (action.step === "confirm" && !expired)
            return (
                <div
                    role="alertdialog"
                    aria-label={`Reject ${amount}?`}
                    onKeyDown={(e) => e.key === "Escape" && setAction({})}
                    className="flex flex-wrap items-center gap-2.5"
                >
                    <span className="min-w-0 grow basis-full font-semibold wrap-anywhere sm:basis-50">
                        Reject {amount}?
                    </span>
                    <button
                        className="btn btn-ghost"
                        onClick={() => setAction({})}
                    >
                        Cancel
                    </button>
                    {/* The second click of a double click on the first Reject lands here: not a confirmation. */}
                    <button
                        className="btn btn-solid-danger"
                        onClick={(e) => e.detail < 2 && doReject()}
                    >
                        Reject
                    </button>
                </div>
            );
        if (action.step && action.step !== "confirm")
            return (
                <p className="flex min-h-13 items-center gap-2.5 font-semibold">
                    <Spinner />
                    {action.step === "signing"
                        ? "Waiting for wallet…"
                        : action.step === "sending"
                          ? "Sending approval…"
                          : "Rejecting…"}
                </p>
            );
        if (action.error && !expired)
            return (
                <Banner
                    tone="danger"
                    action={
                        <button
                            className="btn btn-ghost text-ink"
                            onClick={() => {
                                setAction({});
                                void p.refetch();
                            }}
                        >
                            Retry
                        </button>
                    }
                >
                    {action.error}
                </Banner>
            );
        const ready = !p.problem && p.intent && p.isOwner;
        return (
            <div className="flex flex-wrap items-center gap-2.5">
                <button
                    className="btn btn-primary flex-[1_1_200px]"
                    disabled={
                        expired ||
                        busy ||
                        (wallet ? !ready : !connect || !!p.problem)
                    }
                    onClick={wallet ? sign : connect}
                >
                    {expired
                        ? "Expired"
                        : wallet
                          ? "Approve in wallet"
                          : "Connect wallet"}
                </button>
                <button
                    className="btn btn-danger"
                    disabled={expired}
                    onClick={() => setAction({ step: "confirm" })}
                >
                    Reject
                </button>
                {p.intent && !expired && (
                    <p className="basis-full text-xs wrap-anywhere text-muted">
                        Your wallet must show this recipient and the amount{" "}
                        <span className="font-mono text-ink">
                            {p.intent.amount.toString()}
                        </span>
                        .
                    </p>
                )}
            </div>
        );
    }

    return (
        <article
            className="card min-w-0 flex-[999_1_520px] p-5 sm:p-7"
            aria-labelledby="amount"
        >
            <div className="flex items-start justify-between gap-4">
                <div className="min-w-0">
                    <p className="truncate text-[13px] text-muted">
                        {plain(d.agent)}
                    </p>
                    <h2
                        id="amount"
                        tabIndex={-1}
                        className="mt-1 mb-3 scroll-mt-24 text-[clamp(36px,9vw,48px)] leading-none font-bold tracking-[-0.03em] wrap-anywhere tabular-nums"
                    >
                        {p.amount(d.amount)}{" "}
                        <span className="text-xl font-medium tracking-normal text-muted">
                            {p.symbol}
                        </span>
                    </h2>
                    {pending && <Chip tone="warn">{reasonChip(d)}</Chip>}
                </div>
                {pending && <Countdown d={d} />}
            </div>

            <dl className="mt-6 grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-5 gap-y-3.5">
                <Term name="To">
                    <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono break-all">
                            {p.intent
                                ? getAddress(p.intent.recipient)
                                : plain(d.recipient)}
                        </span>
                        {p.isNew && (
                            <Chip tone="warn">
                                <Warning size={12} /> New recipient
                            </Chip>
                        )}
                    </div>
                    {wallet && p.intent && p.chain && p.isOwner && (
                        <Allowlist
                            key={d.id}
                            intent={p.intent}
                            allowed={p.chain.allowed}
                            wallet={wallet}
                            lock={lock}
                        />
                    )}
                </Term>
                {d.simulation && (
                    <Term name="Balance">
                        <span className="wrap-anywhere tabular-nums">
                            {p.amount(d.simulation.balance_before)}
                            {d.simulation.balance_after !== null && (
                                <>
                                    {" "}
                                    <span
                                        className="text-muted"
                                        aria-hidden="true"
                                    >
                                        →
                                    </span>
                                    <span className="sr-only">to</span>{" "}
                                    <strong>
                                        {p.amount(d.simulation.balance_after)}
                                    </strong>
                                </>
                            )}{" "}
                            <span className="text-muted">{p.symbol}</span>
                        </span>
                    </Term>
                )}
            </dl>

            {pending && <EqualPayments list={d.equal_payments} />}

            <section
                aria-label="Agent's purpose, untrusted"
                className="mt-5 rounded-[14px] border border-dashed border-strong px-4 py-3.5"
            >
                <p className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-danger">
                    <Warning size={13} /> Untrusted · agent's words
                </p>
                {/* The agent's text: text node only, in a box of fixed height that clips and scrolls. */}
                <div
                    dir="ltr"
                    tabIndex={0}
                    role="group"
                    aria-label="Purpose"
                    className="max-h-40 overflow-auto font-mono text-[13px] wrap-anywhere whitespace-pre-wrap text-[#c9ced6] [unicode-bidi:isolate]"
                >
                    {plain(d.untrusted_purpose)}
                </div>
            </section>

            {p.problem && !done && !expired && (
                <div className="mt-5">
                    <Banner
                        tone="danger"
                        action={
                            p.problem.startsWith("Node") && (
                                <button
                                    className="btn btn-ghost text-ink"
                                    onClick={() => void p.refetch()}
                                >
                                    Retry
                                </button>
                            )
                        }
                    >
                        {p.problem}
                    </Banner>
                </div>
            )}

            <div
                ref={area}
                tabIndex={-1}
                className="mt-6 min-h-13 rounded-xl outline-offset-4"
            >
                {actions()}
            </div>

            <details className="mt-3 border-t border-line pt-1 text-[13px]">
                <summary className="flex min-h-11 cursor-pointer items-center rounded-lg text-muted before:mr-2 before:content-['▸'] [[open]>&]:before:content-['▾']">
                    Details
                </summary>
                <dl className="mt-1 grid grid-cols-[84px_minmax(0,1fr)] gap-x-4 gap-y-1.5">
                    {pending && (
                        <Term name="Why">
                            {WHY[d.reason ?? ""] ?? plain(d.reason ?? "")}
                        </Term>
                    )}
                    {p.intent && (
                        <>
                            <Term name="Account">
                                <Mono>{getAddress(p.intent.account)}</Mono>
                            </Term>
                            <Term name="Token">
                                <Mono>{getAddress(p.intent.token)}</Mono>
                            </Term>
                            <Term name="Request">
                                <Mono>{p.intent.requestId}</Mono>
                            </Term>
                            <Term name="Payable until">
                                {at(Number(p.intent.deadline) * 1000)}
                            </Term>
                        </>
                    )}
                </dl>
            </details>
        </article>
    );
}
const Mono = ({ children }: { children: ReactNode }) => (
    <span className="font-mono break-all">{children}</span>
);
