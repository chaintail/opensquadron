/** Exact decimal helpers for the keyless readers. Nothing here passes through a JavaScript number. */
import type { Exact } from "@opensquadron/contracts";

const NUMBER_TOKEN = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;

/** Rewrites a JSON number token (possibly with an exponent) as a plain decimal string, or null when it is not one. */
export function decimalFromToken(token: string): Exact | null {
  const m = NUMBER_TOKEN.exec(token.trim());
  if (!m) return null;
  const sign = m[1] ?? "";
  const whole = m[2] ?? "";
  const frac = m[3] ?? "";
  const exp = Number(m[4] ?? "0");
  if (!Number.isSafeInteger(exp) || Math.abs(exp) > 60) return null;
  return place(sign, whole + frac, whole.length + exp);
}

/** `mantissa * 10^exponent` as a plain decimal string. */
export function decimalFromScaled(mantissa: bigint, exponent: number): Exact {
  const sign = mantissa < 0n ? "-" : "";
  const digits = (mantissa < 0n ? -mantissa : mantissa).toString();
  return place(sign, digits, digits.length + exponent);
}

/** Digits with the decimal point placed `pointAt` digits from the left. */
function place(sign: string, digits: string, pointAt: number): Exact {
  let int: string;
  let frac: string;
  if (pointAt <= 0) {
    int = "0";
    frac = "0".repeat(-pointAt) + digits;
  } else if (pointAt >= digits.length) {
    int = digits + "0".repeat(pointAt - digits.length);
    frac = "";
  } else {
    int = digits.slice(0, pointAt);
    frac = digits.slice(pointAt);
  }
  int = int.replace(/^0+(?=\d)/, "");
  frac = frac.replace(/0+$/, "");
  const body = frac.length > 0 ? `${int}.${frac}` : int;
  return body === "0" ? "0" : sign + body;
}

/** True for a strictly positive plain decimal string. */
export function isPositive(value: Exact): boolean {
  return /^\d+(\.\d+)?$/.test(value) && /[1-9]/.test(value);
}
