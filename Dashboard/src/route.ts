import { useEffect, useState } from "react";

export const VIEWS = ["approvals", "agents", "payments"] as const;
export type View = (typeof VIEWS)[number];

/** `#/agents` and so on; anything else is the approvals. The hash stays on this page: no request, no reload. */
export const viewOf = (hash: string): View =>
    VIEWS.find((v) => hash === "#/" + v) ?? "approvals";

export function useView() {
    const [view, set] = useState(() => viewOf(location.hash));
    useEffect(() => {
        const f = () => set(viewOf(location.hash));
        addEventListener("hashchange", f);
        return () => removeEventListener("hashchange", f);
    }, []);
    return view;
}
