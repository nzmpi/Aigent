import { useQuery } from "@tanstack/react-query";
import { useRef } from "react";
import { useApproval, type Row } from "./api.ts";
import { CHAIN, readChain } from "./chain.ts";
import {
    deadlineOk,
    decodeIntent,
    formatAmount,
    matches,
    plain,
    sameIntent,
    type Intent,
} from "./intent.ts";
import type { Wallet } from "./wallet.ts";

/**
 * One payment with the page's own checks. `intent` is what would be signed: decoded from the typed data, equal to
 * what the API says elsewhere, and unchanged since it was first shown. `chain` is read through the wallet.
 */
export function usePayment(row: Row | undefined, id?: string, wallet?: Wallet) {
    const query = useApproval(id);
    const d = query.data;
    const first = useRef<{ id: string; intent: Intent }>(undefined);

    let intent = d ? decodeIntent(d.typed_data, CHAIN.id) : null;
    if (
        intent &&
        (!matches(intent, d!) ||
            (row && !matches(intent, row)) ||
            (first.current &&
                first.current.id === id &&
                !sameIntent(first.current.intent, intent)))
    )
        intent = null;
    if (id && intent && first.current?.id !== id)
        first.current = { id, intent };

    const rightChain = wallet?.chainId === CHAIN.id;
    const chain = useQuery({
        queryKey: ["chain", id, wallet?.address, wallet?.chainId],
        queryFn: () => readChain(wallet!.provider, intent!),
        enabled: !!intent && rightChain,
        refetchInterval: 5_000,
    });
    // After a failed read the old answer proves nothing.
    const c = chain.isError ? undefined : chain.data;
    const isOwner = c && c.owner === wallet?.address.toLowerCase();

    const tokenDiffers =
        c &&
        d?.decimals !== undefined &&
        (d.decimals !== c.decimals || d.symbol !== c.symbol);
    const mismatch =
        !!d &&
        (!intent ||
            tokenDiffers ||
            // Past deadlines are the simulation's to report.
            (c && intent.deadline > c.time && !deadlineOk(intent, c.time)));
    const problem = mismatch
        ? "Request doesn't match. Don't sign."
        : d?.state !== "awaiting_approval"
          ? null
          : !d.simulation || chain.isError
            ? "Node offline. Can't check this payment."
            : !d.simulation.ok
              ? `Would fail onchain: ${plain(d.simulation.error ?? "reverted")}`
              : null;

    const decimals = c?.decimals ?? d?.decimals;
    const symbol = plain(c?.symbol ?? d?.symbol ?? "units").slice(0, 12);
    return {
        query,
        chain: c,
        refetch: () =>
            Promise.all([
                query.refetch(),
                intent && rightChain && chain.refetch(),
            ]),
        // Never sign on a mismatch.
        intent: mismatch ? null : intent,
        problem,
        isOwner,
        notOwner: c !== undefined && !isOwner,
        symbol,
        amount: (raw: string) => formatAmount(raw, decimals),
        isNew: c ? !c.allowed : d?.new_recipient,
    };
}
export type Payment = ReturnType<typeof usePayment>;
