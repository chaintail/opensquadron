/** Exact comparison of non-negative decimal strings. Health never converts money to a JavaScript number. */
function parts(value: string): [string, string] {
  if (!/^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(value)) throw new Error(`Invalid exact decimal: ${value}`);
  const [whole = '0', fraction = ''] = value.split('.');
  return [whole, fraction];
}

/** Returns -1, 0 or 1. A negative value is below every non-negative value. */
export function compareExact(a: string, b: string): -1 | 0 | 1 {
  const negA = a.startsWith('-');
  const negB = b.startsWith('-');
  if (negA !== negB) return negA ? -1 : 1;
  const [wa, fa] = parts(negA ? a.slice(1) : a);
  const [wb, fb] = parts(negB ? b.slice(1) : b);
  const width = Math.max(fa.length, fb.length);
  const x = BigInt(wa + fa.padEnd(width, '0'));
  const y = BigInt(wb + fb.padEnd(width, '0'));
  const sign = x === y ? 0 : x > y ? 1 : -1;
  return (negA ? -sign : sign) as -1 | 0 | 1;
}
