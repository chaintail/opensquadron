// A token's raw amount must be a JSON string, whereas a lamport balance
// must be a JSON integer. Preserve that distinction when inspecting history
// without changing the decoded shape or converting money through Number.
const wireNumbers = new WeakMap<object, Set<string>>();
export function wireNumber(parent: object, key: string | number): boolean {
  return wireNumbers.get(parent)?.has(String(key)) === true;
}

/** JSON integers stay strings at the RPC boundary, including values above 2^53. */
export function parseWire(body: string, trackNumbers = false): unknown {
  const json = body.replace(/"(?:[^"\\]|\\.)*"(\s*:)?|(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/g,
    (token, key: string | undefined, numeric: string | undefined) => {
      if (numeric !== undefined) return JSON.stringify(numeric);
      // Prefix every string value, including escaped ones. Keys stay untouched.
      return trackNumbers && !key ? '"s' + token.slice(1) : token;
    });
  if (!trackNumbers) return JSON.parse(json);
  return JSON.parse(json, function (this: object, key, value: unknown) {
    if (typeof value !== 'string') return value;
    if (value.startsWith('s')) return value.slice(1);
    let numbers = wireNumbers.get(this);
    if (!numbers) wireNumbers.set(this, numbers = new Set());
    numbers.add(key);
    return value;
  });
}

export class ProtocolError extends Error {}
export class ContextSlotBehindError extends ProtocolError {
  readonly observedSlot: number;
  readonly minContextSlot: number;
  constructor(observedSlot: number, minContextSlot: number) {
    super('RPC context precedes minContextSlot');
    this.name = 'ContextSlotBehindError';
    this.observedSlot = observedSlot;
    this.minContextSlot = minContextSlot;
  }
}
export class RpcError extends Error {
  readonly code: number;
  readonly retryable: boolean;
  readonly contextSlot: number | undefined;
  constructor(code: number, message: string, contextSlot?: number) {
    super(`RPC ${code}: ${message}`);
    this.code = code;
    this.retryable = [-32004, -32005, -32007, -32009, -32014, -32016].includes(code);
    this.contextSlot = contextSlot;
  }
}

export interface EndpointBehindDetails {
  endpoint: string;
  minContextSlot: number;
  observedSlot?: number;
  slotsBehind?: number;
  attempts: number;
  elapsedMs: number;
  cause?: unknown;
}

function endpointHost(endpoint: string): string {
  try {
    return new URL(endpoint).host || endpoint;
  } catch {
    return endpoint;
  }
}

export class EndpointBehindError extends Error {
  readonly code = 'ENDPOINT_BEHIND' as const;
  readonly endpoint: string;
  readonly minContextSlot: number;
  readonly observedSlot: number | undefined;
  readonly slotsBehind: number | undefined;
  readonly attempts: number;
  readonly elapsedMs: number;
  constructor(details: EndpointBehindDetails) {
    const host = endpointHost(details.endpoint);
    const message = details.slotsBehind !== undefined && details.observedSlot !== undefined
      ? `RPC endpoint ${host} is behind by ${details.slotsBehind} ${details.slotsBehind === 1 ? 'slot' : 'slots'} (context slot ${details.observedSlot}, required ${details.minContextSlot})`
      : `RPC endpoint ${host} is behind required context slot ${details.minContextSlot}`;
    super(message, details.cause !== undefined ? { cause: details.cause } : undefined);
    this.name = 'EndpointBehindError';
    this.endpoint = details.endpoint;
    this.minContextSlot = details.minContextSlot;
    this.observedSlot = details.observedSlot;
    this.slotsBehind = details.slotsBehind;
    this.attempts = details.attempts;
    this.elapsedMs = details.elapsedMs;
  }
}

export function isEndpointBehindError(error: unknown): error is EndpointBehindError {
  return error instanceof EndpointBehindError
    || (error instanceof Error && (error as { code?: unknown }).code === 'ENDPOINT_BEHIND');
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
