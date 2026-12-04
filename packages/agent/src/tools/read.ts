/**
 * Tools 1 and 2 (PLAN section 3.7 steps 1 and 2): the treasury from chain, then prices and pool depth from
 * CoinGecko. Without a CoinGecko reading the agent advises and proposes nothing, so a failed or absent
 * CoinGecko answer is recorded as a gap, never replaced with another provider's figure.
 */
import type { Address, Exact, MarketData, PoolLiquidity, Reading } from "@opensquadron/contracts";
import type { NamedReading } from "@opensquadron/contracts/agentic";
import type { MarketRead, TreasuryRead, TreasurySource } from "./types.ts";

/** The wrapped SOL mint: pools of native SOL are listed under it. */
export const WRAPPED_SOL_MINT: Address = "So11111111111111111111111111111111111111112";
/** USDC on Solana. */
export const USDC_MINT: Address = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

export const DEFAULT_MAX_AGE_MS = 120_000;

/** The mint a pool lists for a held asset. */
export function poolMint(asset: Address | "SOL"): Address {
  return asset === "SOL" ? WRAPPED_SOL_MINT : asset;
}

/** Reads the squadron, its vault holdings and its venue positions. */
export async function readTreasury(source: TreasurySource, multisig: Address, now: () => number = Date.now): Promise<TreasuryRead> {
  const snapshot = await source.snapshot(multisig);
  const [balances, positions] = await Promise.all([source.balances(snapshot), source.positions(snapshot)]);
  return { snapshot, balances, positions, observedAt: now() };
}

function message(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "request failed";
}

/**
 * Prices for `assets` and pool depth for `poolAssets` from CoinGecko. `market` must be the CoinGecko
 * adapter; anything else, or no adapter, gives a read with provider `null` and no figures.
 */
export async function readCoinGecko(
  market: MarketData | undefined,
  assets: readonly (Address | "SOL")[],
  poolAssets: readonly (Address | "SOL")[],
  now: () => number = Date.now,
): Promise<MarketRead> {
  const observedAt = now();
  const empty = (gap: string): MarketRead => ({ provider: null, prices: {}, pools: {}, gaps: [gap], observedAt });
  if (market === undefined) return empty("No CoinGecko adapter is configured.");
  if (market.id !== "coingecko") return empty(`Prices came from ${market.id}, not CoinGecko.`);
  const unique = [...new Set(assets)];
  let prices: Record<string, Reading<Exact>>;
  try {
    prices = await market.prices(unique);
  } catch (error) {
    return empty(`CoinGecko prices: ${message(error)}.`);
  }
  const gaps: string[] = [];
  const kept: Record<string, Reading<Exact>> = {};
  for (const asset of unique) {
    const reading = Object.hasOwn(prices, asset) ? prices[asset] : undefined;
    if (reading === undefined) gaps.push(`CoinGecko has no price for ${asset}.`);
    else if (reading.source !== "coingecko") gaps.push(`The price for ${asset} did not come from CoinGecko.`);
    else kept[asset] = reading;
  }
  const pools: Record<string, PoolLiquidity[]> = {};
  for (const asset of [...new Set(poolAssets)]) {
    try {
      const rows = await market.pools(poolMint(asset));
      pools[asset] = rows.filter((row) => row.source === "coingecko");
      if (pools[asset].length === 0) gaps.push(`CoinGecko lists no pool for ${asset}.`);
    } catch (error) {
      gaps.push(`CoinGecko pools for ${asset}: ${message(error)}.`);
    }
  }
  if (Object.keys(kept).length === 0) return { provider: null, prices: {}, pools: {}, gaps: [...gaps, "CoinGecko returned no usable price."], observedAt };
  return { provider: "coingecko", prices: kept, pools, gaps, observedAt, ...(market.attribution ? { attribution: market.attribution } : {}) };
}

/** True when a reading is fresh enough to act on. */
export function usable(reading: Reading<Exact> | undefined, now: number, maxAgeMs: number): reading is Reading<Exact> {
  if (reading === undefined || reading.stale || reading.source !== "coingecko") return false;
  const at = reading.sourceAt ?? reading.observedAt;
  return now - at <= maxAgeMs && at <= now;
}

/** Pool rows fresh enough to size on. */
export function freshPools(rows: readonly PoolLiquidity[] | undefined, now: number, maxAgeMs: number): PoolLiquidity[] {
  return (rows ?? []).filter((row) => row.source === "coingecko" && row.observedAt <= now && now - row.observedAt <= maxAgeMs);
}

/** The run inputs with their provenance: vault amounts, prices and pool reserves. */
export function namedInputs(treasury: TreasuryRead, market: MarketRead, now: number, maxAgeMs: number): NamedReading[] {
  const out: NamedReading[] = [];
  for (const b of treasury.balances) {
    if (b.holder !== "vault") continue;
    out.push({
      name: `vault.${b.vaultIndex}.${b.asset.mint}.amount`, value: b.amount, source: "chain",
      observedAt: treasury.observedAt, slot: treasury.snapshot.slot, stale: false,
    });
  }
  for (const [asset, reading] of Object.entries(market.prices).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    out.push({ ...reading, name: `price.${asset}`, stale: !usable(reading, now, maxAgeMs) });
  }
  for (const asset of Object.keys(market.pools).sort()) {
    for (const row of market.pools[asset] ?? []) {
      const fresh = row.observedAt <= now && now - row.observedAt <= maxAgeMs;
      out.push({ name: `pool.${row.pool}.reserveUsd`, value: row.reserveUsd, source: row.source, observedAt: row.observedAt, stale: !fresh });
    }
  }
  return out;
}
