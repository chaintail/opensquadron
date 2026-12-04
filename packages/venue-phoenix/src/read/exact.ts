import type { Exact } from '@opensquadron/contracts';
import { fromRaw, negate, normalize } from '@opensquadron/risk';

/** An integer divided by 10^scale, as an exact decimal string. A negative scale multiplies. */
export function scaled(value: bigint, scale: number): Exact {
  if (!Number.isSafeInteger(scale) || scale < -80 || scale > 80) throw new RangeError('Scale out of range');
  const whole = scale < 0 ? value * 10n ** BigInt(-scale) : value;
  const digits = scale < 0 ? 0 : scale;
  const magnitude = whole < 0n ? -whole : whole;
  const text = fromRaw(magnitude.toString(), digits);
  return whole < 0n ? negate(text) : text;
}

/**
 * The exact decimal for the source text of a JSON number such as `64.43`, `5e-05` or `-1.2E3`.
 * The API sends numbers as JSON numbers; reading their text keeps them from passing through a float.
 */
export function numberTextToExact(source: string): Exact {
  const m = /^(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/.exec(source);
  if (!m) throw new TypeError('Not a JSON number');
  const exponent = m[4] === undefined ? 0 : Number(m[4]);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 60) throw new RangeError('Exponent out of range');
  const fraction = m[3] ?? '';
  const coefficient = BigInt(`${m[2]}${fraction}`) * (m[1] === '-' ? -1n : 1n);
  return normalize(scaled(coefficient, fraction.length - exponent));
}

/** A price in USD from ticks: ticks * tickSize quote lots (10^-6 USD) per base lot, and a base lot is 10^-decimals. */
export function ticksToUsd(ticks: bigint, tickSize: bigint, baseLotDecimals: number): Exact {
  return scaled(ticks * tickSize, 6 - baseLotDecimals);
}
