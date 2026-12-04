/**
 * Display formats for money, token amounts, percentages and leverage.
 *
 * Inputs are exact decimal strings (`Exact`) or raw integer strings (`U64`) from the contracts; no
 * value passes through a JavaScript number. Rounding to the display places is named at the call
 * site. Signs use the true minus (U+2212); a unit is joined to its number by a no-break space.
 */
import type { Exact, U64 } from "@opensquadron/contracts";

export type Rounding = "towardZero" | "awayFromZero" | "floor" | "ceil" | "halfEven";

export const MINUS = "−";
export const NBSP = " ";
const EXACT = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/;

interface Scaled {
  coefficient: bigint;
  scale: number;
}

function parse(value: Exact): Scaled {
  if (typeof value !== "string" || !EXACT.test(value)) throw new TypeError(`Expected an exact decimal string, got ${String(value)}`);
  const [whole = "0", fraction = ""] = value.split(".");
  return { coefficient: BigInt(whole + fraction), scale: fraction.length };
}

function places(n: number): number {
  if (!Number.isSafeInteger(n) || n < 0 || n > 18) throw new RangeError("Display places must be an integer from 0 to 18");
  return n;
}

/** The value as an integer count of 10^-p units, rounded as named. */
function toUnits(value: Exact, p: number, rounding: Rounding): bigint {
  if (!["towardZero", "awayFromZero", "floor", "ceil", "halfEven"].includes(rounding)) throw new TypeError("Expected a named rounding mode");
  const { coefficient, scale } = parse(value);
  if (scale <= p) return coefficient * 10n ** BigInt(p - scale);
  const divisor = 10n ** BigInt(scale - p);
  const quotient = coefficient / divisor;
  const remainder = coefficient % divisor;
  if (remainder === 0n) return quotient;
  const negative = coefficient < 0n;
  const direction = negative ? -1n : 1n;
  const twice = (negative ? -remainder : remainder) * 2n;
  const up =
    rounding === "awayFromZero" ||
    (rounding === "floor" && negative) ||
    (rounding === "ceil" && !negative) ||
    (rounding === "halfEven" && (twice > divisor || (twice === divisor && quotient % 2n !== 0n)));
  return quotient + (up ? direction : 0n);
}

/** Compares two exact decimals: -1, 0 or 1. */
export function compareExact(a: Exact, b: Exact): -1 | 0 | 1 {
  const x = parse(a);
  const y = parse(b);
  const s = Math.max(x.scale, y.scale);
  const l = x.coefficient * 10n ** BigInt(s - x.scale);
  const r = y.coefficient * 10n ** BigInt(s - y.scale);
  return l < r ? -1 : l > r ? 1 : 0;
}

/** Sign, grouped whole part and fraction digits of a value at a fixed number of places. */
export interface DecimalParts {
  negative: boolean;
  zero: boolean;
  whole: string;
  fraction: string;
}

function group(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

export function decimalParts(value: Exact, p: number, rounding: Rounding): DecimalParts {
  const units = toUnits(value, places(p), rounding);
  const negative = units < 0n;
  const digits = (negative ? -units : units).toString().padStart(p + 1, "0");
  const whole = digits.slice(0, digits.length - p) || "0";
  const fraction = p === 0 ? "" : digits.slice(digits.length - p);
  return { negative, zero: units === 0n, whole: group(whole), fraction };
}

export type SignStyle = "negative" | "always";

function signOf(parts: DecimalParts, sign: SignStyle): string {
  if (parts.zero) return "";
  if (parts.negative) return MINUS;
  return sign === "always" ? "+" : "";
}

function joined(parts: DecimalParts): string {
  return parts.fraction ? `${parts.whole}.${parts.fraction}` : parts.whole;
}

/** "$319.53", "−$1.20", with `sign: "always"` "+$0.42". Two decimals. */
export function usd(value: Exact, rounding: Rounding, sign: SignStyle = "negative"): string {
  const parts = decimalParts(value, 2, rounding);
  return `${signOf(parts, sign)}$${joined(parts)}`;
}

/** Parts for a hero figure: sign, "$", whole dollars and ".53" cents set apart. */
export function usdParts(value: Exact, rounding: Rounding, sign: SignStyle = "negative"): { sign: string; symbol: string; whole: string; cents: string } {
  const parts = decimalParts(value, 2, rounding);
  return { sign: signOf(parts, sign), symbol: "$", whole: parts.whole, cents: `.${parts.fraction}` };
}

/** Display places for a token: SOL 4, USDC and USDT 2, others their mint decimals up to 6. */
export function tokenPlaces(symbol: string, decimals: number): number {
  if (symbol === "SOL") return 4;
  if (symbol === "USDC" || symbol === "USDT") return 2;
  return Math.min(Math.max(0, decimals), 6);
}

/** "1.9976 SOL", "59.84 USDC". */
export function tokenAmount(value: Exact, symbol: string, decimals: number, rounding: Rounding, sign: SignStyle = "negative"): string {
  const parts = decimalParts(value, tokenPlaces(symbol, decimals), rounding);
  return `${signOf(parts, sign)}${joined(parts)}${NBSP}${symbol}`;
}

/** Exact decimal of a raw integer amount with the mint's decimals. */
export function rawToExact(raw: U64, decimals: number): Exact {
  if (typeof raw !== "string" || !/^(0|[1-9][0-9]*)$/.test(raw)) throw new TypeError("Expected a raw integer string");
  if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > 255) throw new RangeError("Token decimals out of range");
  if (decimals === 0) return raw;
  const padded = raw.padStart(decimals + 1, "0");
  const whole = padded.slice(0, padded.length - decimals);
  const fraction = padded.slice(padded.length - decimals).replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole;
}

/** "1.9976 SOL" from lamports or base units. */
export function tokenFromRaw(raw: U64, decimals: number, symbol: string, rounding: Rounding): string {
  return tokenAmount(rawToExact(raw, decimals), symbol, decimals, rounding);
}

/** "50.1%", with `sign: "always"` "+2.4%" and "−0.8%". The value is already in percent. */
export function percent(value: Exact, p: number, rounding: Rounding, sign: SignStyle = "negative"): string {
  const parts = decimalParts(value, p, rounding);
  return `${signOf(parts, sign)}${joined(parts)}%`;
}

/** "2.99x". */
export function leverage(value: Exact, rounding: Rounding): string {
  return `${joined(decimalParts(value, 2, rounding))}x`;
}

/** Share of a part in a total, in percent at two places, for bar widths. Never a float. */
export function shareOf(part: Exact, total: Exact): Exact {
  const a = parse(part);
  const b = parse(total);
  const s = Math.max(a.scale, b.scale);
  const pa = a.coefficient * 10n ** BigInt(s - a.scale);
  const pb = b.coefficient * 10n ** BigInt(s - b.scale);
  if (pb <= 0n || pa <= 0n) return "0";
  const hundredths = (pa * 10000n) / pb;
  const capped = hundredths > 10000n ? 10000n : hundredths;
  const whole = capped / 100n;
  const frac = (capped % 100n).toString().padStart(2, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

/** Clamps a percent string to 0..100. */
export function clampPercent(value: Exact): Exact {
  if (compareExact(value, "0") < 0) return "0";
  if (compareExact(value, "100") > 0) return "100";
  return value;
}

/** Sum of exact decimals. */
export function sumExact(values: readonly Exact[]): Exact {
  let scale = 0;
  for (const x of values) scale = Math.max(scale, parse(x).scale);
  let total = 0n;
  for (const x of values) {
    const p = parse(x);
    total += p.coefficient * 10n ** BigInt(scale - p.scale);
  }
  const negative = total < 0n;
  const digits = (negative ? -total : total).toString().padStart(scale + 1, "0");
  const whole = digits.slice(0, digits.length - scale);
  const frac = scale ? digits.slice(digits.length - scale).replace(/0+$/, "") : "";
  const out = frac ? `${whole}.${frac}` : whole;
  return negative && out !== "0" ? `-${out}` : out;
}

/**
 * Position of a value between a low and a high as a fraction 0..1 with four places, for drawing.
 * The result is a screen coordinate ratio, not money.
 */
export function ratioBetween(value: Exact, low: Exact, high: Exact): number {
  const v = parse(value);
  const lo = parse(low);
  const hi = parse(high);
  const s = Math.max(v.scale, lo.scale, hi.scale);
  const at = (x: Scaled) => x.coefficient * 10n ** BigInt(s - x.scale);
  const span = at(hi) - at(lo);
  if (span <= 0n) return 0.5;
  const tenThousandths = ((at(v) - at(lo)) * 10000n) / span;
  return Number(tenThousandths) / 10000;
}

/**
 * Joins every number to the unit after it with a no-break space, so a title never ends a line on
 * "46,180" and starts the next with "USDC". Units: a capitalised symbol (SOL, USDC, JitoSOL) or
 * s, min, h, d.
 */
export function keepUnits(text: string): string {
  return text.replace(/(\d)[ \t]+(?=(?:[A-Z][A-Za-z]{0,11}|s|min|h|d)\b)/g, `$1${NBSP}`);
}
