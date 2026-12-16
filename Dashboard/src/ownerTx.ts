import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useSyncExternalStore } from "react";
import type { Hex } from "viem";
import { mined } from "./chain.ts";
import { refused } from "./PaymentCard.tsx";
import type { Wallet } from "./wallet.ts";

/** Where one owner transaction is. `scope` says which control (and account) started it. */
export interface Step {
    scope: string;
    step: "wallet" | "pending" | "saved" | "failed" | "unknown";
    hash?: Hex;
    text?: string;
}

/**
 * One owner transaction at a time for the whole page. `send` builds and sends it from values read through the wallet,
 * `verify` reads the chain again: "saved" only when the contract itself answers as wanted. A wallet can replace or
 * cancel a transaction, so a receipt alone proves nothing. Plain class, no React: the page creates it once and keeps
 * it, so a switch of card or view neither loses the step nor frees the lock.
 */
export class OwnerTxMachine {
    step?: Step;
    private lock = false;
    private last?: () => void;
    private check?: () => Promise<void>;
    private subs = new Set<() => void>();
    constructor(private done: () => void = () => {}) {}

    subscribe = (f: () => void) => {
        this.subs.add(f);
        return () => void this.subs.delete(f);
    };
    private set(s?: Step) {
        this.step = s;
        this.subs.forEach((f) => f());
    }
    get busy() {
        return this.step?.step === "wallet" || this.step?.step === "pending";
    }

    run = async (
        wallet: Wallet | undefined,
        scope: string,
        send: () => Promise<Hex>,
        verify: () => Promise<boolean>,
        saved: string,
    ) => {
        if (this.lock || !wallet) return;
        this.lock = true;
        this.last = () => void this.run(wallet, scope, send, verify, saved);
        this.set({ scope, step: "wallet" });
        const settle = async (hash: Hex) => {
            this.set({ scope, step: "pending", hash });
            try {
                await mined(wallet.provider, hash);
                const ok = await verify();
                this.set(
                    ok
                        ? { scope, step: "saved", text: saved }
                        : {
                              scope,
                              step: "failed",
                              text: "Not saved. Nothing changed.",
                          },
                );
            } catch {
                this.check = () => settle(hash);
                this.set({ scope, step: "unknown", hash });
            }
            this.done();
        };
        try {
            let hash: Hex;
            try {
                hash = await send();
            } catch (e) {
                return this.set({
                    scope,
                    step: "failed",
                    text: refused(e)
                        ? "Wallet refused. Nothing sent."
                        : "Not saved. Nothing changed.",
                });
            }
            await settle(hash);
        } finally {
            this.lock = false;
        }
    };
    retry = () => this.last?.();
    recheck = () => void this.check?.();
}

export function useOwnerTx(wallet?: Wallet) {
    const qc = useQueryClient();
    const m = useMemo(
        () =>
            new OwnerTxMachine(
                () =>
                    void Promise.all(
                        [
                            "agents",
                            "recipients",
                            "policy",
                            "allowed",
                            "key",
                            "owns",
                        ].map((k) => qc.invalidateQueries({ queryKey: [k] })),
                    ),
            ),
        [qc],
    );
    const step = useSyncExternalStore(m.subscribe, () => m.step);
    return {
        step,
        busy: step?.step === "wallet" || step?.step === "pending",
        run: (
            scope: string,
            send: () => Promise<Hex>,
            verify: () => Promise<boolean>,
            saved: string,
        ) => m.run(wallet, scope, send, verify, saved),
        retry: m.retry,
        recheck: m.recheck,
    };
}
export type OwnerTx = ReturnType<typeof useOwnerTx>;
