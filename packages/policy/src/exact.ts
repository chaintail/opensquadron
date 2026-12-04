/**
 * Exact decimal comparison and division for policy figures.
 *
 * `policy` may not depend on `@opensquadron/risk` at run time (AGENTS.md, "Contracts and boundaries"), so the few
 * operations the evaluator needs live here. They match `@opensquadron/risk` exact helpers; `test/exact.test.ts`
 * checks that, and that no value passes through a JavaScript `number`.
 */
import type { Exact } from "@opensquadron/contracts";

type Decimal = { coefficient: bigint; scale: bigint };
export type Rounding = "towardZero" | "floor" | "ceil" | "halfEven";

const EXACT = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/;

export function isExact(value: unknown): value is Exact {
  return typeof value === "string" && EXACT.test(value);
}

function parse(value: Exact): Decimal {
  if (!isExact(value)) throw new TypeError(`Expected an exact decimal string, got ${JSON.stringify(value)}`);
  const [whole = "0", fraction = ""] = value.split(".");
  return { coefficient: BigInt(whole + fraction), scale: BigInt(fraction.length) };
}

function format({ coefficient, scale }: Decimal): Exact {
  if (coefficient === 0n) return "0";
  const negative = coefficient < 0n;
  const digits = (negative ? -coefficient : coefficient).toString().padStart(Number(scale) + 1, "0");
  const cut = digits.length - Number(scale);
  const whole = digits.slice(0, cut);
  const fraction = digits.slice(cut).replace(/0+$/, "");
  return (negative ? "-" : "") + whole + (fraction ? `.${fraction}` : "");
}

function aligned(a: Exact, b: Exact): [bigint, bigint, bigint] {
  const l = parse(a);
  const r = parse(b);
  const scale = l.scale > r.scale ? l.scale : r.scale;
  return [l.coefficient * 10n ** (scale - l.scale), r.coefficient * 10n ** (scale - r.scale), scale];
}

/** Canonical decimal: no trailing fraction zeros, no negative zero. */
export function normalize(value: Exact): Exact {
  return format(parse(value));
}

export function compare(a: Exact, b: Exact): -1 | 0 | 1 {
  const [x, y] = aligned(a, b);
  return x < y ? -1 : x > y ? 1 : 0;
}

export function subtract(a: Exact, b: Exact): Exact {
  const [x, y, scale] = aligned(a, b);
  return format({ coefficient: x - y, scale });
}

export function negate(value: Exact): Exact {
  const d = parse(value);
  return format({ coefficient: -d.coefficient, scale: d.scale });
}

function divideRounded(n: bigint, d: bigint, rounding: Rounding): bigint {
  const q = n / d;
  const r = n % d;
  if (r === 0n) return q;
  const direction = (n < 0n) !== (d < 0n) ? -1n : 1n;
  const twice = (r < 0n ? -r : r) * 2n;
  const divisor = d < 0n ? -d : d;
  const up =
    (rounding === "floor" && direction < 0n) ||
    (rounding === "ceil" && direction > 0n) ||
    (rounding === "halfEven" && (twice > divisor || (twice === divisor && q % 2n !== 0n)));
  return q + (up ? direction : 0n);
}

/**
 * `numerator * factor / denominator`, kept as a fraction so that comparisons are exact and only the
 * shown figure is rounded.
 */
export class Ratio {
  readonly #n: bigint;
  readonly #d: bigint;
  constructor(numerator: Exact, denominator: Exact, factor: Exact = "1") {
    const [n, d] = aligned(numerator, denominator);
    if (d === 0n) throw new RangeError("Division by zero");
    const f = parse(factor);
    const sign = d < 0n ? -1n : 1n;
    this.#n = n * f.coefficient * sign;
    this.#d = d * 10n ** f.scale * sign;
  }
  /** Exact comparison with a decimal, without rounding. */
  compare(value: Exact): -1 | 0 | 1 {
    const v = parse(value);
    const left = this.#n * 10n ** v.scale;
    const right = v.coefficient * this.#d;
    return left < right ? -1 : left > right ? 1 : 0;
  }
  /** The figure to show, rounded to `places` with the named rounding. */
  toExact(places: number, rounding: Rounding): Exact {
    if (!Number.isSafeInteger(places) || places < 0 || places > 36) throw new RangeError("places must be an integer from 0 to 36");
    const scale = BigInt(places);
    return format({ coefficient: divideRounded(this.#n * 10n ** scale, this.#d, rounding), scale });
  }
}
