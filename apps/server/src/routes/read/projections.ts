import type { Exact, ExposureLine, PerpPosition, RiskReport, SquadronOverview, SquadronSnapshot, ValuedBalance } from '@opensquadron/contracts';
import { keylessAsset } from '@opensquadron/market';
import { abs, add, calculateExposure, calculateNav, calculateStress, compare, divide, multiply, subtract, sum, valueBalance } from '@opensquadron/risk';
import { checkedTime } from './evidence.ts';

const precision = { places: 8, rounding: 'halfEven' } as const;
const pct = (part: Exact, total: Exact) => compare(total, '0') > 0 ? divide(multiply(part, '100'), total, precision) : '0';

/** Phoenix repeats one margin account across markets. Sum its signed funding and PnL,
 * count its collateral once, and never subtract an unincurred close fee. */
function accountValues(positions: PerpPosition[]) {
  const accounts = new Map<string, PerpPosition[]>();
  for (const p of positions) {
    if (p.pending && p.pending.state !== 'filled') throw new Error('Unresolved position settlement');
    if (!p.symbol || [p.markPrice, p.notionalUsd, p.sizeBase].some(x => compare(x, '0') <= 0)) throw new Error('Incomplete position');
    if (p.venue === 'jupiter' && (compare(p.collateralUsd, '0') < 0 || compare(p.accruedFeesUsd ?? '0', '0') < 0)) throw new Error('Invalid Jupiter fees or collateral');
    const rows = accounts.get(p.account) ?? [];
    if (rows.some(r => p.venue !== 'phoenix' || r.venue !== p.venue || r.owner !== p.owner ||
      compare(r.collateralUsd, p.collateralUsd) !== 0 || r.symbol === p.symbol)) throw new Error('Conflicting margin account');
    rows.push(p);
    accounts.set(p.account, rows);
  }
  return [...accounts.values()].map(rows => {
    const collateral = rows[0]!.collateralUsd;
    const reported = rows.flatMap(r => r.equityUsd === undefined ? [] : [r.equityUsd]);
    const computed = rows.every(r => r.accruedFeesUsd !== undefined)
      ? add(collateral, sum(rows.map(r => subtract(r.unrealizedPnlUsd, r.accruedFeesUsd!)))) : undefined;
    const equity = computed ?? reported[0];
    if (equity === undefined || reported.some(x => compare(x, equity) !== 0)) throw new Error('Missing or inconsistent account equity');
    return { equity, collateral };
  });
}

/** Position equity is added once; position notional is exposure, never treasury value. */
export function projectTreasury(snapshot: SquadronSnapshot, inputs: ValuedBalance[], positions: PerpPosition[], pendingCount: number, observedAt: number, monthlySpendUsd?: Exact): { overview: SquadronOverview; risk: RiskReport } {
  const balances = inputs.map(valueBalance);
  if (balances.some(b => b.holder !== 'vault' || !snapshot.vaults.some(v => v.index === b.vaultIndex && v.address === b.owner))) throw new Error('Expected holdings from a squadron vault');
  for (const balance of balances) {
    if (!balance.price || compare(balance.price.value, '0') <= 0) throw new Error('Fresh positive prices are required');
    checkedTime(balance.price, observedAt);
  }
  const vaultNav = calculateNav(balances);
  const accounts = accountValues(positions);
  const heldAtVenuesUsd = sum(accounts.map(a => a.equity));
  const navUsd = add(vaultNav, heldAtVenuesUsd);
  if (compare(navUsd, '0') < 0) throw new Error('Treasury equity is negative');
  // A display symbol cannot promote an unknown mint into SOL exposure or stable reserves.
  const betaMap = Object.fromEntries(balances.flatMap(b => {
    const known = keylessAsset(b.asset.mint);
    return known ? [[b.asset.mint, { asset: known.symbol, beta: '1' }]] : [];
  }));
  let exposure: ExposureLine[];
  if (compare(vaultNav, '0') > 0) exposure = calculateExposure(balances, positions, betaMap, precision);
  else {
    // The shared helper requires positive spot NAV. A treasury may hold only venue equity.
    const symbols = [...new Set(positions.map(p => p.symbol))].sort();
    exposure = symbols.map(asset => {
      const legs = positions.filter(p => p.symbol === asset);
      const perpUsd = sum(legs.map(p => p.side === 'short' ? multiply(p.notionalUsd, '-1') : p.notionalUsd));
      return { asset, spotUsd: '0', perpUsd, netUsd: perpUsd, grossUsd: sum(legs.map(p => abs(p.notionalUsd))), navSharePct: '0' };
    });
  }
  exposure = exposure.map(e => ({ ...e, navSharePct: pct(e.netUsd, navUsd) }));
  const liquidReservesUsd = sum(balances.filter(b => keylessAsset(b.asset.mint)?.symbol === 'USDC').map(b => b.valueUsd!));
  const spending = monthlySpendUsd === undefined ? {} : {
    monthlySpendUsd,
    ...(compare(monthlySpendUsd, '0') > 0 ? { runwayMonths: divide(liquidReservesUsd, monthlySpendUsd, precision) } : {}),
  };
  const overview: SquadronOverview = {
    snapshot, balances: balances.map(b => ({ ...b, sharePct: pct(b.valueUsd!, navUsd) })),
    navUsd, liquidReservesUsd, ...spending, exposure, pendingCount, observedAt,
  };
  const notional = sum(positions.map(p => p.notionalUsd));
  const risk: RiskReport = {
    navUsd, liquidReservesUsd, ...spending, exposure,
    concentration: exposure.map(e => ({ asset: e.asset, sharePct: pct(abs(e.netUsd), navUsd) })),
    leverage: compare(navUsd, '0') > 0 ? divide(sum(exposure.map(e => e.grossUsd)), navUsd, precision) : '0',
    marginUsePct: pct(sum(accounts.map(a => a.collateral)), navUsd), heldAtVenuesUsd,
    stress: compare(navUsd, '0') > 0 ? calculateStress(navUsd, exposure, [
      { scenario: 'Market down 20%', moves: Object.fromEntries(exposure.filter(e => e.asset !== 'USDC' && e.asset !== 'USDT').map(e => [e.asset, '-20'])) },
      { scenario: 'Market up 20%', moves: Object.fromEntries(exposure.filter(e => e.asset !== 'USDC' && e.asset !== 'USDT').map(e => [e.asset, '20'])) },
    ], precision) : [], observedAt,
  };
  if (compare(navUsd, '0') === 0 && compare(notional, '0') > 0) throw new Error('Exposure ratios require positive equity');
  return { overview, risk };
}
