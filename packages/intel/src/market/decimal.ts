/**
 * Exact decimal arithmetic for the market checks. Values are nonnegative decimal strings held as a
 * scaled BigInt; nothing here passes through a JavaScript number. Every rounding is named at the call site.
 */
import type { Exact } from "@opensquadron/contracts";

const PLAIN = /^(0|[1-9][0-9]*)(\.[0-9]+)?$/;

/** A nonnegative decimal: `digits / 10^scale`. */
export interface Dec {
  digits: bigint;
  scale: number;
}

export function parseDec(value: Exact, what = "value"): Dec {
  if (typeof value !== "string" || !PLAIN.test(value)) throw new RangeError(`${what} must be a nonnegative exact decimal string`);
  const [whole = "0", frac = ""] = value.split(".");
  return { digits: BigInt(whole + frac), scale: frac.length };
}

export function fromInt(value: number | bigint): Dec {
  return { digits: BigInt(value), scale: 0 };
}

export function mul(a: Dec, b: Dec): Dec {
  return { digits: a.digits * b.digits, scale: a.scale + b.scale };
}

/** Both values over the same power of ten. */
export function align(a: Dec, b: Dec): [bigint, bigint] {
  const scale = Math.max(a.scale, b.scale);
  return [a.digits * 10n ** BigInt(scale - a.scale), b.digits * 10n ** BigInt(scale - b.scale)];
}

export function cmp(a: Dec, b: Dec): -1 | 0 | 1 {
  const [x, y] = align(a, b);
  return x === y ? 0 : x < y ? -1 : 1;
}

export function isZero(a: Dec): boolean {
  return a.digits === 0n;
}

export type Rounding = "up" | "down";

/** `numerator / denominator` rendered with `places` decimals, rounded as named. The numerator may be negative; "up" and "down" apply to its magnitude. */
export function ratio(numerator: Dec & { negative?: boolean }, denominator: Dec, places: number, rounding: Rounding): Exact {
  if (denominator.digits === 0n) throw new RangeError("Division by zero");
  // numerator/10^ns / (denominator/10^ds) * 10^places
  const top = numerator.digits * 10n ** BigInt(places + denominator.scale);
  const bottom = denominator.digits * 10n ** BigInt(numerator.scale);
  let q = top / bottom;
  if (rounding === "up" && top % bottom !== 0n) q += 1n;
  const text = q.toString().padStart(places + 1, "0");
  const whole = text.slice(0, text.length - places);
  const frac = text.slice(text.length - places).replace(/0+$/, "");
  const out = frac ? `${whole}.${frac}` : whole;
  return numerator.negative && q !== 0n ? `-${out}` : out;
}

/** Render a decimal at `places` fractional digits, rounded as named. */
export function render(value: Dec, places: number, rounding: Rounding): Exact {
  return ratio(value, { digits: 1n, scale: 0 }, places, rounding);
}
