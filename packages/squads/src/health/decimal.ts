/** Exact comparison of decimal strings. Health never converts money to a JavaScript number. */
function parseSigned(value: string): { neg: boolean; whole: string; fraction: string } {
  if (!/^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(value)) throw new Error(`Invalid exact decimal: ${value}`);
  const neg = value.startsWith('-');
  const [whole = '0', fraction = ''] = (neg ? value.slice(1) : value).split('.');
  return { neg, whole, fraction };
}

/** Returns -1, 0 or 1. Normalizes -0 to 0 and validates both operands before comparing. */
export function compareExact(a: string, b: string): -1 | 0 | 1 {
  const pa = parseSigned(a);
  const pb = parseSigned(b);
  const width = Math.max(pa.fraction.length, pb.fraction.length);
  let x = BigInt(pa.whole + pa.fraction.padEnd(width, '0'));
  let y = BigInt(pb.whole + pb.fraction.padEnd(width, '0'));
  if (pa.neg && x !== 0n) x = -x;
  if (pb.neg && y !== 0n) y = -y;
  return x === y ? 0 : x > y ? 1 : -1;
}
