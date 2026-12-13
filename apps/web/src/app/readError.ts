/**
 * Read errors in words a person can act on. A rate limit (HTTP 429 from an RPC endpoint or from the
 * app server) says what to do next and when another read is due.
 * Every other cause keeps the screen's own line.
 */
import { EndpointUnavailableError, rateLimitOf } from "@opensquadron/solana";
import { LiveDataError, MarketNotConfiguredError } from "../data/live/errors.ts";

/** A rejected module import can stay rejected for the lifetime of this document. */
export class AccountModuleError extends Error {
  constructor() {
    super("Couldn’t load account data. Check your connection and reload the page.");
  }
}

/** Only schedule waits representable by a browser timer. Never wrap a huge wait into an immediate retry. */
const MAX_TIMER_MS = 2_147_483_647;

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

/** A transport problem tells us nothing about the state of a payment. Only give read guidance here. */
export function rateLimitWords(limit: RateLimit, retrying: boolean, now = Date.now(), read = true): string {
  const rpc = limit.source === "rpc";
  const head = rpc ? "The RPC endpoint is busy." : "The server is busy.";
  const hint = rpc && read && !retrying ? " You can use your own RPC in Settings under Endpoints." : "";
  const wait = limit.retryAt === null ? null : limit.retryAt - now;
  if (wait !== null && (!Number.isFinite(wait) || wait > MAX_TIMER_MS)) return head + " Try again later." + hint;
  const action = retrying ? "Retrying" : "Try again";
  if (wait === null) return head + " " + action + " in a few seconds." + hint;
  const seconds = Math.ceil(wait / 1000);
  if (seconds <= 0) return head + " " + action + " now." + hint;
  if (seconds > 120) {
    const minutes = Math.ceil(seconds / 60);
    return head + " " + action + " in about " + minutes + " minutes." + hint;
  }
  return head + " " + action + " in " + seconds + (seconds === 1 ? " second." : " seconds.") + hint;
}

/** The line for a failed read: rate-limit words, or the screen's own line for any other cause. */
export function readErrorLine(error: unknown, fallback: string, retrying = false, now = Date.now()): string {
  const limit = rateLimit(error);
  return limit ? rateLimitWords(limit, retrying, now) : fallback;
}

/** Respect Retry-After instead of retrying early and extending the throttle. */
export function retryRead(failureCount: number, error: unknown, now = Date.now()): boolean {
  if (error instanceof MarketNotConfiguredError || error instanceof AccountModuleError) return false;
  const at = rateLimit(error)?.retryAt;
  return failureCount < 2 && (at == null || (Number.isFinite(at) && at - now <= MAX_TIMER_MS));
}


export function retryReadDelay(failureCount: number, error: unknown, now = Date.now()): number {
  const limit = rateLimit(error);
  if (limit && limit.retryAt !== null) return Math.min(Math.max(0, limit.retryAt - now), MAX_TIMER_MS);
  return Math.min(1000 * 2 ** failureCount, 30_000);
}

/** Automatic reads of a query after its retries are spent, so a screen never waits on "Try again" alone. */
export const REREADS = 3;

/** react-query `refetchInterval`: a failed, idle read is read again after the server's wait (at least 5 s), at most REREADS times. */
export function rereadDelay(query: { state: { status: string; fetchStatus: string; errorUpdateCount: number; error: unknown } }): number | false {
  const s = query.state;
  return s.status === "error" && s.fetchStatus === "idle" && s.errorUpdateCount <= REREADS && retryRead(0, s.error) ? Math.max(5_000, retryReadDelay(3, s.error)) : false;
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
