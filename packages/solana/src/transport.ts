import { array, integer, natural, object, parseWire, ProtocolError, RpcError, string } from './wire.ts';

type Request = { jsonrpc: '2.0'; id: number; method: string; params: unknown[] };
type Pending = { request: Request; resolve: (value: unknown) => void; reject: (reason: unknown) => void };

export interface EndpointBatchLimits {
  /** Maximum JSON-RPC requests per HTTP batch envelope for this endpoint (>= 1). */
  batchSize?: number;
  /** Maximum account keys per `getMultipleAccounts` call for this endpoint (1..100). */
  accountsBatchSize?: number;
}

export type TransportOptions = {
  /** Only opt in on a display-only reader. Never use for transaction review, signing or confirmation. */
  projectionReads?: boolean;
  fetch?: typeof fetch;
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
  /** Optional cancellation signal applied to every transport request and retry sleep. */
  signal?: AbortSignal;
  /** Default JSON-RPC batch size for endpoints without a per-endpoint override. */
  batchSize?: number;
  /** Default `getMultipleAccounts` key limit (1..100) for endpoints without a per-endpoint override. */
  accountsBatchSize?: number;
  /** Per-endpoint batch limits keyed by endpoint URL or hostname. */
  endpointLimits?: Record<string, EndpointBatchLimits>;
};

export interface TransportCallOptions {
  signal?: AbortSignal;
  /** When true, JSON-RPC -32016 is thrown directly so the verified read layer can run its slot-lag backoff. */
  passThroughSlotLag?: boolean;
  /** Optional per-call timeout override (ms), capped to the configured timeout. */
  timeoutMs?: number;
}

export const DEFAULT_BATCH_SIZE = 20;
export const DEFAULT_ACCOUNTS_BATCH_SIZE = 100;
export const FALLBACK_ACCOUNTS_BATCH_SIZE = 10;

/**
 * Measured read-only batch limits for the public endpoints in `proof/rig.json`:
 * - `api.mainnet-beta.solana.com`: accepts 100 keys per `getMultipleAccounts`, rate-limits JSON-RPC
 *   batches of account reads (HTTP 429), so `batchSize: 1, accountsBatchSize: 100`.
 * - `solana-rpc.publicnode.com`: accepts at most 10 keys per `getMultipleAccounts` (HTTP 403 above 10)
 *   and at most 1 `getMultipleAccounts` per JSON-RPC batch (HTTP 400 above 1), so `batchSize: 1, accountsBatchSize: 10`.
 */
export const PUBLIC_ENDPOINT_LIMITS: Readonly<Record<string, Readonly<Required<EndpointBatchLimits>>>> = Object.freeze({
  'api.mainnet-beta.solana.com': Object.freeze({ batchSize: 1, accountsBatchSize: 100 }),
  'api.devnet.solana.com': Object.freeze({ batchSize: 1, accountsBatchSize: 100 }),
  'api.testnet.solana.com': Object.freeze({ batchSize: 1, accountsBatchSize: 100 }),
  'solana-rpc.publicnode.com': Object.freeze({ batchSize: 1, accountsBatchSize: 10 }),
  'solana-devnet-rpc.publicnode.com': Object.freeze({ batchSize: 1, accountsBatchSize: 10 }),
  'solana-testnet-rpc.publicnode.com': Object.freeze({ batchSize: 1, accountsBatchSize: 10 }),
});

export class HttpError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  constructor(status: number) {
    super(`RPC HTTP ${status}`);
    this.status = status;
    this.retryable = status === 408 || status === 429 || status >= 500;
  }
}

export class EndpointUnavailableError extends Error {}

/**
 * HTTP 429 from an RPC endpoint. It is an `EndpointUnavailableError`, so every fallback that moves to
 * the next endpoint still does; callers that need the cause read `retryAt` to say when to read again.
 */
export class RateLimitedError extends EndpointUnavailableError {
  readonly status = 429;
  readonly retryable = true;
  /** Endpoint host only: the path and query can hold credentials. */
  readonly host: string;
  /** Server-given wait in ms (Retry-After), when it sent one. */
  readonly retryAfterMs: number | undefined;
  /** Epoch ms after which the endpoint should accept requests again, when known. */
  readonly retryAt: number | undefined;
  /** JSON error code from the response body, for example `RATE_LIMITED`. */
  readonly code: string | undefined;
  constructor(host: string, retryAfterMs?: number, code?: string, now = Date.now()) {
    super('RPC rate limited');
    this.name = 'RateLimitedError';
    this.host = host;
    this.retryAfterMs = retryAfterMs;
    this.retryAt = retryAfterMs === undefined ? undefined : now + retryAfterMs;
    this.code = code;
  }
}

/** Retry-After as ms: whole seconds or an HTTP date. Undefined when absent or unreadable. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (value === null) return undefined;
  const text = value.trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  if (!/[a-z]/i.test(text)) return undefined;
  const at = Date.parse(text);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/** The rate limit behind a read failure, following `cause` links; null when the cause is something else. */
export function rateLimitOf(error: unknown): RateLimitedError | null {
  const seen = new Set<unknown>();
  for (let current = error, depth = 0; depth < 8 && current instanceof Error && !seen.has(current); depth++) {
    seen.add(current);
    if (current instanceof RateLimitedError) return current;
    current = current.cause;
  }
  return null;
}

async function rateLimited(endpoint: string, response: Response): Promise<RateLimitedError> {
  let code: string | undefined;
  try {
    const body = JSON.parse(await response.text()) as { error?: { code?: unknown } };
    if (typeof body?.error?.code === 'string') code = body.error.code;
  } catch { /* The body is optional. */ }
  return new RateLimitedError(new URL(endpoint).hostname, parseRetryAfter(response.headers.get('retry-after')), code);
}

function checkRange(value: number, min: number, max = Number.MAX_SAFE_INTEGER): void {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error('Invalid transport options');
}

function normalizeLimitKey(key: string): { kind: 'url' | 'host'; value: string } {
  if (key.includes('://')) {
    const url = new URL(key);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Invalid transport options');
    return { kind: 'url', value: url.href };
  }
  const host = key.trim().toLowerCase().replace(/\.$/, '');
  if (!host) throw new Error('Invalid transport options');
  return { kind: 'host', value: host };
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('Aborted', 'AbortError');
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function combineSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (!a) return b;
  if (!b) return a;
  return AbortSignal.any([a, b]);
}

function extractContextSlot(data: unknown): number | undefined {
  if (!data || typeof data !== 'object' || Array.isArray(data) || !('contextSlot' in data)) return undefined;
  try {
    return natural((data as Record<string, unknown>).contextSlot);
  } catch {
    return undefined;
  }
}

/**
 * Read sharing requires both `shareReads()` and a display-only transport with `projectionReads: true`.
 * Such transports send identical pure reads (same endpoint, method and params) once: a read in
 * flight is shared, and a successful answer is reused for `READ_REUSE_MS`. Failures are never kept, nor
 * answers whose context slot is behind the `minContextSlot` the read asked for.
 * Reads with a per-call timeout (slot-lag retries) and every other method always reach the network.
 */
export const READ_REUSE_MS = 2_000;
const READ_SHARE_MAX = 300;
const SHARED_METHODS = new Set([
  'getAccountInfo', 'getMultipleAccounts', 'getBalance', 'getTokenAccountsByOwner', 'getProgramAccounts',
  'getSignaturesForAddress', 'getTransaction',
]);
type SharedRead = { promise: Promise<unknown>; until?: number };
let readSharing = false;
const sharedReads = new Map<string, SharedRead>();

/** Enables or disables reuse among opted-in display readers. Signing readers remain isolated. */
export function shareReads(on = true): void {
  readSharing = on;
  sharedReads.clear();
}

/** Detach all pending and completed reads. Existing waiters can finish but cannot repopulate the cache. */
export function forgetSharedReads(): void {
  sharedReads.clear();
}

/** JSON with object keys sorted, so equal params give one key whatever their key order. */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    : v);
}

/** The shared answer for one caller; its own signal stops its wait without cancelling the read for others. */
function awaitShared(promise: Promise<unknown>, signal?: AbortSignal): Promise<unknown> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new ExternalAbortError(abortError(signal)));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new ExternalAbortError(abortError(signal)));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export class Transport {
  readonly endpoints: string[];
  readonly #fetch: typeof fetch;
  readonly #timeout: number;
  readonly #retries: number;
  readonly #delay: number;
  readonly #signal: AbortSignal | undefined;
  readonly #projectionReads: boolean;
  readonly #batchLimits = new Map<string, number>();
  readonly #accountsLimits = new Map<string, number>();
  #id = 0;
  #queues = new Map<string, Pending[]>();
  constructor(endpoints: string[], options: TransportOptions) {
    if (!endpoints.length) throw new Error('At least one RPC endpoint is required');
    this.endpoints = [...new Set(endpoints.map(endpoint => {
      const url = new URL(endpoint);
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error('RPC requires HTTP(S)');
      return url.href;
    }))];
    const customFetch = options.fetch;
    this.#fetch = customFetch && customFetch !== globalThis.fetch
      ? (input, init) => customFetch(input, init)
      : (input, init) => globalThis.fetch(input, init);
    this.#timeout = options.timeoutMs ?? 10_000;
    this.#retries = options.retries ?? 2;
    this.#delay = options.retryDelayMs ?? 100;
    this.#signal = options.signal;
    this.#projectionReads = options.projectionReads === true;
    checkRange(this.#timeout, 1);
    checkRange(this.#retries, 0);
    checkRange(this.#delay, 0);
    if (options.batchSize !== undefined) checkRange(options.batchSize, 1);
    if (options.accountsBatchSize !== undefined) checkRange(options.accountsBatchSize, 1, DEFAULT_ACCOUNTS_BATCH_SIZE);

    const urlLimits = new Map<string, EndpointBatchLimits>();
    const hostLimits = new Map<string, EndpointBatchLimits>();
    for (const [rawKey, limits] of Object.entries(options.endpointLimits ?? {})) {
      if (limits.batchSize !== undefined) checkRange(limits.batchSize, 1);
      if (limits.accountsBatchSize !== undefined) checkRange(limits.accountsBatchSize, 1, DEFAULT_ACCOUNTS_BATCH_SIZE);
      const parsed = normalizeLimitKey(rawKey);
      if (parsed.kind === 'url') urlLimits.set(parsed.value, limits);
      else hostLimits.set(parsed.value, limits);
    }

    for (const endpoint of this.endpoints) {
      const host = new URL(endpoint).hostname.toLowerCase().replace(/\.$/, '');
      const byUrl = urlLimits.get(endpoint);
      const byHost = hostLimits.get(host);
      const pub = PUBLIC_ENDPOINT_LIMITS[host];
      const batchSize = byUrl?.batchSize ?? byHost?.batchSize ?? options.batchSize ?? pub?.batchSize ?? DEFAULT_BATCH_SIZE;
      const accountsBatchSize = byUrl?.accountsBatchSize ?? byHost?.accountsBatchSize ?? options.accountsBatchSize ?? pub?.accountsBatchSize ?? DEFAULT_ACCOUNTS_BATCH_SIZE;
      this.#batchLimits.set(endpoint, batchSize);
      this.#accountsLimits.set(endpoint, accountsBatchSize);
    }
  }
  batchLimit(endpoint: string): number {
    return this.#batchLimits.get(endpoint) ?? DEFAULT_BATCH_SIZE;
  }
  accountsLimit(endpoint: string): number {
    return this.#accountsLimits.get(endpoint) ?? DEFAULT_ACCOUNTS_BATCH_SIZE;
  }
  /** Reduces and remembers the `getMultipleAccounts` key limit for `endpoint` after HTTP 403/413. */
  reduceAccountsLimit(endpoint: string, attempted: number): number | null {
    if (attempted <= 1) return null;
    const smaller = attempted > FALLBACK_ACCOUNTS_BATCH_SIZE ? FALLBACK_ACCOUNTS_BATCH_SIZE : 1;
    const updated = Math.min(this.accountsLimit(endpoint), smaller);
    this.#accountsLimits.set(endpoint, updated);
    return updated;
  }
  async call(
    method: string,
    params: unknown[],
    pinned?: string,
    callOptions?: TransportCallOptions,
  ): Promise<{ value: unknown; endpoint: string }> {
    const signal = combineSignals(this.#signal, callOptions?.signal);
    if (signal?.aborted) throw abortError(signal);
    const timeoutMs = callOptions?.timeoutMs !== undefined
      ? Math.min(this.#timeout, Math.max(1, callOptions.timeoutMs))
      : this.#timeout;
    const endpoints = pinned ? [pinned] : this.endpoints;
    let failure: unknown;
    let limited: RateLimitedError | undefined;
    let everyLimited = true;
    for (const endpoint of endpoints) {
      for (let attempt = 0; attempt <= this.#retries; attempt++) {
        if (signal?.aborted) throw abortError(signal);
        try {
          const value = await this.#enqueue(endpoint, method, params, signal, timeoutMs);
          return { value, endpoint };
        } catch (error) {
          if (signal?.aborted) throw abortError(signal);
          if (error instanceof ExternalAbortError) throw error.cause;
          if (callOptions?.passThroughSlotLag && error instanceof RpcError && error.code === -32016) throw error;
          if (error instanceof ProtocolError) {
            if (pinned !== undefined) throw error;
            failure = error;
            break; // Malformed read-path replies move directly to the next provider.
          }
          if ((error instanceof RpcError || error instanceof HttpError) && !error.retryable) throw error;
          failure = error;
          // A display query can schedule a new read at retryAt. Don't spend the
          // ordinary 100/200 ms retries on an endpoint that just said to wait.
          // Continue to independent providers, or surface the wait when pinned.
          if (this.#projectionReads && error instanceof RateLimitedError && (error.retryAfterMs ?? 0) > 0
              && method !== 'sendTransaction' && method !== 'simulateTransaction') break;
          if (attempt < this.#retries) await sleepAbortable(this.#delay * 2 ** attempt, signal);
        }
      }
      // The endpoint's last failure says whether it was rate limited; keep the latest known retry time.
      if (!(failure instanceof RateLimitedError)) everyLimited = false;
      else if (!limited || (failure.retryAt ?? 0) > (limited.retryAt ?? 0)) limited = failure;
    }
    // Do not include endpoint URLs: they may contain credentials.
    if (failure instanceof ProtocolError) throw failure;
    // The rate limit is the reported cause only when every endpoint tried answered 429.
    if (limited && everyLimited) throw limited;
    throw new EndpointUnavailableError('RPC endpoints unavailable', { cause: failure });
  }
  #enqueue(endpoint: string, method: string, params: unknown[], signal?: AbortSignal, timeoutMs = this.#timeout): Promise<unknown> {
    if (method === 'sendTransaction') {
      // Answers read before or during a send may predate it.
      sharedReads.clear();
      const sent = this.#request(endpoint, method, params, signal, timeoutMs, true);
      void sent.finally(() => sharedReads.clear()).catch(() => {});
      return sent;
    }
    const isolated = signal !== undefined || timeoutMs !== this.#timeout;
    if (!this.#projectionReads || !readSharing || !SHARED_METHODS.has(method) || timeoutMs !== this.#timeout) {
      return this.#request(endpoint, method, params, signal, timeoutMs, isolated);
    }
    const key = `${endpoint} ${method} ${stableJson(params)}`;
    const min = (params.find(p => p !== null && typeof p === 'object' && 'minContextSlot' in p) as { minContextSlot?: unknown } | undefined)?.minContextSlot;
    const now = Date.now();
    let entry = sharedReads.get(key);
    if (!entry || (entry.until !== undefined && entry.until <= now)) {
      for (const [k, e] of sharedReads) if (e.until !== undefined && e.until <= now) sharedReads.delete(k);
      if (sharedReads.size >= READ_SHARE_MAX) sharedReads.delete(sharedReads.keys().next().value!);
      // No caller's signal cancels a shared read; each caller stops waiting on its own signal instead.
      const created: SharedRead = { promise: this.#request(endpoint, method, params, undefined, timeoutMs, isolated) };
      sharedReads.set(key, created);
      created.promise.then(
        (value) => {
          if (sharedReads.get(key) !== created) return;
          // A reply behind the asked slot fails the caller's slot check; keeping it would repeat that failure.
          const slot = Number((value as { context?: { slot?: unknown } } | null)?.context?.slot);
          if (min === undefined || slot >= Number(min)) created.until = Date.now() + READ_REUSE_MS;
          else sharedReads.delete(key);
        },
        () => { if (sharedReads.get(key) === created) sharedReads.delete(key); },
      );
      entry = created;
    }
    return awaitShared(entry.promise, signal).catch((error: unknown) => {
      // Another caller's cancellation stopped the shared read; a caller still waiting reads on its own.
      if (error instanceof ExternalAbortError && !signal?.aborted) return this.#request(endpoint, method, params, signal, timeoutMs, isolated);
      throw error;
    });
  }
  #request(endpoint: string, method: string, params: unknown[], signal: AbortSignal | undefined, timeoutMs: number, isolated: boolean): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const item: Pending = { request: { jsonrpc: '2.0', id: ++this.#id, method, params }, resolve, reject };
      // Sending has its own request; a batch retry must never resend another operation.
      // Requests with per-call cancellation or custom timeout stay isolated from shared batches.
      if (method === 'sendTransaction' || this.batchLimit(endpoint) <= 1 || isolated) {
        void this.#flush(endpoint, [item], false, signal, timeoutMs);
        return;
      }
      const queue = this.#queues.get(endpoint);
      if (queue) queue.push(item);
      else {
        this.#queues.set(endpoint, [item]);
        queueMicrotask(() => {
          const pending = this.#queues.get(endpoint)!;
          this.#queues.delete(endpoint);
          const limit = this.batchLimit(endpoint);
          for (let i = 0; i < pending.length; i += limit) {
            const slice = pending.slice(i, i + limit);
            void this.#flush(endpoint, slice, slice.length > 1, undefined, this.#timeout);
          }
        });
      }
    });
  }
  async #flush(endpoint: string, pending: Pending[], allowFallback: boolean, callerSignal?: AbortSignal, timeoutMs = this.#timeout): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const fetchSignal = combineSignals(controller.signal, callerSignal) ?? controller.signal;
    try {
      const response = await this.#fetch(endpoint, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(pending.length === 1 ? pending[0]!.request : pending.map(p => p.request)),
        signal: fetchSignal, redirect: 'error',
      });
      if (!response.ok) {
        if ((response.status === 403 || response.status === 413) && pending.length > 1 && allowFallback) {
          await response.body?.cancel().catch(() => {});
          this.#batchLimits.set(endpoint, 1);
          for (const item of pending) void this.#flush(endpoint, [item], false, callerSignal, timeoutMs);
          return;
        }
        if (response.status === 429) throw await rateLimited(endpoint, response);
        throw new HttpError(response.status);
      }
      const parsed = parseWire(await response.text(), pending.some(item => item.request.method === 'getTransaction'));
      const replies = pending.length === 1 ? [parsed] : array(parsed);
      const byId = new Map<number, Record<string, unknown>>();
      for (const reply of replies) {
        const row = object(reply);
        const id = integer(row.id);
        if (row.jsonrpc !== '2.0' || byId.has(id) || !pending.some(p => p.request.id === id)) throw new ProtocolError('Invalid RPC response id');
        if (('error' in row) === ('result' in row)) throw new ProtocolError('Expected result or error');
        byId.set(id, row);
      }
      if (byId.size !== pending.length) throw new ProtocolError('Incomplete RPC batch');
      for (const item of pending) {
        const reply = byId.get(item.request.id)!;
        if ('error' in reply) {
          const error = object(reply.error);
          item.reject(new RpcError(integer(error.code), string(error.message), extractContextSlot(error.data)));
        } else item.resolve(reply.result);
      }
    } catch (error) {
      let reason: unknown = error instanceof SyntaxError ? new ProtocolError('Invalid RPC JSON') : error;
      if (callerSignal?.aborted) {
        reason = new ExternalAbortError(abortError(callerSignal));
      } else if (!controller.signal.aborted && error instanceof Error && error.name === 'AbortError') {
        reason = new ExternalAbortError(error);
      }
      for (const item of pending) item.reject(reason);
    } finally { clearTimeout(timer); }
  }
}

class ExternalAbortError extends Error {
  constructor(cause: unknown) {
    super('Request cancelled', { cause });
  }
}
