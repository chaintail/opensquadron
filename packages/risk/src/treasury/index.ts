/**
 * @opensquadron/risk / treasury
 *
 * Runway, concentration and liquidity-adjusted value. Every figure is an exact decimal string;
 * each division names its precision and rounding at the call site. Pool data arrives as the contract's
 * `PoolLiquidity` rows, so the figures here are projections of the readings the caller supplies.
 */
import type { Address, Exact, PoolLiquidity, ValuedBalance } from "@opensquadron/contracts";
import { add, compare, divide, multiply, normalize, subtract, sum } from "../exact/index.ts";

export type TreasuryRounding = "towardZero" | "awayFromZero" | "floor" | "ceil" | "halfEven";
export interface TreasuryPrecision { places: number; rounding: TreasuryRounding }

/** Pool reserves are quoted per pool; `bps` is a whole number from 0 through 10000. */
const BPS_SCALE: Exact = "10000";

function requireNonNegative(value: Exact, label: string): Exact {
  if (compare(value, "0") < 0) throw new RangeError(`${label} cannot be negative`);
  return normalize(value);
}

function valueOf(balance: ValuedBalance): Exact {
  if (balance.valueUsd === undefined) throw new RangeError(`Missing valuation for ${balance.asset.mint}`);
  return normalize(balance.valueUsd);
}

function bpsToExact(bps: number): Exact {
  if (!Number.isSafeInteger(bps) || bps < 0 || bps > 10000) throw new RangeError("Basis points must be an integer from 0 through 10000");
  return BigInt(bps).toString();
}

// ---- runway ----

/**
 * Liquid reserves: the USD value of vault-held balances whose mint the caller lists as liquid
 * (cash-like assets such as stablecoins). Venue equity and unlisted assets are not reserves.
 * Unpriced liquid balances fail instead of understating reserves.
 */
export function calculateLiquidReserves(balances: readonly ValuedBalance[], liquidMints: readonly Address[]): Exact {
  const liquid = new Set(liquidMints);
  return sum(balances.filter((b) => b.holder === "vault" && liquid.has(b.asset.mint)).map(valueOf));
}

/**
 * Months of spend the liquid reserves cover. Zero monthly spend has no finite runway, so the result is
 * `undefined`. Callers pass a rounding; `floor` never overstates runway.
 */
export function calculateRunwayMonths(
  liquidReservesUsd: Exact,
  monthlySpendUsd: Exact,
  options: TreasuryPrecision,
): Exact | undefined {
  const reserves = requireNonNegative(liquidReservesUsd, "Liquid reserves");
  const spend = requireNonNegative(monthlySpendUsd, "Monthly spend");
  if (compare(spend, "0") === 0) return undefined;
  return divide(reserves, spend, options);
}

// ---- concentration ----

/**
 * Share of NAV per asset, largest first (ties by asset). Holdings group by the mapped underlying when the
 * mint is in the map (a staked-SOL mint maps to "SOL"), otherwise by mint; beta is not applied because the
 * figure is a share of NAV by what is held. Vault holdings and venue equity both count, as they do in NAV.
 * Nonempty input requires positive NAV; shares of an empty treasury are an empty list.
 */
export function calculateConcentration(
  balances: readonly ValuedBalance[],
  options: TreasuryPrecision,
  assetMap: Readonly<Record<string, { asset: string }>> = {},
): { asset: string; sharePct: Exact }[] {
  if (balances.length === 0) return [];
  const nav = sum(balances.map(valueOf));
  if (compare(nav, "0") <= 0) throw new RangeError("Concentration requires positive NAV");
  const totals = new Map<string, Exact>();
  for (const balance of balances) {
    const mapped = Object.hasOwn(assetMap, balance.asset.mint) ? assetMap[balance.asset.mint]!.asset : balance.asset.mint;
    if (!mapped) throw new TypeError("Concentration asset cannot be empty");
    totals.set(mapped, add(totals.get(mapped) ?? "0", valueOf(balance)));
  }
  return [...totals.entries()]
    .map(([asset, value]) => ({ asset, value, sharePct: divide(multiply(value, "100"), nav, options) }))
    .sort((a, b) => compare(b.value, a.value) || (a.asset < b.asset ? -1 : a.asset > b.asset ? 1 : 0))
    .map(({ asset, sharePct }) => ({ asset, sharePct }));
}

// ---- liquidity-adjusted value ----

/**
 * The token-side reserve, in USD, across every supplied pool that holds the mint. A pool row carries its
 * total reserve in USD; the pool is read as balanced, so the token side is half. Splitting a sale across
 * pools in proportion to their depth gives each the same impact, which equals one pool with the summed reserve.
 */
export function tokenSideReserveUsd(pools: readonly PoolLiquidity[], mint: Address): Exact {
  const sides = pools
    .filter((pool) => pool.baseMint === mint || pool.quoteMint === mint)
    .map((pool) => requireNonNegative(pool.reserveUsd, "Pool reserve"));
  return divide(sum(sides), "2", { places: 8, rounding: "floor" });
}

/**
 * Price impact in basis points of selling `saleUsd` of the mint into the pools (constant product):
 * sale / (token-side reserve + sale). Rounded up so the impact is never understated. With no depth the
 * impact is the whole 10000. A zero sale has zero impact.
 */
export function calculatePoolImpactBps(saleUsd: Exact, pools: readonly PoolLiquidity[], mint: Address): Exact {
  const sale = requireNonNegative(saleUsd, "Sale value");
  if (compare(sale, "0") === 0) return "0";
  const reserve = tokenSideReserveUsd(pools, mint);
  return divide(multiply(sale, BPS_SCALE), add(reserve, sale), { places: 4, rounding: "ceil" });
}

/**
 * What a holding of `valueUsd` (at mark) realises if sold into the pools: value * reserve / (reserve + value).
 * Never above mark value; strictly below it for any positive holding. Rounded down at eight places.
 * A mint with no pool depth realises nothing.
 */
export function calculateLiquidityAdjustedUsd(valueUsd: Exact, pools: readonly PoolLiquidity[], mint: Address): Exact {
  const value = requireNonNegative(valueUsd, "Holding value");
  if (compare(value, "0") === 0) return "0";
  const reserve = tokenSideReserveUsd(pools, mint);
  return divide(multiply(value, reserve), add(reserve, value), { places: 8, rounding: "floor" });
}

/**
 * The largest sale, in USD at mark, whose impact stays within `maxImpactBps`: reserve * b / (10000 - b).
 * Rounded down. A cap of 10000 has no finite bound and is refused; a cap of zero allows nothing.
 */
export function calculateMaxSaleUsd(maxImpactBps: number, pools: readonly PoolLiquidity[], mint: Address): Exact {
  const cap = bpsToExact(maxImpactBps);
  if (compare(cap, BPS_SCALE) >= 0) throw new RangeError("Impact cap must be below 10000 basis points");
  const reserve = tokenSideReserveUsd(pools, mint);
  return divide(multiply(reserve, cap), subtract(BPS_SCALE, cap), { places: 8, rounding: "floor" });
}

/**
 * Sets `liquidityAdjustedUsd` on each vault holding whose mint has an entry in `poolsByMint`, beside its
 * unchanged mark value. Holdings without an entry keep no adjustment (unknown, not equal to mark).
 * The input rows are not modified. Rows without a valuation stay without an adjustment.
 */
export function applyLiquidityAdjustment(
  balances: readonly ValuedBalance[],
  poolsByMint: Readonly<Record<string, readonly PoolLiquidity[]>>,
): ValuedBalance[] {
  return balances.map((balance) => {
    const { liquidityAdjustedUsd: _previous, ...rest } = balance;
    const mint = balance.asset.mint;
    if (balance.holder !== "vault" || balance.valueUsd === undefined || !Object.hasOwn(poolsByMint, mint)) return rest;
    return { ...rest, liquidityAdjustedUsd: calculateLiquidityAdjustedUsd(balance.valueUsd, poolsByMint[mint]!, mint) };
  });
}

/** NAV with each holding at its liquidity-adjusted value where one is set, otherwise at mark. */
export function calculateLiquidityAdjustedNav(balances: readonly ValuedBalance[]): Exact {
  return sum(balances.map((b) => b.liquidityAdjustedUsd !== undefined ? normalize(b.liquidityAdjustedUsd) : valueOf(b)));
}
