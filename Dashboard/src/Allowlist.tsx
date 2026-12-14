import { useQueryClient } from "@tanstack/react-query";
import { useState, type MutableRefObject } from "react";
import type { Hex } from "viem";
import { isAllowed, mined, setRecipient } from "./chain.ts";
import { short, type Intent } from "./intent.ts";
import { refused } from "./PaymentCard.tsx";
import { Spinner } from "./ui.tsx";
import type { Wallet } from "./wallet.ts";

/**
 * Adds or removes the checked payment's (token, recipient) as an owner transaction. `allowed` is the contract's
 * own answer, and only that answer, read again after the transaction, counts as saved.
 */
export function Allowlist({
    intent,
    allowed,
    wallet,
    lock,
}: {
    intent: Intent;
    allowed: boolean;
    wallet: Wallet;
    lock: MutableRefObject<boolean>;
}) {
    const qc = useQueryClient();
    const [tx, setTx] = useState<{
        step: "wallet" | "pending" | "saved" | "failed" | "unknown";
        hash?: Hex;
        want?: boolean;
        text?: string;
    }>();

    // A wallet can replace or cancel a transaction, so the receipt alone proves nothing.
    async function follow(hash: Hex, want: boolean) {
        setTx({ step: "pending", hash });
        try {
            await mined(wallet.provider, hash);
            const saved = (await isAllowed(wallet.provider, intent)) === want;
            setTx({
                step: saved ? "saved" : "failed",
                text: saved
                    ? want
                        ? "Added to the allowlist"
                        : "Removed from the allowlist"
                    : "Not saved. Nothing changed.",
            });
        } catch {
            setTx({ step: "unknown", hash, want });
        }
        void qc.invalidateQueries({ queryKey: ["chain"] });
    }
    async function change() {
        if (lock.current) return;
        lock.current = true;
        setTx({ step: "wallet" });
        let hash: Hex;
        try {
            hash = await setRecipient(
                wallet.provider,
                wallet.address,
                intent,
                !allowed,
            );
        } catch (e) {
            return setTx({
                step: "failed",
                text: refused(e)
                    ? "Wallet refused. Nothing changed."
                    : "Not saved. Nothing changed.",
            });
        } finally {
            lock.current = false;
        }
        await follow(hash, !allowed);
    }

    const busy = tx?.step === "wallet" || tx?.step === "pending";
    return (
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
            <button
                className="btn btn-ghost px-3.5 text-[13px]"
                aria-disabled={busy || tx?.step === "unknown"}
                onClick={() => !busy && tx?.step !== "unknown" && change()}
            >
                {busy && <Spinner />}
                {allowed ? "Remove from allowlist" : "Add to allowlist"}
            </button>
            <span role="status" className="text-muted">
                {tx?.step === "wallet" ? (
                    "Waiting for wallet…"
                ) : tx?.step === "pending" ? (
                    <>
                        Pending{" "}
                        <span className="font-mono">{short(tx.hash!)}</span>
                    </>
                ) : tx?.step === "saved" ? (
                    <span className="text-ok">{tx.text}</span>
                ) : tx?.step === "failed" ? (
                    <span className="text-danger">{tx.text}</span>
                ) : tx?.step === "unknown" ? (
                    <span className="text-warn">
                        Sent, not confirmed yet{" "}
                        <span className="font-mono">{short(tx.hash!)}</span>
                    </span>
                ) : (
                    "For later payments. Doesn't approve this one."
                )}
            </span>
            {tx?.step === "unknown" && (
                <button
                    className="btn btn-ghost px-3.5 text-[13px]"
                    onClick={() => follow(tx.hash!, tx.want!)}
                >
                    Check again
                </button>
            )}
        </div>
    );
}
