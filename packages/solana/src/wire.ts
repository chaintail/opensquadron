/** JSON integers stay strings at the RPC boundary, including values above 2^53. */
export function parseWire(body: string): unknown {
  return JSON.parse(body.replace(/"(?:[^"\\]|\\.)*"|(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/g,
    (token, numeric: string | undefined) => numeric === undefined ? token : JSON.stringify(numeric)));
}

export class ProtocolError extends Error {}
export class RpcError extends Error {
  readonly code: number;
  readonly retryable: boolean;
  constructor(code: number, message: string) {
    super(`RPC ${code}: ${message}`);
    this.code = code;
    this.retryable = [-32004, -32005, -32007, -32009, -32014, -32016].includes(code);
  }
}
export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ProtocolError('Expected object');
  return value as Record<string, unknown>;
}
export function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new ProtocolError('Expected array');
  return value;
}
export function string(value: unknown): string {
  if (typeof value !== 'string') throw new ProtocolError('Expected string');
  return value;
}
export function integer(value: unknown): number {
  const n = Number(value);
  if (typeof value !== 'string' || !/^-?\d+$/.test(value) || !Number.isSafeInteger(n)) {
    throw new ProtocolError('Expected safe integer');
  }
  return n;
}
export function natural(value: unknown): number {
  const n = integer(value);
  if (n < 0) throw new ProtocolError('Expected nonnegative integer');
  return n;
}
export function u64(value: unknown): string {
  const s = string(value);
  if (!/^(0|[1-9][0-9]{0,19})$/.test(s) || BigInt(s) > 18446744073709551615n) {
    throw new ProtocolError('Expected u64');
  }
  return s;
}
export function boolean(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new ProtocolError('Expected boolean');
  return value;
}
export function base64(value: unknown): string {
  const s = string(value);
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(s)) {
    throw new ProtocolError('Invalid base64');
  }
  return s;
}
/** Compact error JSON retains numeric error codes as JSON numbers. */
export function errorJson(value: unknown): string | null {
  if (value === null) return null;
  if (value === undefined) throw new ProtocolError('Missing transaction error');
  // Wire numbers were preserved as strings; only error codes/indexes are converted here.
  return JSON.stringify(value, (_key, item: unknown) =>
    typeof item === 'string' && /^-?\d+$/.test(item) && Number.isSafeInteger(Number(item)) ? Number(item) : item);
}
