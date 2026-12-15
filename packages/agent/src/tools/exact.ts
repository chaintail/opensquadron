/**
 * Exact helpers the sizers need beyond `@opensquadron/risk`: a square root rounded up, whole-number
 * ceilings and minimums. Every figure is an exact decimal string; rounding is named at each call.
 */
import type { Exact } from "@opensquadron/contracts";
import { compare, divide, multiply, normalize, quantize } from "@opensquadron/risk";

export type Rounding = "towardZero" | "awayFromZero" | "floor" | "ceil" | "halfEven";

/** Places used for intermediate USD figures. */
export const WORK_PLACES = 8;
/** Places of a USD amount the agent offers (cents). */
export const USD_PLACES = 2;
/** Places of a percentage or a ratio shown in an effect. */
export const SHOWN_PLACES = 2;

function scaled(value: Exact, places: number, rounding: Rounding): bigint {
  const q = quantize(value, { places, rounding });
  const negative = q.startsWith("-");
  const [whole = "0", fraction = ""] = (negative ? q.slice(1) : q).split(".");
  const n = BigInt(whole + fraction.padEnd(places, "0"));
  return negative ? -n : n;
}

function unscaled(n: bigint, places: number): Exact {
  const negative = n < 0n;
  const digits = (negative ? -n : n).toString().padStart(places + 1, "0");
  const whole = digits.slice(0, digits.length - places);
  const fraction = digits.slice(digits.length - places);
  return normalize(`${negative ? "-" : ""}${whole}${places > 0 ? `.${fraction}` : ""}`);
}

/** Integer square root, rounded down. Uses pure BigInt bit-length initialization (no JS Number floats). */
function isqrt(n: bigint): bigint {
  if (n < 0n) throw new RangeError("Square root of a negative number");
  if (n < 2n) return n;
  let x = 1n << BigInt(Math.ceil(n.toString(2).length / 2));
  // Newton steps from above; the loop settles on floor(sqrt(n)).
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x) break;
    x = y;
  }
  while (x * x > n) x -= 1n;
  while ((x + 1n) * (x + 1n) <= n) x += 1n;
  return x;
}

/** The square root of a nonnegative exact value at `places`, rounded up: never below the true root. */
export function sqrtCeil(value: Exact, places: number): Exact {
  if (compare(value, "0") < 0) throw new RangeError("Square root of a negative number");
  const n = scaled(value, places * 2, "ceil");
  let r = isqrt(n);
  if (r * r < n) r += 1n;
  return unscaled(r, places);
}

/** The smallest whole number not below `value`. */
export function ceilWhole(value: Exact): Exact {
  return quantize(value, { places: 0, rounding: "ceil" });
}

export function min(a: Exact, b: Exact): Exact {
  return compare(a, b) <= 0 ? normalize(a) : normalize(b);
}

export function max(a: Exact, b: Exact): Exact {
  return compare(a, b) >= 0 ? normalize(a) : normalize(b);
}

/** `part` as a percentage of `whole`, at the shown places. */
export function percent(part: Exact, whole: Exact, rounding: Rounding): Exact {
  return divide(multiply(part, "100"), whole, { places: SHOWN_PLACES, rounding });
}

/** A whole number of basis points as a fraction: 150 gives 0.015. */
export function bpsFraction(bps: number): Exact {
  if (!Number.isSafeInteger(bps) || bps < 0 || bps > 10000) throw new RangeError("Basis points must be an integer from 0 through 10000");
  return divide(String(bps), "10000", { places: 4, rounding: "towardZero" });
}

/** True when `value` is an exact decimal string the sizers accept. */
export function isExactString(value: unknown): value is Exact {
  return typeof value === "string" && /^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(value);
}
