import { JsonRpcRequestSchema } from "@opensquadron/contracts";
import type { JsonRpcRequest, JsonRpcResponse } from "@opensquadron/contracts";
import { isAllowedMethod } from "./allowlist.ts";
import { callProvider, isUnhealthy, ProviderFailure } from "./providers.ts";
import type { Provider } from "./providers.ts";

export const MAX_BATCH = 10;
const METHOD_NOT_ALLOWED = -32601;
const INVALID_REQUEST = -32600;
const INTERNAL = -32603;

export class AllProvidersFailed extends Error {}

export interface ProxyOptions {
  providers: Provider[];
  fetcher: typeof fetch;
  timeoutMs: number;
  now: () => number;
  /** How long a provider that failed is skipped while another one is available. */
  cooldownMs: number;
}

export class RpcProxy {
  private readonly options: ProxyOptions;
  private readonly downUntil = new Map<string, number>();
  constructor(options: ProxyOptions) { this.options = options; }

  /** Providers to try, in order: healthy ones first, then those cooling down. */
  private order(): Provider[] {
    const now = this.options.now();
    const up: Provider[] = [], down: Provider[] = [];
    for (const p of this.options.providers) ((this.downUntil.get(p.name) ?? 0) > now ? down : up).push(p);
    return [...up, ...down];
  }

  private async forward(payload: unknown, accept: (body: unknown) => boolean): Promise<unknown> {
    for (const provider of this.order()) {
      try {
        const body = await callProvider(provider, payload, this.options.fetcher, this.options.timeoutMs);
        if (!accept(body)) throw new ProviderFailure(`${provider.name} sent an unusable answer`);
        this.downUntil.delete(provider.name);
        return body;
      } catch (error) {
        if (!(error instanceof ProviderFailure)) throw error;
        this.downUntil.set(provider.name, this.options.now() + this.options.cooldownMs);
      }
    }
    throw new AllProvidersFailed("No RPC provider could answer.");
  }

  /** Handles one validated request or batch body. Refused methods never reach a provider. */
  async handle(body: unknown): Promise<JsonRpcResponse | JsonRpcResponse[]> {
    if (Array.isArray(body)) {
      if (body.length === 0 || body.length > MAX_BATCH) throw new RangeError("batch size");
      return this.batch(body);
    }
    return (await this.batch([body]))[0]!;
  }

  private async batch(items: unknown[]): Promise<JsonRpcResponse[]> {
    const out: JsonRpcResponse[] = new Array(items.length);
    const forwarded: { index: number; request: JsonRpcRequest }[] = [];
    items.forEach((item, index) => {
      const parsed = JsonRpcRequestSchema.safeParse(item);
      if (!parsed.success) {
        out[index] = { jsonrpc: "2.0", id: null, error: { code: INVALID_REQUEST, message: "Invalid JSON-RPC request." } };
      } else if (!isAllowedMethod(parsed.data.method)) {
        out[index] = { jsonrpc: "2.0", id: parsed.data.id, error: { code: METHOD_NOT_ALLOWED, message: "Method not allowed." } };
      } else forwarded.push({ index, request: parsed.data as JsonRpcRequest });
    });
    if (forwarded.length === 0) return out;
    // Upstream ids are positions in this batch, so a client's duplicate or odd ids cannot confuse matching.
    const payload = forwarded.map(({ request }, n) => ({ ...request, id: n }));
    const single = payload.length === 1;
    const valid = (r: unknown): r is JsonRpcResponse =>
      typeof r === "object" && r !== null && (r as JsonRpcResponse).jsonrpc === "2.0" && !isUnhealthy(r as JsonRpcResponse);
    const body = await this.forward(single ? payload[0] : payload, (b) => {
      if (single) return valid(b);
      return Array.isArray(b) && payload.every((_, n) => b.some((r) => valid(r) && (r as JsonRpcResponse).id === n));
    });
    const answers = (Array.isArray(body) ? body : [body]) as JsonRpcResponse[];
    forwarded.forEach(({ index, request }, n) => {
      const answer = answers.find((a) => a.id === n);
      out[index] = answer
        ? { ...answer, id: request.id }
        : { jsonrpc: "2.0", id: request.id, error: { code: INTERNAL, message: "No answer from provider." } };
    });
    return out;
  }
}
