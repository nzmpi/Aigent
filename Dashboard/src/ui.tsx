import { useEffect, useState, type ReactNode } from "react";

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

export const at = (ms: number) =>
    new Date(ms).toLocaleString("en", {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
    });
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
