import { JsonRpcRequestSchema } from "@opensquadron/contracts";
import type { JsonRpcRequest, JsonRpcResponse } from "@opensquadron/contracts";
import { isAllowedMethod } from "./allowlist.ts";
import { callProvider, isUnhealthy, ProviderFailure } from "./providers.ts";
import type { Provider } from "./providers.ts";
import { ReadCache, sharedKey } from "./shared-reads.ts";

export const MAX_BATCH = 10;
const METHOD_NOT_ALLOWED = -32601;
const INVALID_REQUEST = -32600;
const INTERNAL = -32603;

/** A batch item that goes upstream; a shared read also carries its key and the promise callers join. */
type Outgoing = { index: number; request: JsonRpcRequest; key?: string; done?: PromiseWithResolvers<JsonRpcResponse> };

export class AllProvidersFailed extends Error {}

/** Every provider is rate limiting (HTTP 429) and none frees up before the request's queue deadline. */
export class ProvidersBusy extends Error {
  readonly retryAfterSeconds: number;
  constructor(retryAfterSeconds: number) { super("The RPC provider is busy."); this.retryAfterSeconds = retryAfterSeconds; }
}

export interface ProxyOptions {
  providers: Provider[];
  fetcher: typeof fetch;
  timeoutMs: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** How long a provider that failed is skipped while another one is available. */
  cooldownMs: number;
  /** Longest a request waits in total for a provider paused by HTTP 429. */
  queueMaxMs: number;
  /** Requests released per second to a provider after its pause, until its queue is empty. */
  drainRps: number;
  /** How long a successful shared read is reused; 0 keeps only in-flight sharing. */
  cacheMs: number;
}

/** A request waiting for its turn at a provider paused by HTTP 429; `release(late)` lets it go, or says it would be served after its deadline. */
type Waiter = { deadline: number; release: (late?: number) => void };

/** A provider's 429 state: paused until a time, then its waiting requests are let through one per turn, oldest first. */
type Lane = { pausedUntil: number; nextTurn: number; queue: Waiter[]; pumping: boolean };

export class RpcProxy {
  private readonly options: ProxyOptions;
  private readonly downUntil = new Map<string, number>();
  private readonly lanes = new Map<string, Lane>();
  private readonly inflight = new Map<string, Promise<JsonRpcResponse>>();
  private readonly cache: ReadCache;
  constructor(options: ProxyOptions) { this.options = options; this.cache = new ReadCache(options.cacheMs); }

  /** Providers to try, in order: healthy ones first, then those cooling down. */
  private order(): Provider[] {
    const now = this.options.now();
    const up: Provider[] = [], down: Provider[] = [];
    for (const p of this.options.providers) ((this.downUntil.get(p.name) ?? 0) > now ? down : up).push(p);
    return [...up, ...down];
  }

  private lane(name: string): Lane {
    let lane = this.lanes.get(name);
    if (!lane) this.lanes.set(name, lane = { pausedUntil: 0, nextTurn: 0, queue: [], pumping: false });
    return lane;
  }

  /** A new request may call the provider now: it is not paused and nobody is waiting for it. */
  private open(lane: Lane): boolean {
    return lane.queue.length === 0 && Math.max(lane.pausedUntil, lane.nextTurn) <= this.options.now();
  }

  /** Time a request joining the back of the provider's queue now would get its turn. */
  private backlog(lane: Lane): number {
    return Math.max(this.options.now(), lane.pausedUntil, lane.nextTurn) + lane.queue.length * (1000 / this.options.drainRps);
  }

  /** Lets waiting requests through one per `1000 / drainRps` ms once the pause ends; a waiter keeps its place when a new 429 extends the pause. */
  private async pump(lane: Lane): Promise<void> {
    if (lane.pumping) return;
    lane.pumping = true;
    const { now, sleep } = this.options;
    const interval = 1000 / this.options.drainRps;
    while (lane.queue.length > 0) {
      const turn = Math.max(now(), lane.pausedUntil, lane.nextTurn);
      let place = 0; // a waiter whose turn in line falls after its deadline leaves now
      lane.queue = lane.queue.filter((w) => {
        const at = turn + place * interval;
        if (at > w.deadline) { w.release(at); return false; }
        place++;
        return true;
      });
      if (lane.queue.length === 0) break;
      if (turn > now()) { await sleep(turn - now()); continue; }
      lane.nextTurn = turn + interval;
      lane.queue.shift()!.release();
    }
    lane.pumping = false;
  }

  /** Waits for a turn; `front` puts back at the head of the line a request whose turn just met another 429. */
  private wait(lane: Lane, deadline: number, front: boolean): Promise<number | undefined> {
    return new Promise((release) => {
      if (front) lane.queue.unshift({ deadline, release });
      else lane.queue.push({ deadline, release });
      void this.pump(lane);
    });
  }

  private async forward(payload: unknown, accept: (body: unknown) => boolean, deadline: number): Promise<unknown> {
    const { now, providers } = this.options;
    const failed = new Set<string>(); // failed for a reason other than 429: not tried again by this request
    let released: string | undefined; // provider whose queue just let this request through
    for (;;) {
      let front = false;
      for (const provider of this.order()) {
        const lane = this.lane(provider.name);
        if (failed.has(provider.name) || (provider.name !== released && !this.open(lane))) continue;
        try {
          const body = await callProvider(provider, payload, this.options.fetcher, this.options.timeoutMs);
          if (!accept(body)) throw new ProviderFailure(`${provider.name} sent an unusable answer`);
          this.downUntil.delete(provider.name);
          return body;
        } catch (error) {
          if (!(error instanceof ProviderFailure)) throw error;
          if (error.busyMs !== undefined) {
            lane.pausedUntil = Math.max(lane.pausedUntil, now() + error.busyMs);
            front ||= provider.name === released;
          } else {
            failed.add(provider.name);
            this.downUntil.set(provider.name, now() + this.options.cooldownMs);
          }
        }
      }
      // Whatever is left is paused by a 429 or has a queue: wait in the shortest line.
      const waiting = providers.filter((p) => !failed.has(p.name));
      if (waiting.length === 0) throw new AllProvidersFailed("No RPC provider could answer.");
      const next = waiting.reduce((a, b) => (this.backlog(this.lane(b.name)) < this.backlog(this.lane(a.name)) ? b : a));
      const late = await this.wait(this.lane(next.name), deadline, front && next.name === released);
      if (late !== undefined) {
        if (failed.size > 0) throw new AllProvidersFailed("No RPC provider could answer.");
        throw new ProvidersBusy(Math.max(1, Math.ceil((late - now()) / 1000)));
      }
      released = next.name;
    }
  }

  /** Handles one validated request or batch body. Refused methods never reach a provider. */
  async handle(body: unknown, purpose: "fresh" | "projection" = "fresh"): Promise<JsonRpcResponse | JsonRpcResponse[]> {
    if (Array.isArray(body)) {
      if (body.length === 0 || body.length > MAX_BATCH) throw new RangeError("batch size");
      return this.batch(body, this.options.now() + this.options.queueMaxMs, purpose === "projection");
    }
    return (await this.batch([body], this.options.now() + this.options.queueMaxMs, purpose === "projection"))[0]!;
  }

  /** `deadline` ends any wait for a paused provider; `retried` marks a joiner already sent again after a failure other than busy. */
  private async batch(items: unknown[], deadline: number, projection: boolean, retried = false): Promise<JsonRpcResponse[]> {
    const out: JsonRpcResponse[] = new Array(items.length);
    const forwarded: Outgoing[] = [];
    const joined: Promise<void>[] = [];
    items.forEach((item, index) => {
      const parsed = JsonRpcRequestSchema.safeParse(item);
      if (!parsed.success) {
        out[index] = { jsonrpc: "2.0", id: null, error: { code: INVALID_REQUEST, message: "Invalid JSON-RPC request." } };
        return;
      }
      const request = parsed.data as JsonRpcRequest;
      if (!isAllowedMethod(request.method)) {
        out[index] = { jsonrpc: "2.0", id: request.id, error: { code: METHOD_NOT_ALLOWED, message: "Method not allowed." } };
        return;
      }
      // An identical shared read answered moments ago, or already on its way upstream, is not sent again.
      const key = projection ? sharedKey(request) : undefined;
      if (key === undefined) { forwarded.push({ index, request }); return; }
      const cached = this.cache.get(key, this.options.now());
      const pending = this.inflight.get(key);
      if (cached) out[index] = { ...cached, id: request.id };
      else if (pending) joined.push(pending.then(
        (answer) => { out[index] = { ...answer, id: request.id }; },
        // The shared call failed for another caller's reasons (its deadline, its batch): with time left, ask again.
        async (error: unknown) => {
          const busy = error instanceof ProvidersBusy;
          if (this.options.now() >= deadline || (retried && !busy)) throw error;
          out[index] = (await this.batch([item], deadline, projection, retried || !busy))[0]!;
        },
      ));
      else {
        const done = Promise.withResolvers<JsonRpcResponse>();
        done.promise.catch(() => {}); // callers that joined it see the failure through their own copy
        this.inflight.set(key, done.promise);
        forwarded.push({ index, request, key, done });
      }
    });
    await Promise.all([this.send(forwarded, out, deadline), ...joined]);
    return out;
  }

  private async send(forwarded: Outgoing[], out: JsonRpcResponse[], deadline: number): Promise<void> {
    if (forwarded.length === 0) return;
    try {
      // Upstream ids are positions in this batch, so a client's duplicate or odd ids cannot confuse matching.
      const payload = forwarded.map(({ request }, n) => ({ ...request, id: n }));
      const single = payload.length === 1;
      const valid = (r: unknown): r is JsonRpcResponse =>
        typeof r === "object" && r !== null && (r as JsonRpcResponse).jsonrpc === "2.0" && !isUnhealthy(r as JsonRpcResponse);
      const body = await this.forward(single ? payload[0] : payload, (b) => {
        if (single) return valid(b);
        return Array.isArray(b) && payload.every((_, n) => b.some((r) => valid(r) && (r as JsonRpcResponse).id === n));
      }, deadline);
      const answers = (Array.isArray(body) ? body : [body]) as JsonRpcResponse[];
      forwarded.forEach(({ index, request, key, done }, n) => {
        const answer = answers.find((a) => a.id === n)
          ?? { jsonrpc: "2.0", id: n, error: { code: INTERNAL, message: "No answer from provider." } };
        out[index] = { ...answer, id: request.id };
        if (key === undefined) return;
        this.inflight.delete(key);
        this.cache.set(key, answer, this.options.now());
        done!.resolve(answer);
      });
    } catch (error) {
      for (const { key, done } of forwarded) if (key !== undefined) { this.inflight.delete(key); done!.reject(error); }
      throw error;
    }
  }
}
