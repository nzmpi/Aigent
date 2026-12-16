import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import type { Hex } from "viem";
import { mined } from "./chain.ts";
import { refused } from "./PaymentCard.tsx";
import type { Wallet } from "./wallet.ts";

/** Where one owner transaction is. `scope` says which control started it. */
export interface Step {
    scope: string;
    step: "wallet" | "pending" | "saved" | "failed" | "unknown";
    hash?: Hex;
    text?: string;
}

/**
 * One owner transaction at a time. `send` builds and sends it from values read through the wallet, `verify` reads the
 * chain again: "saved" only when the contract itself answers as wanted. A wallet can replace or cancel a transaction,
 * so a receipt alone proves nothing.
 */
export function useOwnerTx(wallet?: Wallet) {
    const qc = useQueryClient();
    const [step, setStep] = useState<Step>();
    const lock = useRef(false);
    const last = useRef<() => void>();
    const check = useRef<() => Promise<void>>();

    const refresh = () =>
        void Promise.all(
            ["agents", "recipients", "policy", "allowed", "key", "owns"].map(
                (k) => qc.invalidateQueries({ queryKey: [k] }),
            ),
        );

    async function run(
        scope: string,
        send: () => Promise<Hex>,
        verify: () => Promise<boolean>,
        saved: string,
    ) {
        if (lock.current || !wallet) return;
        lock.current = true;
        last.current = () => void run(scope, send, verify, saved);
        setStep({ scope, step: "wallet" });
        const settle = async (hash: Hex) => {
            setStep({ scope, step: "pending", hash });
            try {
                await mined(wallet.provider, hash);
                const ok = await verify();
                setStep(
                    ok
                        ? { scope, step: "saved", text: saved }
                        : {
                              scope,
                              step: "failed",
                              text: "Not saved. Nothing changed.",
                          },
                );
            } catch {
                check.current = () => settle(hash);
                setStep({ scope, step: "unknown", hash });
            }
            refresh();
        };
        try {
            let hash: Hex;
            try {
                hash = await send();
            } catch (e) {
                return setStep({
                    scope,
                    step: "failed",
                    text: refused(e)
                        ? "Wallet refused. Nothing sent."
                        : "Not saved. Nothing changed.",
                });
            }
            await settle(hash);
        } finally {
            lock.current = false;
        }
    }
    return {
        step,
        busy: step?.step === "wallet" || step?.step === "pending",
        run,
        retry: () => last.current?.(),
        recheck: () => void check.current?.(),
        clear: () => setStep(undefined),
    };
}
export type OwnerTx = ReturnType<typeof useOwnerTx>;
