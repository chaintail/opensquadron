/**
 * Tool 4a (PLAN section 3.7 step 4): size a rebalance swap that restores a rule, capped by the pool-impact cap.
 *
 * Pools are read as constant product with a token-side reserve R (`@opensquadron/risk` treasury helpers):
 * selling s USD at mark realises s * R / (R + s) and moves the pool by s / (R + s). The sale that restores
 * a rule is solved exactly against that model and rounded up to cents. The pool-impact cap bounds each
 * proposal: when the restoring sale is larger than the cap allows, it is split into equal tranches and
 * this proposal sells the first; the next run sizes again from the treasury as it then stands.
 */
import type { AssetRef, Exact, PoolLiquidity, U64, ValuedBalance } from "@opensquadron/contracts";
import type { Policy } from "@opensquadron/contracts/agentic";
import {
  add, calculateLiquidityAdjustedUsd, calculateMaxSaleUsd, calculatePoolImpactBps, compare, divide, fromRaw, multiply,
  normalize, quantize, subtract, toRaw, tokenSideReserveUsd,
} from "@opensquadron/risk";
import { assetKey } from "./assess.ts";
import type { Assessment } from "./assess.ts";
import { SHOWN_PLACES, USD_PLACES, WORK_PLACES, bpsFraction, percent, sqrtCeil } from "./exact.ts";
import { freshPools, poolMint, usable } from "./read.ts";
import type { MarketRead, SaleSize } from "./types.ts";

export interface SaleContext {
  policy: Policy;
  assessment: Assessment;
  market: MarketRead;
  quote: AssetRef;
  slippageBps: number;
  now: number;
  maxAgeMs: number;
}

// The read-only simulator can size a concentration sale without fabricating a signed policy.
type SizingBalance = Pick<ValuedBalance, "vaultIndex" | "asset" | "amount" | "valueUsd" | "price">;
type ConcentrationContext = Omit<SaleContext, "policy" | "assessment"> & {
  policy: Pick<Policy, "maxSingleAssetPct" | "maxPoolImpactBps">;
  assessment: Pick<Assessment, "valueByAsset" | "navUsd"> & { balances: SizingBalance[] };
};

export type SaleResult = { ok: true; sale: SaleSize } | { ok: false; reason: string };

const CENT = "0.01";
const ceilCents = (v: Exact) => quantize(v, { places: USD_PLACES, rounding: "ceil" });
const floorCents = (v: Exact) => quantize(v, { places: USD_PLACES, rounding: "floor" });

/**
 * The smallest sale s (USD at mark, in cents) after which the asset's share of NAV is at most `m`, with NAV
 * reduced by the pool's price impact: v - s <= m * (N - s^2 / (R + s)). Multiplied out, the boundary is the
 * positive root of (1 - m) s^2 + (R - v + m N) s + R (m N - v) = 0.
 */
export function concentrationSaleUsd(valueUsd: Exact, navUsd: Exact, maxPct: number, reserveUsd: Exact): Exact {
  const m = divide(String(maxPct), "100", { places: 6, rounding: "towardZero" });
  const restores = (s: Exact) => {
    const left = multiply(subtract(valueUsd, s), add(reserveUsd, s));
    const right = subtract(multiply(multiply(m, navUsd), add(reserveUsd, s)), multiply(m, multiply(s, s)));
    return compare(left, right) <= 0;
  };
  if (restores("0")) return "0";
  const a = subtract("1", m);
  const b = add(subtract(reserveUsd, valueUsd), multiply(m, navUsd));
  const c = multiply(reserveUsd, subtract(multiply(m, navUsd), valueUsd));
  const disc = subtract(multiply(b, b), multiply("4", multiply(a, c)));
  const root = divide(subtract(sqrtCeil(disc, WORK_PLACES), b), multiply("2", a), { places: WORK_PLACES, rounding: "ceil" });
  let s = ceilCents(root);
  // The root is rounded up twice, so it restores; the loop only guards the rounding argument.
  for (let i = 0; i < 100 && !restores(s); i++) s = add(s, CENT);
  if (!restores(s)) throw new Error("concentrationSaleUsd: no restoring sale found");
  return s;
}

/**
 * The smallest sale s (USD at mark, in cents) whose pool proceeds s * R / (R + s) reach `neededUsd`, or null
 * when the pools cannot realise that much at any size (needed >= R).
 */
export function proceedsSaleUsd(neededUsd: Exact, reserveUsd: Exact): Exact | null {
  if (compare(neededUsd, "0") <= 0) return "0";
  if (compare(neededUsd, reserveUsd) >= 0) return null;
  let s = ceilCents(divide(multiply(neededUsd, reserveUsd), subtract(reserveUsd, neededUsd), { places: WORK_PLACES, rounding: "ceil" }));
  const reaches = (x: Exact) => compare(multiply(x, subtract(reserveUsd, neededUsd)), multiply(neededUsd, reserveUsd)) >= 0;
  for (let i = 0; i < 100 && !reaches(s); i++) s = add(s, CENT);
  return s;
}

/** The vault holding of `asset` with the largest value, and its fresh pools. */
function holdingOf(ctx: ConcentrationContext, asset: string): { row: SizingBalance; pools: PoolLiquidity[]; reserve: Exact } | { reason: string } {
  const rows = ctx.assessment.balances
    .filter((b) => assetKey(b.asset.mint) === asset)
    .sort((a, b) => compare(b.valueUsd!, a.valueUsd!) || a.vaultIndex - b.vaultIndex);
  const row = rows[0];
  if (row === undefined) return { reason: `No vault holds ${asset}.` };
  const pools = freshPools(ctx.market.pools[row.asset.mint], ctx.now, ctx.maxAgeMs);
  if (pools.length === 0) return { reason: `No fresh CoinGecko pool for ${asset}.` };
  const reserve = tokenSideReserveUsd(pools, poolMint(row.asset.mint));
  if (compare(reserve, "0") <= 0) return { reason: `The CoinGecko pools for ${asset} have no depth.` };
  return { row, pools, reserve };
}

/**
 * Splits `saleUsd` of `row` under the pool-impact cap and sizes the first tranche exactly in raw units.
 * `effect` gives the rule's figures after the tranche from its USD value at mark and its proceeds.
 */
function tranche(
  ctx: ConcentrationContext, rule: string, asset: string, row: SizingBalance, pools: PoolLiquidity[], wantedUsd: Exact,
  effect: (trancheUsd: Exact, proceedsUsd: Exact) => Record<string, Exact>,
): SaleResult {
  const mint = poolMint(row.asset.mint);
  const price = row.price!;
  const holdingUsd = floorCents(row.valueUsd!);
  const limitedByHolding = compare(wantedUsd, holdingUsd) > 0;
  const saleUsd = limitedByHolding ? holdingUsd : normalize(wantedUsd);
  if (compare(saleUsd, "0") <= 0) return { ok: false, reason: `The ${asset} holding is below one cent.` };
  const capBps = ctx.policy.maxPoolImpactBps;
  // A cap of 10000 bps bounds nothing: the whole sale is one tranche.
  const capUsd = capBps >= 10000 ? saleUsd : floorCents(calculateMaxSaleUsd(capBps, pools, mint));
  if (compare(capUsd, "0") <= 0) return { ok: false, reason: `The pool-impact cap of ${capBps} bps allows no sale of ${asset}.` };
  const tranches = Number(divide(saleUsd, capUsd, { places: 0, rounding: "ceil" }));
  // Equal tranches: saleUsd / n <= capUsd, and capUsd is whole cents, so the rounded-up tranche stays within it.
  const target = tranches === 1 ? saleUsd : divide(saleUsd, String(tranches), { places: USD_PLACES, rounding: "ceil" });
  const units = divide(target, price.value, { places: row.asset.decimals, rounding: "floor" });
  let sellAmount: U64 = toRaw(units, row.asset.decimals, "floor");
  if (BigInt(sellAmount) > BigInt(row.amount)) sellAmount = row.amount;
  if (sellAmount === "0") return { ok: false, reason: `A tranche of ${asset} is below one unit.` };
  const trancheUsd = multiply(fromRaw(sellAmount, row.asset.decimals), price.value);
  const poolImpactBps = calculatePoolImpactBps(trancheUsd, pools, mint);
  if (compare(poolImpactBps, String(capBps)) > 0) throw new Error(`tranche impact ${poolImpactBps} bps is above the ${capBps} bps cap`);
  const proceedsUsd = calculateLiquidityAdjustedUsd(trancheUsd, pools, mint);
  const quotePrice = ctx.market.prices[ctx.quote.mint];
  if (!usable(quotePrice, ctx.now, ctx.maxAgeMs)) return { ok: false, reason: `No fresh CoinGecko price for ${assetKey(ctx.quote.mint)}.` };
  const floorUsd = multiply(proceedsUsd, subtract("1", bpsFraction(ctx.slippageBps)));
  const minBuyAmount = toRaw(divide(floorUsd, quotePrice.value, { places: ctx.quote.decimals, rounding: "floor" }), ctx.quote.decimals, "floor");
  if (minBuyAmount === "0") return { ok: false, reason: `A tranche of ${asset} buys less than one unit of ${assetKey(ctx.quote.mint)}.` };
  return {
    ok: true,
    sale: {
      rule, asset, sell: row.asset, vaultIndex: row.vaultIndex, saleUsd, capUsd, tranches, sellAmount,
      trancheUsd: normalize(trancheUsd), poolImpactBps, proceedsUsd, minBuyAmount, limitedByHolding,
      effect: {
        ...effect(trancheUsd, proceedsUsd),
        saleUsd, trancheUsd: normalize(trancheUsd), tranches: String(tranches), capUsd, poolImpactBps, proceedsUsd,
      },
    },
  };
}

/** A sale that brings `asset` back under the single-asset cap. */
export function sizeConcentrationSale(ctx: ConcentrationContext, asset: string): SaleResult {
  const { assessment, policy } = ctx;
  const held = holdingOf(ctx, asset);
  if ("reason" in held) return { ok: false, reason: held.reason };
  const value = assessment.valueByAsset[asset] ?? "0";
  const wanted = concentrationSaleUsd(value, assessment.navUsd, policy.maxSingleAssetPct, held.reserve);
  if (compare(wanted, "0") <= 0) return { ok: false, reason: `${asset} is within the single-asset cap.` };
  return tranche(ctx, `singleAsset:${asset}`, asset, held.row, held.pools, wanted, (trancheUsd, proceedsUsd) => ({
    [`singleAsset:${asset}`]: percent(subtract(value, trancheUsd), add(subtract(assessment.navUsd, trancheUsd), proceedsUsd), "ceil"),
  }));
}

/**
 * Sales that raise liquid reserves to the runway floor, one per asset that can fund it, largest holding
 * first. Cash is never sold for cash.
 */
export function sizeRunwaySales(ctx: SaleContext): { sales: SaleSize[]; reasons: string[] } {
  const { assessment, policy } = ctx;
  const spend = normalize(policy.monthlySpendUsd);
  const reserves = assessment.risk.liquidReservesUsd;
  const needed = subtract(multiply(String(policy.minRunwayMonths), spend), reserves);
  if (compare(spend, "0") <= 0 || compare(needed, "0") <= 0) return { sales: [], reasons: ["Runway is at or above its floor."] };
  const stable = new Set(assessment.stableAssets);
  const candidates = Object.entries(assessment.valueByAsset)
    .filter(([key]) => !stable.has(key))
    .sort(([ka, a], [kb, b]) => compare(b, a) || (ka < kb ? -1 : ka > kb ? 1 : 0))
    .map(([key]) => key);
  const sales: SaleSize[] = [];
  const reasons: string[] = [];
  if (candidates.length === 0) reasons.push("Runway: the vaults hold no asset to sell for cash.");
  for (const asset of candidates) {
    const held = holdingOf(ctx, asset);
    if ("reason" in held) {
      reasons.push(`Runway: ${held.reason}`);
      continue;
    }
    const wanted = proceedsSaleUsd(needed, held.reserve) ?? held.row.valueUsd!;
    const r = tranche(ctx, "runway", asset, held.row, held.pools, wanted, (_trancheUsd, proceedsUsd) => ({
      runway: divide(add(reserves, proceedsUsd), spend, { places: SHOWN_PLACES, rounding: "floor" }),
    }));
    if (r.ok) sales.push(r.sale);
    else reasons.push(`Runway: ${r.reason}`);
  }
  return { sales, reasons };
}

/** The decoded amount of a raw figure, for comparison with a plan's decoded swap action. */
export function units(raw: U64, decimals: number): Exact {
  return fromRaw(raw, decimals);
}

