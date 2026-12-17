import { useEffect, useState } from "react";
import {
    ApiError,
    PAYMENTS_PAGE,
    usePayments,
    type PaymentRow,
} from "./api.ts";
import { tokenInfo } from "./chain.ts";
import { briefAmount, plain, short } from "./intent.ts";
import {
    FILTERS,
    note,
    STATUS,
    time,
    untilReset,
    type Filter,
} from "./policy.ts";
import { Chip, Dot, Message, Pager, useSecondsLeft } from "./ui.tsx";

const COLUMNS =
    "grid grid-cols-[90px_1.2fr_1fr_1.4fr_1.4fr_1.2fr] items-center gap-3";

function useDebounced<T>(value: T, ms: number) {
    const [v, set] = useState(value);
    useEffect(() => {
        const t = setTimeout(() => set(value), ms);
        return () => clearTimeout(t);
    }, [value, ms]);
    return v;
}

// Time left to approve, ticking on its own so the list needs no refetch for it.
const Left = ({ at }: { at: string }) => {
    const s = useSecondsLeft(at);
    return <>{s ? untilReset(s) : "expired"}</>;
};

export function Row({ p, needed }: { p: PaymentRow; needed: number | null }) {
    const st = STATUS[p.state] ?? {
        label: plain(p.state),
        tone: "neutral" as const,
    };
    const n = note(p, needed, null, plain);
    // Only the pinned USDC and ETH have a name and a scale; the backend's say counts for nothing.
    const info = tokenInfo(p.token);
    const symbol = info?.symbol ?? "units";
    return (
        <div
            role="row"
            className={`${COLUMNS} rounded-xl px-3.5 py-3 transition duration-160 ease-in-out hover:bg-hover`}
        >
            <span
                role="cell"
                className="text-muted tabular-nums"
                title={p.created_at}
            >
                {time(p.created_at)}
            </span>
            <span role="cell" className="min-w-0 font-semibold wrap-anywhere">
                {plain(p.agent)}
            </span>
            <span
                role="cell"
                className="text-right font-semibold whitespace-nowrap tabular-nums"
            >
                {briefAmount(p.amount, info?.decimals)} {symbol}
            </span>
            <span role="cell" className="min-w-0">
                <span className="font-mono text-[13px]" title={p.recipient}>
                    {short(p.recipient)}
                </span>
                {p.x402_pay_to && (
                    <span className="block text-xs text-muted">
                        x402 to{" "}
                        <span className="font-mono" title={p.x402_pay_to}>
                            {short(p.x402_pay_to)}
                        </span>
                    </span>
                )}
            </span>
            <span role="cell" className="flex flex-wrap items-center gap-2">
                <Chip tone={st.tone}>
                    <Dot className="bg-current" />
                    {st.label}
                </Chip>
                <span className="text-xs text-muted tabular-nums wrap-anywhere">
                    {p.state === "awaiting_approval" && p.expires_at ? (
                        <Left at={p.expires_at} />
                    ) : (
                        n
                    )}
                </span>
            </span>
            <span role="cell" className="min-w-0">
                {p.tx ? (
                    <span
                        className="font-mono text-[13px] text-info"
                        title={p.tx}
                    >
                        {short(p.tx)}
                    </span>
                ) : (
                    <>
                        <span aria-hidden="true" className="text-muted">
                            {"—"}
                        </span>
                        <span className="sr-only">none</span>
                    </>
                )}
            </span>
        </div>
    );
}

export function Payments() {
    const [filter, setFilter] = useState<Filter>("all");
    const [text, setText] = useState("");
    const [page, setPage] = useState(0);
    const q = useDebounced(text.trim(), 300);
    const list = usePayments(filter, q, page);
    const d = list.data;
    const clear = () => {
        setText("");
        setFilter("all");
        setPage(0);
    };
    // A shrunken list (a filter, new data) can leave the page past its end.
    useEffect(() => {
        if (d && page > 0 && page * PAYMENTS_PAGE >= d.total) setPage(0);
    }, [d?.total]);

    return (
        <>
            <div className="mb-5 flex flex-wrap items-center gap-3">
                <h1
                    id="view-payments"
                    tabIndex={-1}
                    className="mr-auto text-[28px] font-bold tracking-[-0.02em] outline-none"
                >
                    Payments
                </h1>
                <div
                    role="group"
                    aria-label="Filter"
                    className="inline-flex gap-1 rounded-xl border border-line bg-card p-[3px]"
                >
                    {FILTERS.map(([id, label]) => (
                        <button
                            key={id}
                            aria-pressed={filter === id}
                            onClick={() => {
                                setFilter(id);
                                setPage(0);
                            }}
                            className={`min-h-11 cursor-pointer rounded-[9px] px-3.5 text-[13px] font-semibold transition duration-160 ease-in-out ${filter === id ? "bg-control text-ink" : "text-muted hover:text-ink"}`}
                        >
                            {label}
                        </button>
                    ))}
                </div>
                <label className="flex h-11 min-w-0 flex-[0_1_260px] items-center gap-2 rounded-xl border border-line bg-card px-3 focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-info">
                    <svg
                        width="15"
                        height="15"
                        viewBox="0 0 24 24"
                        fill="none"
                        strokeWidth="2"
                        className="shrink-0 stroke-muted"
                        aria-hidden="true"
                    >
                        <circle cx="11" cy="11" r="7" />
                        <path d="m20 20-3.5-3.5" />
                    </svg>
                    <span className="sr-only">
                        Search agent, address or transaction hash
                    </span>
                    <input
                        type="search"
                        value={text}
                        maxLength={100}
                        placeholder="Search"
                        onChange={(e) => {
                            setText(e.target.value);
                            setPage(0);
                        }}
                        // The label's own box shows the focus.
                        className="min-w-0 flex-1 bg-transparent text-base text-ink outline-none placeholder:text-muted"
                    />
                </label>
            </div>

            {list.isPending ? (
                <div className="card p-1.5" aria-busy="true">
                    {[0, 1, 2, 3, 4, 5].map((i) => (
                        <div
                            key={i}
                            className="flex items-center gap-3 px-3.5 py-3.5"
                        >
                            <div className="skeleton h-3 w-16" />
                            <div className="skeleton h-3 w-1/5" />
                            <div className="skeleton h-3 flex-1" />
                        </div>
                    ))}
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
            ) : (
                d && (
                    <div aria-busy={list.isPlaceholderData}>
                        {list.isError && (
                            <p role="alert" className="mb-3 text-danger">
                                Backend offline. Showing the last answer.
                            </p>
                        )}
                        <div className="card overflow-x-auto p-1.5">
                            <div
                                role="table"
                                aria-label="Payments"
                                className="min-w-[820px]"
                            >
                                <div
                                    role="row"
                                    className={`${COLUMNS} px-3.5 py-2.5 text-xs text-muted`}
                                >
                                    <span role="columnheader">Time {"↓"}</span>
                                    <span role="columnheader">Agent</span>
                                    <span
                                        role="columnheader"
                                        className="text-right"
                                    >
                                        Amount
                                    </span>
                                    <span role="columnheader">To</span>
                                    <span role="columnheader">Status</span>
                                    <span role="columnheader">Tx</span>
                                </div>
                                {d.payments.map((p) => (
                                    <Row
                                        key={p.id}
                                        p={p}
                                        needed={d.confirmations_needed}
                                    />
                                ))}
                            </div>
                            {!d.payments.length && (
                                <div className="px-4 py-10 text-center">
                                    <p className="mb-3 font-semibold">
                                        {filter !== "all" || q
                                            ? "No matches"
                                            : "No payments yet"}
                                    </p>
                                    {(filter !== "all" || text) && (
                                        <button
                                            className="btn btn-ghost"
                                            onClick={clear}
                                        >
                                            Clear filters
                                        </button>
                                    )}
                                </div>
                            )}
                        </div>
                        <Pager
                            page={page}
                            size={PAYMENTS_PAGE}
                            shown={d.payments.length}
                            total={d.total}
                            go={setPage}
                        />
                        <p role="status" className="sr-only">
                            {d.total} {d.total === 1 ? "payment" : "payments"}
                        </p>
                    </div>
                )
            )}
        </>
    );
}
