import type { Exact, U64 } from "@opensquadron/contracts";

type Decimal = { coefficient: bigint; scale: bigint };
type Rounding = "towardZero" | "awayFromZero" | "floor" | "ceil" | "halfEven";

function parse(value: Exact): Decimal {
  if (typeof value !== "string" || !/^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(value)) {
    throw new TypeError("Expected an exact decimal string");
  }
  const [whole = "0", fraction = ""] = value.split(".");
  return { coefficient: BigInt(whole + fraction), scale: BigInt(fraction.length) };
}

function format({ coefficient, scale }: Decimal): Exact {
  if (coefficient === 0n) return "0";
  const negative = coefficient < 0n;
  const raw = (negative ? -coefficient : coefficient).toString();
  const places = Number(scale);
  if (places === 0) return (negative ? "-" : "") + raw;
  const padded = raw.padStart(places + 1, "0");
  const whole = padded.slice(0, padded.length - places);
  const fraction = padded.slice(padded.length - places).replace(/0+$/, "");
  return (negative ? "-" : "") + whole + (fraction ? "." + fraction : "");
}

function aligned(a: Exact, b: Exact): [bigint, bigint, bigint] {
  const left = parse(a);
  const right = parse(b);
  const scale = left.scale > right.scale ? left.scale : right.scale;
  return [left.coefficient * 10n ** (scale - left.scale), right.coefficient * 10n ** (scale - right.scale), scale];
}

function precision(places: number): bigint {
  if (!Number.isSafeInteger(places) || places < 0 || places > 10000) {
    throw new RangeError("Decimal places must be an integer between 0 and 10000");
  }
  return BigInt(places);
}

function rounded(numerator: bigint, denominator: bigint, rounding: Rounding): bigint {
  if (denominator === 0n) throw new RangeError("Division by zero");
  if (!["towardZero", "awayFromZero", "floor", "ceil", "halfEven"].includes(rounding)) {
    throw new TypeError("Expected a named rounding mode");
  }
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  if (remainder === 0n) return quotient;
  const direction = (numerator < 0n) !== (denominator < 0n) ? -1n : 1n;
  const magnitude = (remainder < 0n ? -remainder : remainder) * 2n;
  const divisor = denominator < 0n ? -denominator : denominator;
  const increment = rounding === "awayFromZero"
    || (rounding === "floor" && direction < 0n)
    || (rounding === "ceil" && direction > 0n)
    || (rounding === "halfEven" && (magnitude > divisor || (magnitude === divisor && quotient % 2n !== 0n)));
  return quotient + (increment ? direction : 0n);
}

/** Canonical decimal, without trailing fraction zeros or negative zero. */
export function normalize(value: Exact): Exact { return format(parse(value)); }
export function add(a: Exact, b: Exact): Exact {
  const [left, right, scale] = aligned(a, b);
  return format({ coefficient: left + right, scale });
}
export function subtract(a: Exact, b: Exact): Exact {
  const [left, right, scale] = aligned(a, b);
  return format({ coefficient: left - right, scale });
}
export function multiply(a: Exact, b: Exact): Exact {
  const left = parse(a);
  const right = parse(b);
  return format({ coefficient: left.coefficient * right.coefficient, scale: left.scale + right.scale });
}
export function compare(a: Exact, b: Exact): -1 | 0 | 1 {
  const [left, right] = aligned(a, b);
  return left < right ? -1 : left > right ? 1 : 0;
}
export function negate(value: Exact): Exact {
  const parsed = parse(value);
  return format({ ...parsed, coefficient: -parsed.coefficient });
}
export function abs(value: Exact): Exact { return compare(value, "0") < 0 ? negate(value) : normalize(value); }
export function sum(values: readonly Exact[]): Exact { return values.reduce((total, value) => add(total, value), "0"); }

/** Division always declares both output precision and rounding at its call site. */
export function divide(a: Exact, b: Exact, options: { places: number; rounding: Rounding }): Exact {
  const left = parse(a);
  const right = parse(b);
  const scale = precision(options.places);
  return format({
    coefficient: rounded(left.coefficient * 10n ** (right.scale + scale), right.coefficient * 10n ** left.scale, options.rounding),
    scale,
  });
}

export function quantize(value: Exact, options: { places: number; rounding: Rounding }): Exact {
  return divide(value, "1", options);
}

function tokenScale(decimals: number): bigint {
  if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > 255) {
    throw new RangeError("Token decimals must be an integer between 0 and 255");
  }
  return BigInt(decimals);
}

function rawInteger(raw: U64): bigint {
  if (typeof raw !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(raw) || BigInt(raw) > 18446744073709551615n) {
    throw new RangeError("Expected a u64 decimal integer string");
  }
  return BigInt(raw);
}

export function fromRaw(raw: U64, decimals: number): Exact {
  return format({ coefficient: rawInteger(raw), scale: tokenScale(decimals) });
}

/** Converts to a u64; the caller explicitly chooses how sub-token dust rounds. */
export function toRaw(value: Exact, decimals: number, rounding: Rounding): U64 {
  const parsed = parse(value);
  if (parsed.coefficient < 0n) throw new RangeError("Raw token amounts cannot be negative");
  const raw = rounded(parsed.coefficient * 10n ** tokenScale(decimals), 10n ** parsed.scale, rounding).toString();
  rawInteger(raw);
  return raw;
}
