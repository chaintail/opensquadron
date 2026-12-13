import { ContextSlotBehindError, isEndpointBehindError as isSolanaEndpointBehindError, parseRetryAfter, RpcError } from "@opensquadron/solana";

export class LiveDataError extends Error {
  readonly code: "NOT_FOUND" | "UNAVAILABLE" | "ENDPOINT_MISMATCH" | "INVALID_DATA" | "ENDPOINT_BEHIND" | "RATE_LIMITED";
  /** RATE_LIMITED only: epoch ms after which the server accepts requests again, when it said. */
  retryAt?: number;
  constructor(code: LiveDataError["code"], message: string) {
    super(message);
    this.name = "LiveDataError";
    this.code = code;
  }
}

// Mark only the first account read of the ordinary squadron projection.
// Preserve the original errors, including RPC causes and Retry-After. Query
// policy also checks the query key because two views can share a response.
const groupAccountFailures = new WeakSet<Error>();

export async function readGroupAccount<T>(request: Promise<T>, signal: AbortSignal): Promise<T> {
  try {
    return await request;
  } catch (error) {
    if (!signal.aborted && error instanceof Error) groupAccountFailures.add(error);
    throw error;
  }
}

export function isGroupAccountFailure(error: unknown): error is Error {
  return error instanceof Error && groupAccountFailures.has(error);
}

/** A deployment without the optional market provider will not recover by retrying.
 * Keep the public availability code and never expose upstream error text. */
export class MarketNotConfiguredError extends LiveDataError {
  constructor() {
    super("UNAVAILABLE", "This connection does not provide the requested market data.");
    this.name = "MarketNotConfiguredError";
  }
}

/** HTTP 429 from the app server's REST routes, with its Retry-After. */
export function serverRateLimited(response: Response): LiveDataError {
  const error = new LiveDataError("RATE_LIMITED", `Server read failed (${response.status})`);
  const ms = parseRetryAfter(response.headers.get("retry-after"));
  if (ms !== undefined) error.retryAt = Date.now() + ms;
  return error;
}

const BEHIND_MESSAGE = /^RPC endpoint .+ is behind\b|Minimum context slot has not been reached|RPC context precedes minContextSlot/i;

/** True when a read failed because an RPC endpoint has not reached the required context slot yet. */
export function isEndpointBehindError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current !== null && current !== undefined && !seen.has(current); depth++) {
    seen.add(current);
    if (isSolanaEndpointBehindError(current)) return true;
    if (current instanceof ContextSlotBehindError) return true;
    if (current instanceof LiveDataError && current.code === "ENDPOINT_BEHIND") return true;
    if (current instanceof RpcError && current.code === -32016) return true;
    if (current instanceof Error && BEHIND_MESSAGE.test(current.message)) return true;
    if (typeof current === "object" && "cause" in current) {
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return false;
}

/** True when an account read reported absence rather than disagreement or transport failure. */
export function isNotFoundError(error: unknown): boolean {
  if (error instanceof LiveDataError) return error.code === "NOT_FOUND";
  if (typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "NOT_FOUND") {
    return true;
  }
  return error instanceof Error && /^Account (?:not found|missing):/i.test(error.message);
}

export function unavailable(message: string): never {
  throw new LiveDataError("UNAVAILABLE", message);
}

/** Cancellation also works with injected readers that cannot cancel their underlying transport. */
export function abortable<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve().then(() => { signal.throwIfAborted(); return run(); }).then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}
