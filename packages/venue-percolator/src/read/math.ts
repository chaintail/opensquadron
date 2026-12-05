import { divide, multiply } from '@opensquadron/risk';
import { ADL_ONE, MAX_PRICE, SIDE } from '../../vendor/constants.ts';
import { cloneMkt, clonePfl, legEffQty, marginWithFloor, simSettleLeg, unsettledPnl } from '../../vendor/settlement.ts';
import type { MktState, PflState, LegState } from '../../vendor/settlement.ts';

/** At the protocol boundary all integers remain bigint; decimal operations use risk. */
export const exact = (atoms: bigint, places = 6) => divide(atoms.toString(), (10n ** BigInt(places)).toString(), { places, rounding: 'towardZero' });
export function atoms(value: string): bigint {
  const scaled = multiply(value, '1000000');
  if (!/^-?\d+$/.test(scaled)) throw new Error('Amount exceeds six decimal places');
  return BigInt(scaled);
}
export const ratio = (a: bigint, b: bigint) => b > 0n ? divide(a.toString(), b.toString(), { places: 12, rounding: 'floor' }) : '0';

/** Frozen ADL/funding estimate. PnL uses protocol floor-gain / ceil-loss rounding. */
export function atPrice(m: MktState, price: bigint): MktState {
  const shift = price - m.markPrice;
  const kStep = (adl: bigint, delta: bigint) => delta >= 0n ? adl * delta / ADL_ONE : -((adl * -delta + ADL_ONE - 1n) / ADL_ONE);
  return { ...m, markPrice: price, kLong: m.kLong + kStep(m.adlLong, shift), kShort: m.kShort + kStep(m.adlShort, -shift) };
}

/** Refresh siblings before the target, preserving the per-leg locked-margin firewall. */
export function marginAt(p: PflState, index: number, markets: ReadonlyMap<string, MktState>, slot: bigint, price?: bigint) {
  const portfolio = clonePfl(p), leg = portfolio.legs.find(l => l.index === index);
  if (!leg) throw new Error('Leg missing');
  const src = markets.get(leg.market);
  if (!src) throw new Error('Market missing');
  const m = price === undefined ? cloneMkt(src) : atPrice(src, price);
  const siblings = portfolio.legs.filter(l => l.index !== index && l.side !== SIDE.FLAT);
  siblings.sort((a, b) => {
    const ma = markets.get(a.market), mb = markets.get(b.market);
    if (!ma || !mb) throw new Error('Sibling market missing');
    const pa = unsettledPnl(ma, a), pb = unsettledPnl(mb, b);
    return pa > pb ? -1 : pa < pb ? 1 : a.index - b.index;
  });
  for (const sibling of siblings) {
    const sm = markets.get(sibling.market);
    if (!sm) throw new Error('Sibling market missing');
    const state = sibling.market === leg.market ? m : cloneMkt(sm);
    simSettleLeg(state, portfolio, sibling, slot, true);
  }
  const result = simSettleLeg(m, portfolio, leg, slot, true);
  const equity = portfolio.capital + leg.lockedMm + leg.posPnl;
  return { equity, mm: leg.cachedMm, im: leg.cachedIm, liquidatable: result.shortfall > 0n || equity < leg.cachedMm };
}

/** Price atoms at the first unsafe boundary; 0 means no crossing in [1, MAX_PRICE]. */
export function liquidationPrice(p: PflState, leg: LegState, markets: ReadonlyMap<string, MktState>, slot: bigint): bigint {
  const m = markets.get(leg.market);
  if (!m) throw new Error('Market missing');
  const unsafe = (price: bigint) => marginAt(p, leg.index, markets, slot, price).liquidatable;
  if (unsafe(m.markPrice)) return m.markPrice;
  const long = leg.side === SIDE.LONG, end = long ? 1n : MAX_PRICE;
  if (!unsafe(end)) return 0n;
  let safe = m.markPrice, danger = end;
  while ((safe > danger ? safe - danger : danger - safe) > 1n) {
    const mid = (safe + danger) / 2n;
    if (unsafe(mid)) danger = mid; else safe = mid;
  }
  return danger;
}
export const initialMargin = (m: MktState, leg: LegState) => marginWithFloor(legEffQty(m, leg), m.markPrice, m.imBps, m.minMm);

/**
 * Conservative inward slippage limit in USD6 atoms shared by quote() and buildOpen()/buildClose().
 * A buy's upper bound rounds down (floor); a sell's lower bound rounds up (ceil) so the limit never
 * exceeds the caller's maxSlippageBps band by even one atom.
 */
export function slippageLimitAtoms(reference: bigint, slippageBps: number, buy: boolean): bigint {
  if (reference <= 0n) throw new RangeError('Reference price must be positive');
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 10000) {
    throw new RangeError('Invalid slippage');
  }
  const factor = (buy ? 10000 + slippageBps : 10000 - slippageBps).toString();
  return BigInt(divide(multiply(reference.toString(), factor), '10000', { places: 0, rounding: buy ? 'floor' : 'ceil' }));
}

export function isWithinSlippageBand(price: bigint, reference: bigint, slippageBps: number, buy: boolean): boolean {
  if (price <= 0n || reference <= 0n) return false;
  const bound = slippageLimitAtoms(reference, slippageBps, buy);
  return buy ? (price >= reference && price <= bound) : (price <= reference && price >= bound);
}
