import type { Exact, PerpPosition, RiskReport, SquadronOverview, SquadronSnapshot, ValuedBalance } from "@opensquadron/contracts";
import type { IdleVenueEquity } from "@opensquadron/risk";
import { abs, calculateLiquidReserves, calculateTreasuryValuation, compare, divide, multiply, sum } from "@opensquadron/risk";
import { KEYLESS_ASSETS } from "@opensquadron/market/keyless";
import { outdated } from "../market/prices.ts";
import { venueTotals } from "./equity.ts";
import { unavailable } from "./errors.ts";
import { LIQUID_STABLE_MINTS, VERIFIED_USDC_MINT, VERIFIED_USDT_MINT, verifiedToken } from "./tokens.ts";

export interface PortfolioInput {
  snapshot: SquadronSnapshot;
  balances: ValuedBalance[];
  positions: PerpPosition[];
  idleEquity?: readonly IdleVenueEquity[];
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
  return !!b.price && !outdated(b.price, at, 60_000) && compare(b.price.value, "0") > 0 && b.valueUsd !== undefined;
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

const betaMap: Record<string, { asset: string; beta: Exact }> = Object.fromEntries(
  KEYLESS_ASSETS.map(a => [a.mint, { asset: a.symbol, beta: "1" }]),
);
betaMap.SOL = { asset: "SOL", beta: "1" };
betaMap[VERIFIED_USDT_MINT] = { asset: "USDT", beta: "1" };

/** Only vault tokens are repriced from raw units. Synthetic venue rows show a signed
 * account value and must reconcile with the actual positions before any projection. */
export function treasuryValue({ snapshot, balances, positions, now, idleEquity = [] }: PortfolioInput) {
  const idle = new Map(idleEquity.map(t => [t.owner + ":" + t.venue, t]));
  if (idle.size !== idleEquity.length) unavailable("Duplicate Phoenix margin evidence.");
  const spot = balances.filter(b => b.holder === "vault");
  const accounts = new Map<string, PerpPosition[]>();
  for (const p of positions) {
    const key = p.owner + ":" + p.venue;
    const rows = accounts.get(key) ?? [];
    rows.push(p);
    accounts.set(key, rows);
  }
  for (const b of balances) {
    if (!snapshot.vaults.some(v => b.owner === v.address && b.vaultIndex === v.index) || !isValued(b, now)) {
      unavailable("Fresh values from the squadron’s own vaults are required.");
    }
    if (b.holder === "vault") continue;
    const key = b.owner + ":" + b.holder;
    const trader = idle.get(key);
    if (trader) {
      if (accounts.has(key) || b.asset.mint !== VERIFIED_USDC_MINT || b.asset.decimals !== 6 ||
          b.price?.source !== trader.venue || b.price.value !== "1" || b.price.slot !== trader.slot ||
          b.price.observedAt !== trader.observedAt || b.amount !== trader.amount ||
          b.valueUsd !== trader.valueUsd) unavailable("The margin shown differs from the Phoenix trader account.");
      idle.delete(key);
      continue;
    }
    const rows = accounts.get(key);
    const totals = rows && venueTotals(rows);
    if (!totals || compare(totals.equity, b.valueUsd!) !== 0) {
      unavailable("A reported venue balance differs from the position evidence.");
    }
    accounts.delete(key);
  }
  if (idle.size) unavailable("Missing Phoenix margin balance.");
  if (accounts.size) unavailable("Missing venue equity for an open position.");
  // A newly created vault has a zero SOL row and no exposure shares to compute.
  const empty = !positions.length && !idleEquity.length && spot.every(b => b.amount === "0");
  let value: ReturnType<typeof calculateTreasuryValuation>;
  try {
    value = calculateTreasuryValuation(snapshot, empty ? [] : spot, positions, now, betaMap, rounding, idleEquity);
  } catch {
    return unavailable("Treasury equity cannot be reconciled. Check prices, venue positions and fees.");
  }
  if (spot.some((b, i) => compare(b.valueUsd!, value.balances[i]?.valueUsd ?? "0"))) {
    unavailable("Vault holdings changed. Refresh balances before using this valuation.");
  }
  return value;
}

/** A fresh squadron needs no SOL quote to show how to fund it. Require the native
 * zero row for every vault and no other holdings, venue accounts or positions. */
function isUnfunded({ balances, positions, snapshot, idleEquity }: PortfolioInput): boolean {
  return positions.length === 0 && !idleEquity?.length && snapshot.vaults.length > 0 && balances.length === snapshot.vaults.length &&
    snapshot.vaults.every(v => balances.some(b => b.holder === "vault" && b.owner === v.address && b.vaultIndex === v.index &&
      b.asset.mint === "SOL" && b.asset.decimals === 9 && b.amount === "0" && (b.valueUsd === undefined || b.valueUsd === "0")));
}

export function portfolio(input: PortfolioInput, treasury?: TreasuryProjection): { overview: SquadronOverview; risk: RiskReport } {
  const { snapshot, positions, pendingCount, now, monthlySpendUsd } = input;
  // A listed asset (SOL, a verified token) or venue equity without a fresh price means a price or venue
  // read is down and NAV would be materially wrong, so the read stops. An unlisted token without a
  // price (a long-tail mint) is shown without a dollar value and left out of NAV.
  if (!isUnfunded(input) && input.balances.some(b => !isValued(b, now) && (b.holder !== "vault" || verifiedToken(b.asset.mint) !== undefined))) {
    unavailable("Fresh prices are required to value every listed balance");
  }
  const balances = input.balances.filter(b => isValued(b, input.now));
  if (positions.length && !treasury) unavailable("Venue margin and liquidity projections are required for treasury risk");
  const { navUsd, exposure, heldAtVenuesUsd } = treasuryValue({ ...input, balances });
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
    marginUsePct: treasury?.marginUsePct ?? "0", heldAtVenuesUsd,
    stress: treasury?.stress ?? [], observedAt: now } };
}
