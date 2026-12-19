import { useEffect, useState, type ReactNode } from "react";
import { usdcWarning } from "./policy.ts";

export type Tone = "info" | "warn" | "danger" | "ok" | "neutral";
const TONE: Record<Tone, string> = {
    info: "bg-info-bg text-info",
    warn: "bg-warn-bg text-warn",
    danger: "bg-danger-bg text-danger",
    ok: "bg-ok-bg text-ok",
    neutral: "bg-raised text-muted",
};

export const Chip = ({
    tone,
    children,
}: {
    tone: Tone;
    children: ReactNode;
}) => <span className={`chip ${TONE[tone]}`}>{children}</span>;

export const Banner = ({
    tone,
    children,
    action,
    alert = tone === "danger" || tone === "warn",
}: {
    tone: Tone;
    children: ReactNode;
    action?: ReactNode;
    alert?: boolean;
}) => (
    <div
        role={alert ? "alert" : undefined}
        className={`flex min-h-13 flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-xl px-4 py-1 font-semibold ${TONE[tone]}`}
    >
        <span className="min-w-0 py-2 wrap-anywhere">{children}</span>
        {action}
    </div>
);

export const Spinner = () => (
    <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        strokeWidth="3"
        className="shrink-0 animate-spin"
        aria-hidden="true"
    >
        <circle cx="12" cy="12" r="9" className="stroke-strong" />
        <path
            d="M12 3a9 9 0 0 1 9 9"
            stroke="currentColor"
            strokeLinecap="round"
        />
    </svg>
);

export const Warning = ({ size = 14 }: { size?: number }) => (
    <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.4"
        className="shrink-0"
        aria-hidden="true"
    >
        <path d="M12 3 2 20h20L12 3zM12 10v4M12 17v.5" />
    </svg>
);

export const Dot = ({ className }: { className: string }) => (
    <span
        className={`size-2 shrink-0 rounded-full ${className}`}
        aria-hidden="true"
    />
);

/** Seconds left until `at`, every second. */
export function useSecondsLeft(at: string) {
    const left = () =>
        Math.max(0, Math.ceil((Date.parse(at) - Date.now()) / 1000));
    const [, tick] = useState(0);
    useEffect(() => {
        const t = setInterval(() => tick((n) => n + 1), 1000);
        return () => clearInterval(t);
    }, []);
    return left();
}
export const clock = (s: number) => {
    const two = (n: number) => String(n).padStart(2, "0");
    const m = Math.floor(s / 60);
    return m < 60
        ? `${m}:${two(s % 60)}`
        : `${Math.floor(m / 60)}:${two(m % 60)}:${two(s % 60)}`;
};
export const timeColor = (s: number) =>
    s === 0
        ? "text-muted"
        : s < 120
          ? "text-danger"
          : s < 300
            ? "text-warn"
            : "text-ink";

export function ago(iso: string) {
    const m = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60_000));
    return m < 1
        ? "just now"
        : m < 60
          ? `${m} min ago`
          : m < 48 * 60
            ? `${Math.floor(m / 60)} h ago`
            : `${Math.floor(m / 1440)} days ago`;
}

export const Message = ({
    tone,
    title,
    retry,
}: {
    tone: "ok" | "danger";
    title: string;
    retry?: () => void;
}) => (
    <section
        role={tone === "danger" ? "alert" : undefined}
        className="card flex min-h-55 w-full flex-col items-center justify-center gap-3 p-6 text-center"
    >
        <svg
            width="44"
            height="44"
            viewBox="0 0 44 44"
            fill="none"
            strokeWidth="3"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={tone === "ok" ? "stroke-ok" : "stroke-danger"}
            aria-hidden="true"
        >
            <circle
                cx="22"
                cy="22"
                r="21"
                stroke="none"
                className={tone === "ok" ? "fill-ok-bg" : "fill-danger-bg"}
            />
            <path
                d={tone === "ok" ? "M14 23l6 6 10-12" : "M22 13v11M22 30v.5"}
            />
        </svg>
        <h2 className="text-lg font-bold">{title}</h2>
        {retry && (
            <button className="btn btn-ghost" onClick={retry}>
                Retry
            </button>
        )}
    </section>
);

/** "1-25 of 1,284" with previous and next buttons, for a paged list. */
export function Pager({
    page,
    size,
    shown,
    total,
    go,
}: {
    page: number;
    size: number;
    shown: number;
    total: number;
    go: (page: number) => void;
}) {
    const from = shown ? page * size + 1 : 0;
    return (
        <nav
            aria-label="Pages"
            className="mt-3 flex items-center justify-between gap-3 text-[13px] text-muted tabular-nums"
        >
            <span>
                {shown ? `${from}\u2013${from + shown - 1}` : 0} of{" "}
                {total.toLocaleString("en")}
            </span>
            <span className="flex gap-1.5">
                <button
                    className="btn btn-ghost px-0"
                    aria-label="Previous page"
                    disabled={page === 0}
                    onClick={() => go(page - 1)}
                >
                    {"\u2039"}
                </button>
                <button
                    className="btn btn-ghost px-0"
                    aria-label="Next page"
                    disabled={(page + 1) * size >= total}
                    onClick={() => go(page + 1)}
                >
                    {"\u203a"}
                </button>
            </span>
        </nav>
    );
}

/** Shown on every view while the pinned USDC address is missing or wrong: nothing then counts as USDC. */
export const UsdcBanner = ({ problem }: { problem?: "missing" | "invalid" }) =>
    problem ? (
        <div className="mb-5">
            <Banner tone="warn">{usdcWarning(problem)}</Banner>
        </div>
    ) : null;

const AVATARS = ["bg-info", "bg-warn", "bg-[#c4b5fd]", "bg-[#6b7280]"];
export const avatar = (name: string) =>
    AVATARS[[...name].reduce((n, c) => n + c.codePointAt(0)!, 0) % 4];
