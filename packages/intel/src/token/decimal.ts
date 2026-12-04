/**
 * Exact nonnegative decimal arithmetic for token security and holder-concentration checks.
 * Values are exact decimal strings held as scaled BigInts; no money, tax or percentage passes
 * through a JavaScript number.
 */
import type { Exact } from "@opensquadron/contracts";

const PLAIN = /^(0|[1-9][0-9]*)(\.[0-9]+)?$/;

export interface Dec {
  digits: bigint;
  scale: number;
}

export function parseDec(value: Exact, what = "value"): Dec {
  if (typeof value !== "string" || !PLAIN.test(value)) {
    throw new RangeError(`${what} must be a nonnegative exact decimal string`);
  }
  const [whole = "0", frac = ""] = value.split(".");
  return { digits: BigInt(whole + frac), scale: frac.length };
}

export function normalizeDec(value: Exact, what = "value"): Exact {
  const parsed = parseDec(value, what);
  return renderExact(parsed);
}

export function parsePct(value: Exact, what = "percentage"): Dec {
  const parsed = parseDec(value, what);
  if (cmpDec(parsed, { digits: 100n, scale: 0 }) > 0) {
    throw new RangeError(`${what} must be at most 100 percent`);
  }
  return parsed;
}

export function alignDec(a: Dec, b: Dec): [bigint, bigint, number] {
  const scale = Math.max(a.scale, b.scale);
  return [
    a.digits * 10n ** BigInt(scale - a.scale),
    b.digits * 10n ** BigInt(scale - b.scale),
    scale,
  ];
}

export function cmpDec(a: Dec, b: Dec): -1 | 0 | 1 {
  const [x, y] = alignDec(a, b);
  return x === y ? 0 : x < y ? -1 : 1;
}

export function isZeroDec(a: Dec): boolean {
  return a.digits === 0n;
}

export function addDec(a: Dec, b: Dec): Dec {
  const [x, y, scale] = alignDec(a, b);
  return { digits: x + y, scale };
}

export function sumDec(values: readonly Dec[]): Dec {
  return values.reduce(addDec, { digits: 0n, scale: 0 });
}

export function maxDec(a: Dec, b: Dec): Dec {
  return cmpDec(a, b) >= 0 ? a : b;
}

/** Exact decimal string without trailing fractional zeros or scientific notation. */
export function renderExact(value: Dec): Exact {
  if (value.digits === 0n) return "0";
  if (value.scale === 0) return value.digits.toString();
  const text = value.digits.toString().padStart(value.scale + 1, "0");
  const whole = text.slice(0, text.length - value.scale);
  const frac = text.slice(text.length - value.scale).replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}

export type Rounding = "up" | "down";

/** Render a nonnegative decimal at `places` fractional digits with explicit rounding. */
export function roundDec(value: Dec, places: number, rounding: Rounding): Exact {
  if (!Number.isSafeInteger(places) || places < 0) {
    throw new RangeError("places must be a nonnegative integer");
  }
  if (value.scale <= places) return renderExact(value);
  const factor = 10n ** BigInt(value.scale - places);
  let q = value.digits / factor;
  if (rounding === "up" && value.digits % factor !== 0n) q += 1n;
  return renderExact({ digits: q, scale: places });
}
