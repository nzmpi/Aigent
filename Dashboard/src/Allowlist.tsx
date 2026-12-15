import { useQueryClient } from "@tanstack/react-query";
import type { Hex } from "viem";
import { isAllowed, mined, setRecipient } from "./chain.ts";
import { short, type Intent } from "./intent.ts";
import { refused } from "./PaymentCard.tsx";
import { Spinner } from "./ui.tsx";
import type { Wallet } from "./wallet.ts";

export interface Tx {
    step: "wallet" | "pending" | "saved" | "failed" | "unknown";
    hash?: Hex;
    want?: boolean;
    text?: string;
}

/**
 * Adds or removes the checked payment's (token, recipient) as an owner transaction. `allowed` is the contract's
 * own answer, and only that answer, read again after the transaction, counts as saved. The page keeps `tx`, so the
 * hash outlives this component.
 */
export function Allowlist({
    intent,
    allowed,
    wallet,
    busy,
    once,
    tx,
    setTx,
}: {
    intent: Intent;
    allowed: boolean;
    wallet: Wallet;
    busy: boolean;
    once: (f: () => Promise<void>) => void;
    tx?: Tx;
    setTx: (t: Tx) => void;
}) {
    const qc = useQueryClient();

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
    const change = () =>
        once(async () => {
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
            }
            void follow(hash, !allowed); // mining needs no wallet: others may go on
        });

    const open =
        tx?.step === "wallet" ||
        tx?.step === "pending" ||
        tx?.step === "unknown";
    return (
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
            <button
                className="btn btn-ghost px-3.5 text-[13px]"
                aria-disabled={busy || open} // not `disabled`: it would lose the keyboard's focus
                onClick={() => !busy && !open && change()}
            >
                {open && tx.step !== "unknown" && <Spinner />}
                {allowed ? "Remove from allowlist" : "Add to allowlist"}
            </button>
            <span role="status" className="text-muted">
                {tx?.step === "wallet" ? (
                    "Waiting for wallet… No window? Open your wallet, or reload this page. After a reload, a change you confirm in the wallet can still go through."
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
                    "Later payments within the caps won't ask you. Doesn't approve this one."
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
