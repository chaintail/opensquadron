// Independent test oracle: reduced rational numbers, with no workspace runtime imports.
export type Round = "towardZero" | "awayFromZero" | "floor" | "ceil" | "halfEven";
export const rounds: readonly Round[] = ["towardZero", "awayFromZero", "floor", "ceil", "halfEven"];

function gcd(a: bigint, b: bigint): bigint {
  a = a < 0n ? -a : a;
  while (b !== 0n) [a, b] = [b, a % b];
  return a;
}

export class Fraction {
  readonly n: bigint;
  readonly d: bigint;

  constructor(n: bigint, d = 1n) {
    if (d === 0n) throw new RangeError("Zero denominator");
    if (d < 0n) { n = -n; d = -d; }
    const factor = gcd(n, d);
    this.n = n / factor;
    this.d = d / factor;
  }

  static decimal(text: string): Fraction {
    if (!/^-?\d+(\.\d+)?$/.test(text)) throw new TypeError("Decimal required");
    const [whole, part = ""] = text.split(".");
    return new Fraction(BigInt(whole! + part), 10n ** BigInt(part.length));
  }

  plus(b: Fraction): Fraction { return new Fraction(this.n * b.d + b.n * this.d, this.d * b.d); }
  minus(b: Fraction): Fraction { return this.plus(b.negative()); }
  times(b: Fraction): Fraction { return new Fraction(this.n * b.n, this.d * b.d); }
  over(b: Fraction): Fraction { return new Fraction(this.n * b.d, this.d * b.n); }
  negative(): Fraction { return new Fraction(-this.n, this.d); }
  absolute(): Fraction { return this.n < 0n ? this.negative() : this; }
  order(b: Fraction): -1 | 0 | 1 {
    const delta = this.n * b.d - b.n * this.d;
    return delta < 0n ? -1 : delta > 0n ? 1 : 0;
  }

  /** Select the adjacent integer by interval and midpoint, then restore the sign. */
  units(places: number, mode: Round): bigint {
    const scaled = this.absolute().times(new Fraction(10n ** BigInt(places)));
    const lower = scaled.n / scaled.d;
    if (scaled.n === lower * scaled.d) return this.n < 0n ? -lower : lower;
    const upper = lower + 1n;
    let chosen: bigint;
    switch (mode) {
      case "towardZero": chosen = lower; break;
      case "awayFromZero": chosen = upper; break;
      case "floor": chosen = this.n < 0n ? upper : lower; break;
      case "ceil": chosen = this.n < 0n ? lower : upper; break;
      case "halfEven": {
        const midpoint = new Fraction(lower + upper, 2n);
        const side = scaled.order(midpoint);
        chosen = side < 0 ? lower : side > 0 ? upper : lower % 2n === 0n ? lower : upper;
        break;
      }
    }
    return this.n < 0n ? -chosen : chosen;
  }

  at(places: number, mode: Round): string { return decimalUnits(this.units(places, mode), places); }

  exact(): string {
    let denominator = this.d;
    let twos = 0, fives = 0;
    while (denominator % 2n === 0n) { denominator /= 2n; twos++; }
    while (denominator % 5n === 0n) { denominator /= 5n; fives++; }
    if (denominator !== 1n) throw new RangeError("Nonterminating decimal needs explicit rounding");
    return this.at(Math.max(twos, fives), "towardZero");
  }
}

function decimalUnits(units: bigint, places: number): string {
  const digits = (units < 0n ? -units : units).toString().padStart(places + 1, "0");
  const text = places === 0 ? digits : `${digits.slice(0, -places)}.${digits.slice(-places)}`;
  const canonical = text.includes(".") ? text.replace(/0+$/, "").replace(/\.$/, "") : text;
  return (units < 0n ? "-" : "") + canonical;
}

export const f = Fraction.decimal;
