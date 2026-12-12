import type { Exact, ExposureLine, PerpPosition, RiskReport, SquadronOverview, SquadronSnapshot, ValuedBalance } from "@opensquadron/contracts";
import { abs, calculateExposure, calculateLiquidReserves, calculateNav, compare, divide, multiply, sum } from "@opensquadron/risk";
import { KEYLESS_ASSETS } from "@opensquadron/market/keyless";
import { outdated } from "../market/prices.ts";
import { unavailable } from "./errors.ts";
import { LIQUID_STABLE_MINTS, VERIFIED_USDT_MINT, verifiedToken } from "./tokens.ts";

export interface PortfolioInput {
  snapshot: SquadronSnapshot;
  balances: ValuedBalance[];
  positions: PerpPosition[];
  pendingCount: number;
  now: number;
  monthlySpendUsd?: Exact;
}

/** Treasury-specific liquidity, venue equity and stress assumptions must come from the caller. */
export interface TreasuryProjection {
  liquidReservesUsd: Exact;
  marginUsePct: Exact;
  stress: RiskReport["stress"];
}

const rounding = { places: 8, rounding: "halfEven" } as const;
const share = (value: Exact, nav: Exact) => compare(nav, "0") === 0 ? "0" : divide(multiply(value, "100"), nav, rounding);

/** A balance counts toward NAV only with a fresh price and a dollar value. */
export function isValued(b: ValuedBalance, at: number): boolean {
  return !!b.price && !outdated(b.price, at) && compare(b.price.value, "0") > 0 && b.valueUsd !== undefined;
}

/**
 * The input with only valued balances, for projections that value every row (the treasury
 * projection). An unlisted vault token without a fresh price (no feed, or a stale one) is left out of
 * NAV, exposure and reserves; it stays in the overview without a dollar value, as useBalances shows it.
 */
export function valuedInput(input: PortfolioInput): PortfolioInput {
  return { ...input, balances: input.balances.filter(b => isValued(b, input.now)) };
}

function withoutValue(b: ValuedBalance): ValuedBalance {
  const { valueUsd: _value, sharePct: _share, liquidityAdjustedUsd: _liquid, ...rest } = b;
  return rest;
}

/** Margin equity funds the treasury but does not represent another USDC spot position. */
export function treasuryExposure(balances: ValuedBalance[], positions: PerpPosition[], nav: Exact): ExposureLine[] {
  if (compare(nav, "0") <= 0) {
    if (compare(nav, "0") === 0 && !positions.length) return [];
    unavailable("Exposure ratios require positive treasury equity.");
  }
  const spot = balances.filter(b => b.holder === "vault");
  const betaMap: Record<string, { asset: string; beta: Exact }> = Object.fromEntries(
    KEYLESS_ASSETS.map(a => [a.mint, { asset: a.symbol, beta: "1" }]),
  );
  betaMap.SOL = { asset: "SOL", beta: "1" };
  betaMap[VERIFIED_USDT_MINT] = { asset: "USDT", beta: "1" };
  if (compare(calculateNav(spot), "0") > 0) {
    return calculateExposure(spot, positions, betaMap, rounding).map(row => ({ ...row, navSharePct: share(row.netUsd, nav) }));
  }
  return [...new Set(positions.map(p => p.symbol))].sort().map(asset => {
    const legs = positions.filter(p => p.symbol === asset);
    const perpUsd = sum(legs.map(p => p.side === "long" ? p.notionalUsd : multiply(p.notionalUsd, "-1")));
    return { asset, spotUsd: "0", perpUsd, netUsd: perpUsd, grossUsd: sum(legs.map(p => abs(p.notionalUsd))), navSharePct: share(perpUsd, nav) };
  });
}

export function portfolio(input: PortfolioInput, treasury?: TreasuryProjection): { overview: SquadronOverview; risk: RiskReport } {
  const { snapshot, positions, pendingCount, now, monthlySpendUsd } = input;
  // A listed asset (SOL, a verified token) or venue equity without a fresh price means a price or venue
  // read is down and NAV would be materially wrong, so the read stops. An unlisted token without a
  // price (a long-tail mint) is shown without a dollar value and left out of NAV.
  if (input.balances.some(b => !isValued(b, now) && (b.holder !== "vault" || verifiedToken(b.asset.mint) !== undefined))) {
    unavailable("Fresh prices are required to value every listed balance");
  }
  const balances = input.balances.filter(b => isValued(b, input.now));
  if (positions.length && !treasury) unavailable("Venue margin and liquidity projections are required for treasury risk");
  const navUsd = calculateNav(balances);
  const exposure = treasuryExposure(balances, positions, navUsd);
  // Liquid reserves count vault-held verified stablecoins (cash-like assets), never venue equity or unlisted mints.
  const liquidReservesUsd = treasury?.liquidReservesUsd ?? calculateLiquidReserves(balances, LIQUID_STABLE_MINTS);
  if (monthlySpendUsd !== undefined && compare(monthlySpendUsd, "0") < 0) throw new RangeError("Monthly spend cannot be negative");
  const spend = monthlySpendUsd === undefined ? {} : { monthlySpendUsd,
    ...(compare(monthlySpendUsd, "0") > 0 ? { runwayMonths: divide(liquidReservesUsd, monthlySpendUsd, rounding) } : {}) };
  const valued = input.balances.map(b => isValued(b, now) ? { ...b, sharePct: share(b.valueUsd!, navUsd) } : withoutValue(b));
  const overview: SquadronOverview = { snapshot, balances: valued, navUsd, liquidReservesUsd, ...spend, exposure, pendingCount, observedAt: now };
  const concentration = exposure.map(e => ({ asset: e.asset, sharePct: share(abs(e.netUsd), navUsd) }));
  return { overview, risk: { navUsd, liquidReservesUsd, ...spend, exposure,
    concentration,
    leverage: compare(navUsd, "0") === 0 ? "0" : divide(sum(exposure.map(e => abs(e.grossUsd))), navUsd, rounding),
    marginUsePct: treasury?.marginUsePct ?? "0", heldAtVenuesUsd: sum(balances.filter(b => b.holder !== "vault").map(b => b.valueUsd!)),
    stress: treasury?.stress ?? [], observedAt: now } };
}
