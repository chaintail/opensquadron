/**
 * Tools 1 and 2 (PLAN section 3.7 steps 1 and 2): the treasury from chain, then prices and pool depth from
 * CoinGecko. Without a CoinGecko reading the agent advises and proposes nothing, so a failed or absent
 * CoinGecko answer is recorded as a gap, never replaced with another provider's figure.
 */
import type { Address, Exact, MarketData, PoolLiquidity, Reading } from "@opensquadron/contracts";
import type { NamedReading } from "@opensquadron/contracts/agentic";
import { checkedTreasuryTime, compare } from "@opensquadron/risk";
import type { MarketRead, TreasuryRead, TreasurySource, VenueRead } from "./types.ts";

/** The wrapped SOL mint: pools of native SOL are listed under it. */
export const WRAPPED_SOL_MINT: Address = "So11111111111111111111111111111111111111112";
/** USDC on Solana. */
export const USDC_MINT: Address = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

export const DEFAULT_MAX_AGE_MS = 60_000;

/** The mint a pool lists for a held asset. */
export function poolMint(asset: Address | "SOL"): Address {
  return asset === "SOL" ? WRAPPED_SOL_MINT : asset;
}

/** Reads the squadron, its vault holdings and its venue positions. */
export async function readTreasury(source: TreasurySource, multisig: Address, now: () => number = Date.now): Promise<TreasuryRead> {
  const started = now();
  const snapshot = await source.snapshot(multisig);
  if (snapshot.multisig !== multisig) throw new Error("Treasury snapshot does not match the request.");
  const [holdings, venue] = await Promise.all([
    source.balancesWithEvidence ? source.balancesWithEvidence(snapshot)
      : source.balances(snapshot).then(balances => ({ balances, observedAt: started })),
    source.positionsWithEvidence ? source.positionsWithEvidence(snapshot)
      : source.positions(snapshot).then((positions): VenueRead => ({ positions, observedAt: started })),
  ]);
  const at = now();
  const observedAt = Math.min(checkedTreasuryTime({ observedAt: started }, at),
    checkedTreasuryTime(holdings, at), checkedTreasuryTime(venue, at),
    ...(venue.idleEquity ?? []).map(row => checkedTreasuryTime(row, at)));
  return { snapshot, balances: holdings.balances, positions: venue.positions, observedAt,
    ...(venue.idleEquity !== undefined ? { idleEquity: venue.idleEquity } : {}) };
}

function message(error: unknown): string {
  // A market adapter may put an endpoint or a response body in its exception.
  return error instanceof Error && /^CoinGecko HTTP [45]\d\d$/.test(error.message) ? error.message : "request failed";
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
  const empty = (gap: string): MarketRead => ({ provider: null, prices: {}, pools: {}, gaps: [gap], observedAt: now() });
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
  const observedAt = now();
  if (Object.keys(kept).length === 0) return { provider: null, prices: {}, pools: {}, gaps: [...gaps, "CoinGecko returned no usable price."], observedAt };
  return { provider: "coingecko", prices: kept, pools, gaps, observedAt, ...(market.attribution ? { attribution: market.attribution } : {}) };
}

function current(reading: { observedAt: number; sourceAt?: number; stale?: boolean }, now: number, maxAgeMs: number) {
  try {
    checkedTreasuryTime(reading, now, Math.min(maxAgeMs, DEFAULT_MAX_AGE_MS));
    return true;
  } catch { return false; }
}

/** True when a reading is fresh enough to act on. */
export function usable(reading: Reading<Exact> | undefined, now: number, maxAgeMs: number): reading is Reading<Exact> {
  if (!reading || reading.source !== "coingecko" || !current(reading, now, maxAgeMs)) return false;
  try { return compare(reading.value, "0") > 0; }
  catch { return false; }
}

/** Pool rows fresh enough to size on. */
export function freshPools(rows: readonly PoolLiquidity[] | undefined, now: number, maxAgeMs: number): PoolLiquidity[] {
  return (rows ?? []).filter((row) => row.source === "coingecko" && current(row, now, maxAgeMs));
}

/** The run inputs with their provenance: vault amounts, prices and pool reserves. */
export function namedInputs(treasury: TreasuryRead, market: MarketRead, now: number, maxAgeMs: number): NamedReading[] {
  const out: NamedReading[] = [];
  const stale = !current(treasury, now, maxAgeMs);
  for (const b of treasury.balances) {
    if (b.holder !== "vault") continue;
    out.push({
      name: `vault.${b.vaultIndex}.${b.asset.mint}.amount`, value: b.amount, source: "chain",
      observedAt: treasury.observedAt, slot: treasury.snapshot.slot, stale,
    });
  }
  for (const row of treasury.idleEquity ?? []) {
    out.push({ name: `${row.venue}.${row.account}.idleEquityUsd`, value: row.valueUsd, source: row.venue,
      observedAt: row.observedAt, slot: row.slot, stale: stale || !current(row, now, maxAgeMs) });
  }
  for (const p of treasury.positions) {
    const values = { collateralUsd: p.collateralUsd, notionalUsd: p.notionalUsd, markPrice: p.markPrice,
      unrealizedPnlUsd: p.unrealizedPnlUsd, accruedFeesUsd: p.accruedFeesUsd, equityUsd: p.equityUsd };
    for (const [field, value] of Object.entries(values)) {
      if (value === undefined) continue;
      out.push({ name: `${p.venue}.${p.account}.${p.symbol}.${field}`, value, source: p.venue,
        observedAt: treasury.observedAt, stale });
    }
  }
  for (const [asset, reading] of Object.entries(market.prices).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const { endpoint: _endpoint, ...evidence } = reading;
    out.push({ ...evidence, name: `price.${asset}`, stale: !usable(reading, now, maxAgeMs) });
  }
  for (const asset of Object.keys(market.pools).sort()) {
    for (const row of market.pools[asset] ?? []) {
      const fresh = current(row, now, maxAgeMs);
      out.push({ name: `pool.${row.pool}.reserveUsd`, value: row.reserveUsd, source: row.source, observedAt: row.observedAt, stale: !fresh });
    }
  }
  return out;
}
