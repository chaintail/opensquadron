import type { Exact, PerpPosition, RiskReport, SquadronOverview, SquadronSnapshot, ValuedBalance } from '@opensquadron/contracts';
import { keylessAsset } from '@opensquadron/market';
import { abs, calculateStress, calculateTreasuryValuation, compare, divide, multiply, sum } from '@opensquadron/risk';
import type { IdleVenueEquity } from '@opensquadron/risk';

const precision = { places: 8, rounding: 'halfEven' } as const;
const pct = (part: Exact, total: Exact) => compare(total, '0') > 0 ? divide(multiply(part, '100'), total, precision) : '0';

/** Position equity is added once; position notional is exposure, never treasury value. */
export function projectTreasury(
  snapshot: SquadronSnapshot, inputs: ValuedBalance[], positions: PerpPosition[], pendingCount: number,
  observedAt: number, monthlySpendUsd?: Exact, idleEquity?: readonly IdleVenueEquity[],
): { overview: SquadronOverview; risk: RiskReport } {
  // A display symbol cannot promote an unknown mint into SOL exposure or stable reserves.
  const betaMap = Object.fromEntries(inputs.flatMap(b => {
    const known = keylessAsset(b.asset.mint);
    return known ? [[b.asset.mint, { asset: known.symbol, beta: '1' }]] : [];
  }));
  const { balances, navUsd, heldAtVenuesUsd, collateralUsd, exposure } =
    calculateTreasuryValuation(snapshot, inputs, positions, observedAt, betaMap, precision, idleEquity);
  const liquidReservesUsd = sum(balances.filter(b => keylessAsset(b.asset.mint)?.symbol === 'USDC').map(b => b.valueUsd!));
  const spending = monthlySpendUsd === undefined ? {} : {
    monthlySpendUsd,
    ...(compare(monthlySpendUsd, '0') > 0 ? { runwayMonths: divide(liquidReservesUsd, monthlySpendUsd, precision) } : {}),
  };
  const overview: SquadronOverview = {
    snapshot, balances: balances.map(b => ({ ...b, sharePct: pct(b.valueUsd!, navUsd) })),
    navUsd, liquidReservesUsd, ...spending, exposure, pendingCount, observedAt,
  };
  const risk: RiskReport = {
    navUsd, liquidReservesUsd, ...spending, exposure,
    concentration: exposure.map(e => ({ asset: e.asset, sharePct: pct(abs(e.netUsd), navUsd) })),
    leverage: compare(navUsd, '0') > 0 ? divide(sum(exposure.map(e => e.grossUsd)), navUsd, precision) : '0',
    marginUsePct: pct(collateralUsd, navUsd), heldAtVenuesUsd,
    stress: compare(navUsd, '0') > 0 ? calculateStress(navUsd, exposure, [
      { scenario: 'Market down 20%', moves: Object.fromEntries(exposure.filter(e => e.asset !== 'USDC' && e.asset !== 'USDT').map(e => [e.asset, '-20'])) },
      { scenario: 'Market up 20%', moves: Object.fromEntries(exposure.filter(e => e.asset !== 'USDC' && e.asset !== 'USDT').map(e => [e.asset, '20'])) },
    ], precision) : [], observedAt,
  };
  return { overview, risk };
}
