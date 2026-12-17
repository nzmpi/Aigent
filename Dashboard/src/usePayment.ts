import { useQuery } from "@tanstack/react-query";
import { useRef } from "react";
import { useApproval, type Row } from "./api.ts";
import { CHAIN, readChain, tokenInfo } from "./chain.ts";
import { checkIntent, formatAmount, type Intent } from "./intent.ts";
import { judge } from "./judge.ts";
import type { Wallet } from "./wallet.ts";

/**
 * One payment with the page's own checks. `intent` is what would be signed: decoded from the typed data, equal to
 * what the API says elsewhere, and unchanged since it was first shown. `chain` is read through the wallet.
 */
export function usePayment(row: Row | undefined, id?: string, wallet?: Wallet) {
    const query = useApproval(id);
    const d = query.data;
    const seen = useRef(new Map<string, Intent>());
    const checked =
        id && d ? checkIntent(seen.current, id, d, row, CHAIN.id) : null;

    const rightChain = wallet?.chainId === CHAIN.id;
    const chain = useQuery({
        queryKey: ["chain", id, wallet?.address, wallet?.chainId],
        queryFn: () => readChain(wallet!.provider, checked!),
        enabled: !!checked && rightChain,
        refetchInterval: 5_000,
    });
    // After a failed read the old answer proves nothing.
    const c = chain.isError ? undefined : chain.data;
    const v = d && judge(d, checked, c, chain.isError, wallet?.address);

    // Only the pinned USDC and ETH have a name and a scale: not the backend, not the token's own answers.
    const info = d && tokenInfo(d.token);
    const decimals = info?.decimals;
    const symbol = info?.symbol ?? "units";
    return {
        query,
        chain: c,
        refetch: () =>
            Promise.all([
                query.refetch(),
                checked && rightChain && chain.refetch(),
            ]),
        intent: v?.intent ?? null,
        problem: v?.problem,
        isOwner: v?.isOwner,
        notOwner: v?.isOwner === false,
        canSign: !!v?.canSign,
        // The last answer, also after a failed read: an allowlist change on its way must stay in sight.
        allowlist:
            chain.data?.owner === wallet?.address.toLowerCase()
                ? chain.data
                : undefined,
        symbol,
        amount: (raw: string) => formatAmount(raw, decimals),
        isNew: c ? !c.allowed : d?.new_recipient,
    };
}
export type Payment = ReturnType<typeof usePayment>;
