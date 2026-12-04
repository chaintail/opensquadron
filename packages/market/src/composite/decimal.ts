/** Exact decimal comparison for the composite. Nothing here passes through a JavaScript number except the final basis-point count. */
import type { Exact } from "@opensquadron/contracts";

const PLAIN = /^(-?)(\d+)(?:\.(\d+))?$/;

interface Scaled {
  digits: bigint;
  scale: number;
}

function scaled(value: Exact): Scaled {
  const m = PLAIN.exec(value);
  if (!m) throw new Error("Invalid exact decimal");
  const frac = m[3] ?? "";
  const digits = BigInt(`${m[2]}${frac}`);
  return { digits: m[1] === "-" ? -digits : digits, scale: frac.length };
}

/** Sign of an exact decimal: -1, 0 or 1. */
export function exactSign(value: Exact): -1 | 0 | 1 {
  const { digits } = scaled(value);
  return digits < 0n ? -1 : digits > 0n ? 1 : 0;
}

/**
 * The distance between `other` and `reference` as basis points of `reference`, rounded up to a whole
 * basis point (the rounding is named here so a gap is never understated). `reference` must be above zero.
 * A result beyond the safe integer range is capped at `Number.MAX_SAFE_INTEGER`.
 */
export function gapBpsRoundUp(reference: Exact, other: Exact): number {
  const a = scaled(reference);
  const b = scaled(other);
  if (a.digits <= 0n) throw new Error("Reference must be above zero");
  const scale = Math.max(a.scale, b.scale);
  const ra = a.digits * 10n ** BigInt(scale - a.scale);
  const rb = b.digits * 10n ** BigInt(scale - b.scale);
  const diff = ra > rb ? ra - rb : rb - ra;
  const numerator = diff * 10_000n;
  const bps = (numerator + ra - 1n) / ra;
  return bps > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(bps);
}
