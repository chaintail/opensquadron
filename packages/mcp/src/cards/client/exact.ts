/**
 * Exact decimal formats for the cards. Money, prices and percents are exact decimal strings and never
 * pass through a JavaScript number.
 *
 * Local bridge of `packages/ui-web/src/format/number.ts`: the kit exposes its formats only through an index
 * that also loads React, which a card must not carry (300,000 byte budget). `test/parity` holds the two
 * to the same output. Change request to D-03: export the formats from a React-free path.
 */
type Exact = string;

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

/** "50.1%", with `sign: "always"` "+2.4%" and "−0.8%". The value is already in percent. */
export function percent(value: Exact, p: number, rounding: Rounding, sign: SignStyle = "negative"): string {
  const parts = decimalParts(value, p, rounding);
  return `${signOf(parts, sign)}${joined(parts)}%`;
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
 * Joins every number to the unit after it with a no-break space, so a title never ends a line on
 * "46,180" and starts the next with "USDC". Units: a capitalised symbol (SOL, USDC, JitoSOL) or
 * s, min, h, d.
 */
export function keepUnits(text: string): string {
  return text.replace(/(\d)[ \t]+(?=(?:[A-Z][A-Za-z]{0,11}|s|min|h|d)\b)/g, `$1${NBSP}`);
}

function fromScaled(coefficient: bigint, scale: number): Exact {
  const negative = coefficient < 0n;
  const digits = (negative ? -coefficient : coefficient).toString().padStart(scale + 1, "0");
  const whole = digits.slice(0, digits.length - scale);
  const fraction = scale ? digits.slice(digits.length - scale).replace(/0+$/, "") : "";
  const out = fraction ? `${whole}.${fraction}` : whole;
  return negative && out !== "0" ? `-${out}` : out;
}

/** The value divided by 100, exactly: a basis-point count becomes percent, "50" to "0.5". */
export function div100(value: Exact): Exact {
  const { coefficient, scale } = parse(value);
  return fromScaled(coefficient, scale + 2);
}

/** The value without its sign. */
export function absExact(value: Exact): Exact {
  const { coefficient, scale } = parse(value);
  return fromScaled(coefficient < 0n ? -coefficient : coefficient, scale);
}

/** True when the value is below zero. */
export function isNegative(value: Exact): boolean {
  return parse(value).coefficient < 0n;
}

/** True when the string is an exact decimal. */
export function isExact(value: unknown): value is Exact {
  return typeof value === "string" && EXACT.test(value);
}
