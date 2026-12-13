import type { Address } from "@opensquadron/contracts";
import { KEYLESS_ASSETS, WRAPPED_SOL_MINT, keylessAsset } from "@opensquadron/market/keyless";
import { DEFAULT_STABLE_ASSETS } from "@opensquadron/policy";

export interface VerifiedToken {
  readonly mint: Address | "SOL";
  readonly symbol: string;
  readonly name: string;
  readonly decimals: number;
}

const KEYLESS_METADATA: Readonly<Record<(typeof KEYLESS_ASSETS)[number]["symbol"], { name: string; decimals: number }>> = {
  SOL: { name: "Wrapped SOL", decimals: 9 },
  USDC: { name: "USD Coin", decimals: 6 },
  BTC: { name: "Wrapped BTC", decimals: 8 },
  ETH: { name: "Wrapped ETH", decimals: 8 },
};

/** Pinned USDC mint, sourced once from `@opensquadron/market/keyless`. */
export const VERIFIED_USDC_MINT: Address = keylessAsset("USDC")!.mint;
export const VERIFIED_USDT_MINT: Address = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
export { WRAPPED_SOL_MINT };

const ENTRIES: readonly VerifiedToken[] = [
  { mint: "SOL", symbol: "SOL", name: "Solana", decimals: 9 },
  ...KEYLESS_ASSETS.map((asset): VerifiedToken => ({
    mint: asset.mint,
    symbol: asset.symbol,
    name: KEYLESS_METADATA[asset.symbol].name,
    decimals: KEYLESS_METADATA[asset.symbol].decimals,
  })),
  // https://solscan.io/token/octo82drBEdm8CSDaEKBymVn86TBtgmPnDdmE64PTqJ
  { mint: "octo82drBEdm8CSDaEKBymVn86TBtgmPnDdmE64PTqJ", symbol: "OTK", name: "Octokn", decimals: 9 },
  { mint: VERIFIED_USDT_MINT, symbol: "USDT", name: "Tether USD", decimals: 6 },
];

export const VERIFIED_TOKENS: ReadonlyMap<Address | "SOL", VerifiedToken> = new Map(
  ENTRIES.map((token) => [token.mint, token]),
);

const STABLE_SYMBOLS = new Set<string>(DEFAULT_STABLE_ASSETS);

/** Verified stablecoin mints counted in liquid reserves (by pinned mint, never by untrusted symbol). */
export const LIQUID_STABLE_MINTS: readonly Address[] = ENTRIES
  .filter((token) => token.mint !== "SOL" && STABLE_SYMBOLS.has(token.symbol))
  .map((token) => token.mint);

export function verifiedToken(mint: string): VerifiedToken | undefined {
  return VERIFIED_TOKENS.get(mint);
}

/**
 * Resolves a verified symbol only when both the pinned mint address and the verified on-chain mint
 * decimals agree. Unlisted mints return `undefined` so callers show their shortened address and unknown state.
 */
export function verifiedSymbol(mint: string, onChainDecimals: number): string | undefined {
  const token = VERIFIED_TOKENS.get(mint);
  if (!token || token.decimals !== onChainDecimals) return undefined;
  return token.symbol;
}
