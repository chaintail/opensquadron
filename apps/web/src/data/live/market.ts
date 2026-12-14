import {
  CallLogEntrySchema, GlobalMetricsSchema, PoolLiquiditySchema, PricePointSchema, ReadingExactSchema,
} from "@opensquadron/contracts";
import type { Address, CallLogEntry, Exact, HistoryRange, MarketData, Reading } from "@opensquadron/contracts";
import { createKeylessMarket } from "@opensquadron/market/keyless";
import type { KeylessOptions } from "@opensquadron/market/keyless";
import { MarketNotConfiguredError, serverRateLimited, unavailable } from "./errors.ts";

export interface LiveMarketOptions {
  serverUrl?: string;
  fetch?: typeof fetch;
  market?: Pick<MarketData, "prices"> & Partial<MarketData>;
  keyless?: KeylessOptions;
}

/** Only public read endpoints are used. Provider credentials stay behind the server. */
export function liveMarket(options: LiveMarketOptions, signal: AbortSignal) {
  const customFetch = options.fetch;
  const transport: typeof fetch = customFetch && customFetch !== globalThis.fetch
    ? (url, init) => customFetch(url, init)
    : (url, init) => globalThis.fetch(url, init);
  const requestFetch: typeof fetch = (url, init) => transport(url, {
    ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
  });
  const keyless = createKeylessMarket({ ...options.keyless, jupiter: { ...options.keyless?.jupiter, fetch: requestFetch } });
  const root = options.serverUrl?.replace(/\/$/, "");
  async function get(path: string, query: Record<string, string> = {}): Promise<unknown> {
    if (!root) throw new MarketNotConfiguredError();
    const response = await requestFetch(`${root}/v1/market/${path}?${new URLSearchParams(query)}`, {
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(8_000),
    });
    if (response.status === 429) throw serverRateLimited(response);
    if (response.status === 503) {
      const body: unknown = await response.json().catch(() => null);
      signal.throwIfAborted();
      if (body && typeof body === "object" && "error" in body && body.error &&
          typeof body.error === "object" && "code" in body.error &&
          body.error.code === "PROVIDER_NOT_CONFIGURED") throw new MarketNotConfiguredError();
    }
    if (!response.ok) unavailable(`Market read failed (${response.status})`);
    return response.json();
  }
  async function prices(mints: (Address | "SOL")[]): Promise<Record<string, Reading<Exact>>> {
    const wanted = [...new Set(mints)];
    if (!wanted.length) return {};
    const primary: Record<string, Reading<Exact>> = {};
    try {
      const raw = options.market ? await options.market.prices(wanted) : root ? await get("prices", { mints: wanted.join(",") }) : {};
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid price map");
      const map = raw as Record<string, unknown>;
      for (const mint of wanted) {
        if (!Object.hasOwn(map, mint)) continue;
        const parsed = ReadingExactSchema.safeParse(map[mint]);
        if (parsed.success) primary[mint] = parsed.data;
      }
    } catch (error) { signal.throwIfAborted(); /* Keyless prices remain available during server outages. */ }
    const missing = wanted.filter(mint => !primary[mint] || primary[mint]!.stale);
    if (missing.length) {
      try {
        const fallback = await keyless.prices(missing);
        for (const mint of missing) if (fallback[mint] && (!fallback[mint]!.stale || !primary[mint])) primary[mint] = fallback[mint]!;
      } catch (error) { signal.throwIfAborted(); if (!Object.keys(primary).length) throw error; }
    }
    return Object.fromEntries(wanted.flatMap(mint => primary[mint] ? [[mint, primary[mint]!]] : []));
  }
  return {
    prices,
    async history(mint: Address | "SOL", range: HistoryRange) {
      return PricePointSchema.array().parse(options.market?.history ? await options.market.history(mint, range) : await get("history", { mint, range }));
    },
    async pools(mint: Address) {
      return PoolLiquiditySchema.array().parse(options.market?.pools ? await options.market.pools(mint) : await get("pools", { mint }));
    },
    async global() { return GlobalMetricsSchema.parse(options.market?.global ? await options.market.global() : await get("global")); },
    async calls(): Promise<CallLogEntry[]> { return root ? CallLogEntrySchema.array().parse(await get("calls")) : []; },
  };
}
