import { array, integer, object, parseWire, ProtocolError, RpcError, string } from './wire.ts';

type Request = { jsonrpc: '2.0'; id: number; method: string; params: unknown[] };
type Pending = { request: Request; resolve: (value: unknown) => void; reject: (reason: unknown) => void };
type Options = {
  fetch?: typeof fetch;
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
  batchSize?: number;
};
class HttpError extends Error {
  readonly retryable: boolean;
  constructor(status: number) {
    super(`RPC HTTP ${status}`);
    this.retryable = status === 408 || status === 429 || status >= 500;
  }
}

export class EndpointUnavailableError extends Error {}

export class Transport {
  readonly endpoints: string[];
  readonly #fetch: typeof fetch;
  readonly #timeout: number;
  readonly #retries: number;
  readonly #delay: number;
  readonly #batch: number;
  #id = 0;
  #queues = new Map<string, Pending[]>();
  constructor(endpoints: string[], options: Options) {
    if (!endpoints.length) throw new Error('At least one RPC endpoint is required');
    this.endpoints = [...new Set(endpoints.map(endpoint => {
      const url = new URL(endpoint);
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error('RPC requires HTTP(S)');
      return url.href;
    }))];
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#timeout = options.timeoutMs ?? 10_000;
    this.#retries = options.retries ?? 2;
    this.#delay = options.retryDelayMs ?? 100;
    this.#batch = options.batchSize ?? 20;
    for (const [value, min] of [[this.#timeout, 1], [this.#retries, 0], [this.#delay, 0], [this.#batch, 1]] as const) {
      if (!Number.isSafeInteger(value) || value < min) throw new Error('Invalid transport options');
    }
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
      if (method === 'sendTransaction') { void this.#flush(endpoint, [item]); return; }
      const queue = this.#queues.get(endpoint);
      if (queue) queue.push(item);
      else {
        this.#queues.set(endpoint, [item]);
        queueMicrotask(() => {
          const pending = this.#queues.get(endpoint)!;
          this.#queues.delete(endpoint);
          for (let i = 0; i < pending.length; i += this.#batch) void this.#flush(endpoint, pending.slice(i, i + this.#batch));
        });
      }
    });
  }
  async #flush(endpoint: string, pending: Pending[]): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeout);
    try {
      const response = await this.#fetch(endpoint, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(pending.length === 1 ? pending[0]!.request : pending.map(p => p.request)),
        signal: controller.signal, redirect: 'error',
      });
      if (!response.ok) throw new HttpError(response.status);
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
