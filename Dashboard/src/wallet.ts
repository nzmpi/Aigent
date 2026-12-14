import { useEffect, useState } from "react";
import type { Address, EIP1193Provider } from "viem";
import { chainIdOf } from "./chain.ts";

interface Found {
    name: string;
    provider: EIP1193Provider;
}
export interface Wallet {
    provider: EIP1193Provider;
    address: Address;
    chainId: number;
}

/** The injected wallets (EIP-6963, else window.ethereum) and the connected one. */
export function useWallet() {
    const [found, setFound] = useState<Found[]>(() => {
        const eth = (window as { ethereum?: EIP1193Provider }).ethereum;
        return eth ? [{ name: "", provider: eth }] : [];
    });
    const [provider, setProvider] = useState<EIP1193Provider>();
    const [address, setAddress] = useState<Address>();
    const [chainId, setChainId] = useState<number>();

    useEffect(() => {
        const add = (e: Event) => {
            const { info, provider } = (
                e as CustomEvent<{
                    info: { name: string };
                    provider: EIP1193Provider;
                }>
            ).detail;
            // An announced wallet has a name, so it replaces the unnamed window.ethereum.
            setFound((f) =>
                f.some((w) => w.name && w.provider === provider)
                    ? f
                    : [
                          ...f.filter((w) => w.name),
                          { name: info.name, provider },
                      ],
            );
        };
        window.addEventListener("eip6963:announceProvider", add);
        window.dispatchEvent(new Event("eip6963:requestProvider"));
        return () =>
            window.removeEventListener("eip6963:announceProvider", add);
    }, []);

    // Follows the wallet: the user can change account or chain there at any time.
    useEffect(() => {
        if (!provider) return;
        const onAccounts = (a: readonly Address[]) => setAddress(a[0]);
        const onChain = (id: string) => setChainId(Number(id));
        provider.on("accountsChanged", onAccounts);
        provider.on("chainChanged", onChain);
        return () => {
            provider.removeListener("accountsChanged", onAccounts);
            provider.removeListener("chainChanged", onChain);
        };
    }, [provider]);

    return {
        found,
        wallet: (provider && address && chainId !== undefined
            ? { provider, address, chainId }
            : undefined) as Wallet | undefined,
        // Throws when the user refuses.
        async connect(p: EIP1193Provider) {
            const [a] = await p.request({ method: "eth_requestAccounts" });
            setChainId(await chainIdOf(p));
            setAddress(a);
            setProvider(() => p);
        },
        // Only forgets it here; the wallet keeps its permission for this site.
        disconnect() {
            setProvider(undefined);
            setAddress(undefined);
        },
    };
}
