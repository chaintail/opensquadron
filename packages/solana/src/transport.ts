import { array, integer, object, parseWire, ProtocolError, RpcError, string } from './wire.ts';

type Request = { jsonrpc: '2.0'; id: number; method: string; params: unknown[] };
type Pending = { request: Request; resolve: (value: unknown) => void; reject: (reason: unknown) => void };

export interface EndpointBatchLimits {
  /** Maximum JSON-RPC requests per HTTP batch envelope for this endpoint (>= 1). */
  batchSize?: number;
  /** Maximum account keys per `getMultipleAccounts` call for this endpoint (1..100). */
  accountsBatchSize?: number;
}

export type TransportOptions = {
  fetch?: typeof fetch;
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
  /** Default JSON-RPC batch size for endpoints without a per-endpoint override. */
  batchSize?: number;
  /** Default `getMultipleAccounts` key limit (1..100) for endpoints without a per-endpoint override. */
  accountsBatchSize?: number;
  /** Per-endpoint batch limits keyed by endpoint URL or hostname. */
  endpointLimits?: Record<string, EndpointBatchLimits>;
};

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

export class Transport {
  readonly endpoints: string[];
  readonly #fetch: typeof fetch;
  readonly #timeout: number;
  readonly #retries: number;
  readonly #delay: number;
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
    // Browsers refuse `fetch` called on any receiver but the window ("Illegal invocation"); calling
    // it through `this.#fetch(...)` would pass the transport. Call the global unbound instead.
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.#timeout = options.timeoutMs ?? 10_000;
    this.#retries = options.retries ?? 2;
    this.#delay = options.retryDelayMs ?? 100;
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
  async call(method: string, params: unknown[], pinned?: string): Promise<{ value: unknown; endpoint: string }> {
    const endpoints = pinned ? [pinned] : this.endpoints;
    let failure: unknown;
    for (const endpoint of endpoints) {
      for (let attempt = 0; attempt <= this.#retries; attempt++) {
        try {
          const value = await this.#enqueue(endpoint, method, params);
          return { value, endpoint };
        } catch (error) {
          if (error instanceof ProtocolError) {
            if (pinned !== undefined) throw error;
            failure = error;
            break; // Malformed read-path replies move directly to the next provider.
          }
          if ((error instanceof RpcError || error instanceof HttpError) && !error.retryable) throw error;
          failure = error;
          if (attempt < this.#retries) await new Promise(resolve => setTimeout(resolve, this.#delay * 2 ** attempt));
        }
      }
    }
    // Do not include endpoint URLs: they may contain credentials.
    if (failure instanceof ProtocolError) throw failure;
    throw new EndpointUnavailableError('RPC endpoints unavailable', { cause: failure });
  }
  #enqueue(endpoint: string, method: string, params: unknown[]): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const item: Pending = { request: { jsonrpc: '2.0', id: ++this.#id, method, params }, resolve, reject };
      // Sending has its own request; a batch retry must never resend another operation.
      if (method === 'sendTransaction' || this.batchLimit(endpoint) <= 1) {
        void this.#flush(endpoint, [item], false);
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
            void this.#flush(endpoint, slice, slice.length > 1);
          }
        });
      }
    });
  }
  async #flush(endpoint: string, pending: Pending[], allowFallback: boolean): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeout);
    try {
      const response = await this.#fetch(endpoint, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(pending.length === 1 ? pending[0]!.request : pending.map(p => p.request)),
        signal: controller.signal, redirect: 'error',
      });
      if (!response.ok) {
        if ((response.status === 403 || response.status === 413) && pending.length > 1 && allowFallback) {
          await response.body?.cancel().catch(() => {});
          this.#batchLimits.set(endpoint, 1);
          for (const item of pending) void this.#flush(endpoint, [item], false);
          return;
        }
        throw new HttpError(response.status);
      }
      const parsed = parseWire(await response.text());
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
          item.reject(new RpcError(integer(error.code), string(error.message)));
        } else item.resolve(reply.result);
      }
    } catch (error) {
      const reason = error instanceof SyntaxError ? new ProtocolError('Invalid RPC JSON') : error;
      for (const item of pending) item.reject(reason);
    } finally { clearTimeout(timer); }
  }
}
