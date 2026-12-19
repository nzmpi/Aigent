import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, type ReactNode } from "react";
import { getAddress } from "viem";
import { approve, ApiError, reject, type Detail, type Row } from "./api.ts";
import { Allowlist, type Tx } from "./Allowlist.tsx";
import { signPayment } from "./chain.ts";
import { at, plain } from "./intent.ts";
import { progress, reasonChip } from "./judge.ts";
import {
    ago,
    Banner,
    Chip,
    clock,
    Spinner,
    timeColor,
    useSecondsLeft,
    Warning,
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
    ai_flagged: "The AI check flagged it",
    ai_unavailable: "The AI check failed, timed out or was out of quota",
    repeat_payment: "Same payment by this agent in the last 10 minutes",
    recent_owner_reject:
        "You rejected a payment by this agent to this recipient in this token in the last 24 hours",
    pending_approval:
        "Another payment by this agent to this recipient in this token waits for your approval",
};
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
            <span
                className={`absolute inset-0 grid place-items-center font-bold tabular-nums ${left < 3600 ? "text-[15px]" : "text-xs"}`}
            >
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
    busy,
    once,
    tx,
    setTx,
    connect,
}: {
    d: Detail;
    p: Payment;
    wallet?: Wallet;
    action: Action;
    setAction: (a: Action) => void;
    busy: boolean; // a wallet or backend call runs somewhere on the page
    once: (f: () => Promise<void>) => void; // runs it unless one does
    tx?: Tx; // the allowlist change of this account, token and recipient
    setTx: (t: Tx) => void;
    connect?: () => void; // absent: no wallet, or the owner must pick one in the header
}) {
    const qc = useQueryClient();
    const left = useSecondsLeft(d.expires_at);
    const pending = d.state === "awaiting_approval";
    const expired = d.state === "expired" || (pending && left === 0);
    const done = progress(d, action.mine);
    const amount = `${p.amount(d.amount)} ${p.symbol}`;

    const reason = reasonChip(d, p.intent);
    const waiting = busy && (
        <p className="basis-full text-xs text-warn">
            Finish the open request first. No window? Open your wallet, or
            reload this page.
        </p>
    );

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

    // Reads the state again. With `state`, which the backend just confirmed, the card shows that one meanwhile.
    async function settled(state?: Row["state"]) {
        if (state) {
            await qc.cancelQueries({ queryKey: ["approval", d.id] });
            qc.setQueryData<Detail>(
                ["approval", d.id],
                (old) => old && { ...old, state },
            );
        }
        void qc.invalidateQueries({ queryKey: ["approvals"] });
        void qc.invalidateQueries({ queryKey: ["approval", d.id] });
    }
    const failed = (e: unknown) => {
        // Lost and 5xx answers do not say whether the backend acted: the refreshed state does.
        const code = e instanceof ApiError ? e.code : "internal";
        setAction({
            error:
                {
                    bad_signature: "Signature rejected. Nothing sent.",
                    simulation_failed: "Would fail onchain. Nothing sent.",
                    expired: "Too late: expired",
                    not_pending: "Already decided",
                }[code] ?? "No confirmation from the backend",
        });
        void settled();
    };

    const sign = () =>
        once(async () => {
            const { intent, chain } = p;
            if (!wallet || !intent || !chain) return;
            setAction({ step: "signing" });
            let signature: string | null;
            try {
                signature = await signPayment(
                    wallet.provider,
                    wallet.address,
                    intent,
                    chain,
                );
            } catch (e) {
                return setAction({
                    error: refused(e)
                        ? "Wallet refused. Nothing sent."
                        : "Wallet error. Nothing sent.",
                });
            }
            if (!signature)
                return setAction({
                    error: "Request doesn't match. Nothing sent.",
                });
            setAction({ step: "sending" });
            let state: Row["state"];
            try {
                state = (await approve(d.id, signature)).state;
            } catch (e) {
                return failed(e);
            }
            await settled(state);
            setAction({ mine: true });
        });
    const doReject = () =>
        once(async () => {
            setAction({ step: "rejecting" });
            let state: Row["state"];
            try {
                state = (await reject(d.id)).state;
            } catch (e) {
                return failed(e);
            }
            await settled(state);
            setAction({ mine: true });
        });

    function actions() {
        if (done)
            return (
                <Banner
                    tone={done.tone}
                    alert={false}
                    action={
                        done.tone !== "neutral" &&
                        done.tone !== "danger" && (
                            <a className="btn btn-ghost" href="#/payments">
                                Payments
                            </a>
                        )
                    }
                >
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
                        disabled={busy}
                        onClick={(e) => e.detail < 2 && doReject()}
                    >
                        Reject
                    </button>
                    {waiting}
                </div>
            );
        if (action.step && action.step !== "confirm")
            return (
                <>
                    <p className="flex min-h-13 items-center gap-2.5 font-semibold">
                        <Spinner />
                        {action.step === "signing"
                            ? "Waiting for wallet…"
                            : action.step === "sending"
                              ? "Sending approval…"
                              : "Rejecting…"}
                    </p>
                    {action.step === "signing" && (
                        <p className="text-xs text-muted">
                            No window? Open your wallet, or reload this page. A
                            reload does not approve this payment.
                        </p>
                    )}
                </>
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
        return (
            <div className="flex flex-wrap items-center gap-2.5">
                <button
                    className="btn btn-primary flex-[1_1_200px]"
                    disabled={
                        expired ||
                        busy ||
                        (wallet ? !p.canSign : !connect || !!p.problem)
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
                {!expired && waiting}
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
                    {pending && reason && (
                        <Chip
                            tone={d.reason === "ai_flagged" ? "danger" : "warn"}
                        >
                            {reason}
                        </Chip>
                    )}
                </div>
                {pending && <Countdown d={d} />}
            </div>

            <dl className="mt-6 grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-5 gap-y-3.5">
                <Term name="From">
                    <Mono>
                        {p.intent
                            ? getAddress(p.intent.account)
                            : plain(d.account)}
                    </Mono>
                </Term>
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
                    {wallet && p.intent && p.allowlist && (
                        <Allowlist
                            intent={p.intent}
                            allowed={p.allowlist.allowed}
                            wallet={wallet}
                            busy={busy || !p.chain}
                            once={once}
                            tx={tx}
                            setTx={setTx}
                        />
                    )}
                </Term>
                {d.x402_pay_to && (
                    <Term name="Then pays (backend's word, not signed)">
                        {/* x402 (M7): "To" is the agent's payer wallet, which passes the amount on to this server. */}
                        <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono break-all">
                                {plain(d.x402_pay_to)}
                            </span>
                            {!d.x402_pay_to_allowlisted && (
                                <Chip tone="warn">
                                    <Warning size={12} /> Not on the allowlist
                                </Chip>
                            )}
                        </div>
                        <p className="mt-1 text-xs text-muted">
                            The amount goes to the agent's payer wallet; the
                            backend holds its key.
                        </p>
                        <p className="mt-1 text-xs text-muted">
                            x402 server, for this URL (agent's words):
                        </p>
                        <div
                            dir="ltr"
                            className="font-mono text-[13px] break-all [unicode-bidi:isolate]"
                        >
                            {plain(d.untrusted_x402_url)}
                        </div>
                    </Term>
                )}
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
                {d.ai_verdict && (
                    <Term name="AI check">
                        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                            {d.ai_verdict === "suspicious" ? (
                                <Chip tone="danger">Suspicious</Chip>
                            ) : (
                                <Chip tone="info">Consistent</Chip>
                            )}
                            {/* Model output fed by the agent's text: text node only. */}
                            <span
                                dir="ltr"
                                className="min-w-0 wrap-anywhere [unicode-bidi:isolate]"
                            >
                                {plain(d.untrusted_ai_reason ?? "")}
                            </span>
                        </div>
                    </Term>
                )}
            </dl>

            {pending && d.untrusted_ai_summary && (
                <section
                    aria-label="Summary, AI-written"
                    className="mt-5 rounded-[14px] border border-dashed border-strong px-4 py-3.5"
                >
                    <p className="mb-1.5 text-xs font-semibold text-muted">
                        AI-written summary · from the agent's words, may be
                        wrong
                    </p>
                    <p
                        dir="ltr"
                        className="text-[13px] wrap-anywhere whitespace-pre-wrap [unicode-bidi:isolate]"
                    >
                        {plain(d.untrusted_ai_summary)}
                    </p>
                </section>
            )}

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
