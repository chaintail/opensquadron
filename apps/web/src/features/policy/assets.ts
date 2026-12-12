import { TOKEN_PROGRAM_IDS } from "@opensquadron/contracts";
import type { Exact, PoolLiquidity, ValuedBalance } from "@opensquadron/contracts";
import { shortKey } from "@opensquadron/ui-web";
import { DEFAULT_STABLE_ASSETS } from "@opensquadron/policy";
import { add, compare, fromRaw, multiply } from "@opensquadron/risk";
import { verifiedToken } from "../../data/live/tokens.ts";
import type { Quote } from "../../data/market/prices.ts";
import { assetName, comparePriceExpiry, outdated, positive, quote } from "../../data/market/prices.ts";
import { deepestPoolUsd, tailValue } from "./model.ts";

/** Live reads verify the account and mint owners before building AssetRef. Reject conflicting
 * program hints from other providers and never upgrade a balance based on its ticker. */
export function displayAsset(balance: Pick<ValuedBalance, "asset">): string {
  const { asset } = balance;
  let owner: string | undefined;
  for (const source of [asset, balance]) {
    for (const field of ["tokenProgram", "tokenProgramId", "mintProgram", "program", "programId"]) {
      if (!(field in source)) continue;
      const value: unknown = Reflect.get(source, field);
      if (typeof value !== "string" || !TOKEN_PROGRAM_IDS.some(id => id === value) || asset.mint === "SOL" ||
          (owner !== undefined && value !== owner)) {
        return asset.mint === "SOL" ? "Unknown native asset" : shortKey(asset.mint);
      }
      owner = value;
    }
  }
  if (asset.mint === "SOL" && asset.decimals !== 9) return "Unknown native asset";
  return assetName(asset);
}

export function displayAssets(balances: readonly ValuedBalance[]) {
  const labels = new Map<string, { symbol: string; decimals: number }>();
  for (const b of balances) {
    const { mint, decimals } = b.asset;
    const symbol = displayAsset(b);
    const prior = labels.get(mint);
    if (prior && (prior.symbol !== symbol || prior.decimals !== decimals)) {
      labels.set(mint, { symbol: mint === "SOL" ? "Unknown native asset" : shortKey(mint), decimals: -1 });
    } else labels.set(mint, { symbol, decimals });
  }
  return labels;
}

export interface Held {
  symbol: string;
  mint: string;
  amount: Exact | null;
  fallback: Quote | null;
}

/** Keep exact vault units for the displayed quote. An old balance valuation can have a different mark. */
export function heldAssets(balances: readonly ValuedBalance[], now: number): Held[] {
  const labels = displayAssets(balances);
  const rows = new Map<string, Held>();
  for (const b of balances) {
    if (b.holder !== "vault") continue;
    const { mint, decimals } = b.asset;
    const symbol = labels.get(mint)?.symbol ?? shortKey(mint);
    const row = rows.get(mint) ?? { symbol, mint, amount: "0", fallback: null };
    try {
      const known = verifiedToken(mint);
      row.amount = row.amount === null || labels.get(mint)?.decimals !== decimals || (known && (known.decimals !== decimals || symbol !== assetName(b.asset)))
        ? null : add(row.amount, fromRaw(b.amount, decimals));
    } catch { row.amount = null; }
    const fallback = quote(b.price);
    if (fallback && (!row.fallback || comparePriceExpiry(fallback, row.fallback, now) < 0)) row.fallback = fallback;
    rows.set(mint, row);
  }
  return [...rows.values()];
}

export function priceLine(held: Held, input: unknown, pools: readonly PoolLiquidity[], now: number) {
  const { mint, symbol, amount } = held;
  const price = quote(input);
  const depth = new Map<string, PoolLiquidity>();
  for (const pool of pools) {
    if ((pool.baseMint !== mint && pool.quoteMint !== mint) || pool.baseMint === pool.quoteMint ||
      !positive(pool.reserveUsd) || outdated({ ...pool, stale: false }, now)) continue;
    const prior = depth.get(pool.pool);
    if (!prior || compare(pool.reserveUsd, prior.reserveUsd) < 0) depth.set(pool.pool, pool);
  }
  const list = [...depth.values()];
  const longTail = !DEFAULT_STABLE_ASSETS.includes(symbol) && symbol !== "SOL" && symbol !== "WSOL";
  const tail = longTail && amount !== null && price && !outdated(price, now)
    ? tailValue(multiply(amount, price.value), list, mint) : null;
  return { symbol, mint, price, poolUsd: deepestPoolUsd(list), tail };
}
