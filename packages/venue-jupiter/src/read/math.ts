/** Protocol equations in wire USD6 / token units, using shared exact helpers for position math.
 * Independently implemented from the equations cited in README.md. Every division names its rounding.
 */
import { abs as absolute, add, compare, divide, multiply, subtract, sum } from '@opensquadron/risk';
import type { Custody, Position } from './accounts.ts';
export const USD = 1_000_000n, BPS = 10_000n, RATE = 1_000_000_000n;
export const max = (a: bigint, b: bigint) => a > b ? a : b;
export const min = (a: bigint, b: bigint) => a < b ? a : b;
export const abs = (a: bigint) => a < 0n ? -a : a;
export function ceilDiv(n: bigint, d: bigint) {
  if (n < 0n || d <= 0n) throw new Error('Invalid unsigned ceiling division');
  return (n + d - 1n) / d;
}
export function exact(n: bigint, decimals = 6): string {
  const scale = 10n ** BigInt(decimals), value = abs(n);
  const fraction = (value % scale).toString().padStart(decimals, '0').replace(/0+$/, '');
  return `${n < 0n ? '-' : ''}${value / scale}${fraction ? `.${fraction}` : ''}`;
}
export function usd6(value: string): bigint {
  if (!/^(0|[1-9][0-9]*)(\.[0-9]{1,6})?$/.test(value)) throw new Error('USD amount requires at most six decimal places');
  const [whole, fraction = ''] = value.split('.');
  const result = BigInt(whole!) * USD + BigInt(fraction.padEnd(6, '0'));
  if (result > 18446744073709551615n) throw new Error('USD amount exceeds u64');
  return result;
}
export function pnl(p: Position, markUsd6: bigint) {
  if (p.sizeUsd === 0n) return 0n;
  if (p.price === 0n || markUsd6 <= 0n) throw new Error('Invalid position price');
  const change = p.side === 'long' ? subtract(markUsd6.toString(), p.price.toString())
    : subtract(p.price.toString(), markUsd6.toString());
  return BigInt(divide(multiply(p.sizeUsd.toString(), change), p.price.toString(), { places: 0, rounding: 'towardZero' }));
}
export function hourlyBorrow(c: Custody, borrowCurve = false): bigint {
  const debt = ceilDiv(max(0n, c.debt - c.borrowLendInterestsAccured), RATE);
  const owned = c.assets.owned + debt, locked = c.assets.locked + debt;
  if (c.fundingRateState.hourlyFundingDbps !== 0n) {
    const rate = (borrowCurve ? c.borrowsFundingRateState : c.fundingRateState).hourlyFundingDbps * RATE / 100_000n;
    return owned > 0n && locked > 0n ? ceilDiv(locked * rate, owned) : 0n;
  }
  const u = owned > 0n && locked > 0n ? locked * RATE / owned : 0n;
  const j = c.jumpRateState, target = j.targetUtilizationRate;
  if (target <= 0n || target >= RATE || j.targetRateBps < j.minRateBps) throw new Error('Invalid borrow curve');
  const annualBps = u <= target
    ? j.minRateBps + ceilDiv((j.targetRateBps - j.minRateBps) * u, target)
    : j.targetRateBps + ceilDiv(max(0n, j.maxRateBps - j.targetRateBps) * (u - target), RATE - target);
  return annualBps * RATE / BPS / 8760n;
}
export function cumulativeInterest(c: Custody, nowSec: bigint) {
  const s = c.fundingRateState;
  return s.cumulativeInterestRate + (nowSec > s.lastUpdate && c.assets.owned > 0n
    ? ceilDiv(hourlyBorrow(c) * (nowSec - s.lastUpdate), 3600n) : 0n);
}
export function borrowFee(p: Position, collateral: Custody, nowSec: bigint) {
  if (p.sizeUsd === 0n) return 0n;
  const delta = cumulativeInterest(collateral, nowSec) - p.cumulativeInterestSnapshot;
  if (delta < 0n) throw new Error('Interest snapshot is newer than custody');
  return ceilDiv(delta * p.sizeUsd, RATE);
}
/** Current minute's signed rolling imbalance; expired buckets are discarded without mutating custody. */
export function imbalance(c: Custody, size: bigint, increase: boolean, nowSec: bigint) {
  const b = c.priceImpactBuffer, change = increase ? size : -size;
  if (b.lastUpdated <= 0n || nowSec - b.lastUpdated >= 60n) return change;
  if (nowSec < b.lastUpdated) throw new Error('Price impact state is in the future');
  const current = Number(nowSec % 60n), last = Number(b.lastUpdated % 60n);
  return b.openInterest.reduce((sum, value, i) => {
    if (i === current) return sum + (last === current ? value + change : change);
    const expired = current > last ? i > last && i < current : current < last && (i > last || i < current);
    return sum + (expired ? 0n : value);
  }, 0n);
}
function sqrtCeil(n: bigint) {
  if (n < 2n) return n;
  let x = 1n << BigInt(Math.ceil(n.toString(2).length / 2));
  for (;;) { const next = (x + n / x) / 2n; if (next >= x) return x * x === n ? x : x + 1n; x = next; }
}
/** Upper bound of ceil((n/d)^f32), with 36 decimal guard digits and all intermediate rounding upward.
 * Repeated square roots support the exact binary fraction of the wire exponent, without floating money.
 */
export function powerCeil(n: bigint, d: bigint, exponent: number) {
  if (!Number.isFinite(exponent) || exponent < 0 || exponent > 8 || n < d || d <= 0n) throw new Error('Unsupported impact curve');
  const bytes = new DataView(new ArrayBuffer(4)); bytes.setFloat32(0, exponent, true);
  const bits = bytes.getUint32(0, true), binaryExp = ((bits >>> 23) & 255) - 127 - 23;
  let numerator = BigInt((bits & 0x7fffff) | 0x800000), denominator = 1n;
  if (exponent === 0) return 1n;
  if (binaryExp >= 0) numerator <<= BigInt(binaryExp); else denominator <<= BigInt(-binaryExp);
  const scale = 10n ** 36n, base = ceilDiv(n * scale, d);
  let result = scale, whole = numerator / denominator;
  for (; whole > 0n; whole--) result = ceilDiv(result * base, scale);
  let fraction = numerator % denominator, root = base;
  while (fraction > 0n) {
    root = sqrtCeil(root * scale); fraction *= 2n;
    if (fraction >= denominator) { result = ceilDiv(result * root, scale); fraction -= denominator; }
  }
  return ceilDiv(result, scale);
}
export function fees(c: Custody, size: bigint, increase: boolean, nowSec: bigint) {
  const base = increase ? c.increasePositionBps : c.decreasePositionBps;
  const linear = c.pricing.tradeImpactFeeScalar > 0n ? ceilDiv(size * BPS, c.pricing.tradeImpactFeeScalar) : 0n;
  let totalBps = base + linear;
  const b = c.priceImpactBuffer, delta = abs(imbalance(c, size, increase, nowSec));
  if (b.feeFactor > 0n && delta > b.deltaImbalanceThresholdDecimal) {
    totalBps = min(totalBps + ceilDiv(powerCeil(delta, b.deltaImbalanceThresholdDecimal, b.exponent), b.feeFactor), b.maxFeeBps);
  }
  return { totalBps, feeUsd: ceilDiv(size * totalBps, BPS), baseFeeUsd: size * base / BPS };
}
/** Matches get-liquidation-price.ts: stored collateral interest and floor close fees, not a fill guarantee. */
export function liquidationPrice(p: Pick<Position, 'sizeUsd' | 'side' | 'price' | 'collateralUsd' | 'cumulativeInterestSnapshot'>, c: Custody, collateral: Custody) {
  if (p.sizeUsd === 0n) return 0n;
  if (c.pricing.maxLeverage === 0n) throw new Error('Invalid leverage');
  const size = p.sizeUsd.toString(), price = p.price.toString(), margin = p.collateralUsd.toString();
  const floor = { places: 0, rounding: 'floor' } as const;
  const linear = c.pricing.tradeImpactFeeScalar > 0n
    ? divide(multiply(size, BPS.toString()), c.pricing.tradeImpactFeeScalar.toString(), { places: 0, rounding: 'ceil' }) : '0';
  const delta = subtract(collateral.fundingRateState.cumulativeInterestRate.toString(), p.cumulativeInterestSnapshot.toString());
  if (compare(delta, '0') < 0) throw new Error('Interest snapshot is newer than custody');
  const required = sum([
    divide(multiply(size, BPS.toString()), c.pricing.maxLeverage.toString(), floor),
    divide(multiply(size, add(c.decreasePositionBps.toString(), linear)), BPS.toString(), floor),
    divide(multiply(delta, size), RATE.toString(), floor),
  ]);
  const diff = divide(multiply(absolute(subtract(required, margin)), price), size, floor);
  const increase = p.side === 'long' ? compare(required, margin) > 0 : compare(required, margin) <= 0;
  const result = increase ? add(price, diff) : subtract(price, diff);
  return compare(result, '0') > 0 ? BigInt(result) : 0n;
}
