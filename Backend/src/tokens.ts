export const ETH_ZERO = "0x" + "00".repeat(20);
// From our own config (D24), never from a token contract: a fake token could call itself USDC. Unknown token: none.
export const tokenInfo = (
    deps: { usdc?: string },
    token: string,
): { symbol?: string; decimals?: number } => {
    const t = token.toLowerCase();
    if (t === ETH_ZERO) return { symbol: "ETH", decimals: 18 };
    if (deps.usdc && t === deps.usdc.toLowerCase())
        return { symbol: "USDC", decimals: 6 };
    return {};
};
