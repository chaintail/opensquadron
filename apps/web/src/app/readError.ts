/**
 * Read errors in words a person can act on. A rate limit (HTTP 429 from an RPC endpoint or from the
 * app server) says what happened, that nothing is wrong with the squadron, and when reads work again.
 * Every other cause keeps the screen's own line.
 */
import { EndpointUnavailableError, rateLimitOf } from "@opensquadron/solana";
import { LiveDataError } from "../data/live/errors.ts";

/** Longest react-query retry delay for a rate-limited read; a longer server wait is retried after this. */
export const RATE_LIMIT_MAX_WAIT_MS = 8_000;

export interface RateLimit {
  /** "rpc": a Solana RPC endpoint. "server": the app server's REST routes. */
  source: "rpc" | "server";
  /** Epoch ms after which requests are accepted again; null when the server did not say. */
  retryAt: number | null;
}

/** The rate limit behind a read error, following `cause` links; null for any other cause. */
export function rateLimit(error: unknown): RateLimit | null {
  const rpc = rateLimitOf(error);
  if (rpc) return { source: "rpc", retryAt: rpc.retryAt ?? null };
  const seen = new Set<unknown>();
  for (let current = error, depth = 0; depth < 8 && current instanceof Error && !seen.has(current); depth++) {
    seen.add(current);
    if (current instanceof LiveDataError && current.code === "RATE_LIMITED") return { source: "server", retryAt: current.retryAt ?? null };
    current = current.cause;
  }
  return null;
}

/** True when the RPC endpoints, not a venue or the data, failed the read (any `cause` link). */
export function isRpcFailure(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let current = error, depth = 0; depth < 8 && current instanceof Error && !seen.has(current); depth++) {
    seen.add(current);
    if (current instanceof EndpointUnavailableError || /^RPC (?:endpoints unavailable|HTTP \d+)/.test(current.message)) return true;
    current = current.cause;
  }
  return false;
}

const RAW_RPC = /^RPC (?:endpoints unavailable|rate limited|HTTP (\d+))/;

/**
 * Words for an error whose own message is raw transport text ("RPC endpoints unavailable",
 * "RPC HTTP 429"); null for any other error, whose message is already meant for a person.
 */
export function rpcMessage(error: unknown, now = Date.now()): string | null {
  const match = error instanceof Error ? RAW_RPC.exec(error.message) : null;
  if (!match) return null;
  const limit = rateLimit(error);
  // Write paths use this too, where a transaction may already have landed: no claim about funds.
  if (limit) return rateLimitWords(limit, false, now, false);
  return match[1] ? `The RPC endpoint answered HTTP ${match[1]}.` : "Could not reach either RPC endpoint.";
}

/** An error's message for a person: raw transport text becomes words, anything else is kept. */
export function errorMessage(error: unknown): string {
  return rpcMessage(error) ?? (error instanceof Error ? error.message : String(error));
}

const TARGET: Record<RateLimit["source"], string> = { rpc: "the RPC", server: "the server" };

/**
 * `retrying`: an automatic read is scheduled. Otherwise the screen's Try again button is the next step.
 * `reassure`: say the squadron is not affected; true for reads, where nothing was sent.
 */
export function rateLimitWords(limit: RateLimit, retrying: boolean, now = Date.now(), reassure = true): string {
  const head = `Too many requests to ${TARGET[limit.source]} right now.${reassure ? " The squadron and its funds are not affected." : ""}`;
  const left = limit.retryAt === null ? null : Math.ceil((limit.retryAt - now) / 1000);
  if (retrying) {
    if (left === null || left <= 0) return `${head} Reading again now.`;
    // The automatic read waits at most RATE_LIMIT_MAX_WAIT_MS, even when the server asked for longer.
    return left <= RATE_LIMIT_MAX_WAIT_MS / 1000 ? `${head} Reading again in ${left} s.` : `${head} Reading again in a few seconds.`;
  }
  if (left === null) return `${head} Try again in a few seconds.`;
  if (left <= 0) return `${head} Try again now.`;
  return `${head} Try again in ${left} ${left === 1 ? "second" : "seconds"}.`;
}

/** The line for a failed read: rate-limit words, or the screen's own line for any other cause. */
export function readErrorLine(error: unknown, fallback: string, retrying = false, now = Date.now()): string {
  const limit = rateLimit(error);
  return limit ? rateLimitWords(limit, retrying, now) : fallback;
}

/** react-query `retryDelay`: the server's wait for a rate limit, at most RATE_LIMIT_MAX_WAIT_MS; else react-query's default backoff. */
export function retryReadDelay(failureCount: number, error: unknown, now = Date.now()): number {
  const limit = rateLimit(error);
  if (limit && limit.retryAt !== null) return Math.min(Math.max(0, limit.retryAt - now), RATE_LIMIT_MAX_WAIT_MS);
  return Math.min(1000 * 2 ** failureCount, 30_000);
}

/** Automatic reads of a query after its retries are spent, so a screen never waits on "Try again" alone. */
export const REREADS = 3;

/** react-query `refetchInterval`: a failed, idle read is read again after the server's wait (5 s to 8 s), at most REREADS times. */
export function rereadDelay(query: { state: { status: string; fetchStatus: string; errorUpdateCount: number; error: unknown } }): number | false {
  const s = query.state;
  return s.status === "error" && s.fetchStatus === "idle" && s.errorUpdateCount <= REREADS ? Math.max(5_000, retryReadDelay(3, s.error)) : false;
}

export interface ReadQueryState {
  isError: boolean;
  error: unknown;
  failureReason: unknown;
  fetchStatus: string;
}

/**
 * What a read screen shows for a query. `failed` is true after retries are spent, and also while a
 * rate-limited read waits for its automatic retry, so the wait is explained instead of a blank skeleton.
 */
export function readFailure(q: ReadQueryState): { failed: boolean; retrying: boolean; error: unknown } {
  if (q.fetchStatus === "fetching" && rateLimit(q.failureReason)) return { failed: true, retrying: true, error: q.failureReason };
  return { failed: q.isError, retrying: false, error: q.isError ? q.error : null };
}

/**
 * `readFailure`, and also while a read with nothing to show waits for its automatic retry after any
 * failure, not only a rate limit, so a skeleton is never all a screen says while a read keeps failing.
 */
export function readWait(q: ReadQueryState & { data?: unknown }): { failed: boolean; retrying: boolean; error: unknown } {
  const f = readFailure(q);
  if (f.failed || q.data !== undefined || q.fetchStatus !== "fetching" || !q.failureReason) return f;
  return { failed: true, retrying: true, error: q.failureReason };
}
