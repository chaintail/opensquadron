/**
 * The composite reader: several market providers behind one cache, with the gap between providers
 * in basis points, a staleness verdict of its own, and an optional call log. Read path only.
 */
import type { Address, Exact, GlobalMetrics, HistoryRange, MarketData, PoolLiquidity, PricePoint, Reading, TokenInfo } from "@opensquadron/contracts";
import { exactSign, gapBpsRoundUp } from "./decimal.ts";
import type { CallLog } from "./calllog.ts";

/** A provider the composite can read. Keyless sources offer prices only. */
export type MarketSource = Pick<MarketData, "id" | "prices"> & Partial<Pick<MarketData, "history" | "pools" | "tokenInfo" | "global" | "attribution">>;
export type MarketSourceId = MarketSource["id"];

export interface CompositeOptions {
  providers: readonly MarketSource[];
  now?: () => number;
  /** Where the calls are logged; reads it back through `calls`. */
  log?: CallLog;
  /** Which provider supplies the reference price first. Default: cmc, coingecko, keyless. */
  priceOrder?: readonly MarketSourceId[];
  /** Which provider supplies pools first. Default: coingecko, cmc. */
  poolOrder?: readonly MarketSourceId[];
  /** How long an answer is served from the cache without asking the provider again. Default 15 000 ms. */
  cacheTtlMs?: number;
  /** A reading older than this (from its source time, else from when it was observed) is stale. Default 120 000 ms. */
  maxAgeMs?: number;
  /** Per reading source (`cmc`, `coingecko`, `pyth`, `jupiter`) override of `maxAgeMs`. */
  maxAgeBySourceMs?: Partial<Record<Reading<Exact>["source"], number>>;
  /** Providers further apart than this many basis points raise the mark. Default 100. */
  disagreementBps?: number;
}

/** What the composite says about the providers that priced one asset. */
export interface Disagreement {
  /** The widest gap to the reference, in whole basis points rounded up; null when fewer than two fresh readings could be compared. */
  bps: number | null;
  /** True when `bps` is above the configured limit. */
  marked: boolean;
  /** The limit the mark was judged against. */
  limitBps: number;
  /** Sources compared, reference first. */
  compared: Reading<Exact>["source"][];
}

/** A price reading that is also a plain `Reading<Exact>`: the reference provider's value, with the whole picture alongside. */
export interface CompositeReading extends Reading<Exact> {
  disagreement: Disagreement;
  /** Every provider reading behind this one, in priority order, each with its own staleness as judged now. */
  readings: Reading<Exact>[];
}

export interface CompositeMarket {
  prices(mints: (Address | "SOL")[]): Promise<Record<string, CompositeReading>>;
  history(mint: Address | "SOL", range: HistoryRange): Promise<PricePoint[]>;
  pools(mint: Address): Promise<PoolLiquidity[]>;
  tokenInfo(mint: Address): Promise<TokenInfo>;
  global(): Promise<GlobalMetrics>;
  /** The call log passed in options; absent when none was. */
  readonly log?: CallLog;
  /** Attributions the providers require to be shown. */
  attributions(): { provider: MarketSourceId; text: string; url: string }[];
  /** Drop every cached answer. */
  clear(): void;
}

const DEFAULT_PRICE_ORDER: readonly MarketSourceId[] = ["cmc", "coingecko", "keyless"];
const DEFAULT_POOL_ORDER: readonly MarketSourceId[] = ["coingecko", "cmc", "keyless"];

interface Cached<T> {
  value: T;
  at: number;
}

function ranked<T extends { id: MarketSourceId }>(providers: readonly T[], order: readonly MarketSourceId[]): T[] {
  const index = (id: MarketSourceId) => {
    const i = order.indexOf(id);
    return i < 0 ? order.length : i;
  };
  return [...providers].sort((a, b) => index(a.id) - index(b.id));
}

function nonNegativeInt(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid composite option: ${name}`);
  return value;
}

export function createCompositeMarket(options: CompositeOptions): CompositeMarket {
  const now = options.now ?? Date.now;
  const ttl = nonNegativeInt(options.cacheTtlMs ?? 15_000, "cacheTtlMs");
  const maxAge = nonNegativeInt(options.maxAgeMs ?? 120_000, "maxAgeMs");
  const limitBps = nonNegativeInt(options.disagreementBps ?? 100, "disagreementBps");
  for (const value of Object.values(options.maxAgeBySourceMs ?? {})) nonNegativeInt(value, "maxAgeBySourceMs");
  const seen = new Set<string>();
  for (const p of options.providers) {
    if (seen.has(p.id)) throw new Error(`Duplicate provider: ${p.id}`);
    seen.add(p.id);
  }
  if (options.providers.length === 0) throw new Error("At least one provider is required");
  const priceProviders = ranked(options.providers, options.priceOrder ?? DEFAULT_PRICE_ORDER);
  const poolProviders = ranked(options.providers, options.poolOrder ?? DEFAULT_POOL_ORDER);

  const MAX_CACHE_ENTRIES = 512;
  const MAX_FUTURE_SKEW_MS = 60_000;
  const priceCache = new Map<string, Cached<Reading<Exact>>>();
  const answers = new Map<string, Cached<unknown>>();

  function pruneMap<V>(map: Map<string, Cached<V>>, at: number): void {
    if (map.size < MAX_CACHE_ENTRIES) return;
    for (const [k, v] of map) if (at - v.at >= ttl) map.delete(k);
    while (map.size >= MAX_CACHE_ENTRIES) map.delete(map.keys().next().value!);
  }

  /** The age limit applies to the source's own time when it gave one. */
  function judged(reading: Reading<Exact>, at: number): Reading<Exact> {
    const limit = options.maxAgeBySourceMs?.[reading.source] ?? maxAge;
    const since = reading.sourceAt ?? reading.observedAt;
    // Allow small clock skew ahead of local time, but reject far-future source timestamps as stale.
    const stale = reading.stale || at - since > limit || since - at > MAX_FUTURE_SKEW_MS;
    return stale === reading.stale ? { ...reading } : { ...reading, stale };
  }

  async function memo<T>(key: string, load: () => Promise<T>): Promise<T> {
    const hit = answers.get(key) as Cached<T> | undefined;
    if (hit && now() - hit.at < ttl) return structuredClone(hit.value);
    const value = await load();
    const observed = now();
    pruneMap(answers, observed);
    answers.set(key, { value: structuredClone(value), at: observed });
    return value;
  }

  /** First provider (in order) that answers; errors fall through, and the last one is thrown when none does. */
  async function firstOf<T>(providers: readonly MarketSource[], ask: (p: MarketSource) => Promise<T> | undefined, what: string): Promise<T> {
    let last: unknown;
    let asked = false;
    for (const p of providers) {
      const pending = ask(p);
      if (!pending) continue;
      asked = true;
      try {
        return await pending;
      } catch (e) {
        last = e;
      }
    }
    if (!asked) throw new Error(`No provider serves ${what}`);
    throw new Error(`Every provider failed for ${what}: ${last instanceof Error ? last.message : String(last)}`);
  }

  async function pricesFrom(provider: MarketSource, keys: string[]) {
    // A cache eviction must never remove a quote from an in-progress comparison.
    const quotes = new Map<string, Cached<Reading<Exact>>>();
    const at = now();
    const missing = keys.filter((k) => {
      const hit = priceCache.get(`${provider.id} ${k}`);
      if (hit) quotes.set(k, hit);
      return !hit || at - hit.at >= ttl;
    });
    if (missing.length === 0) return { failed: false, quotes };
    try {
      const got = await provider.prices(missing as (Address | "SOL")[]);
      const observed = now();
      for (const k of missing) {
        const reading = got[k];
        // A provider that answers without an asset no longer stands behind its earlier reading.
        if (reading) {
          pruneMap(priceCache, observed);
          const quote = { value: structuredClone(reading), at: observed };
          quotes.set(k, quote);
          priceCache.set(`${provider.id} ${k}`, quote);
        } else {
          quotes.delete(k);
          priceCache.delete(`${provider.id} ${k}`);
        }
      }
      return { failed: false, quotes };
    } catch {
      // The last good reading, if any, is served below and judged stale.
      return { failed: true, quotes };
    }
  }

  return {
    log: options.log,

    async prices(mints) {
      const keys = [...new Set(mints)];
      if (keys.length === 0) return {};
      const outcomes = await Promise.all(priceProviders.map((p) => pricesFrom(p, keys)));
      const at = now();
      const result: Record<string, CompositeReading> = {};
      let any = false;
      for (const key of keys) {
        const readings: Reading<Exact>[] = [];
        outcomes.forEach(({ quotes, failed }) => {
          const hit = quotes.get(key);
          if (!hit) return;
          let reading = judged(hit.value, at);
          // A provider that failed now can only offer what it said before.
          if (failed && at - hit.at >= ttl) reading = { ...reading, stale: true };
          readings.push(reading);
        });
        if (readings.length === 0) continue;
        any = true;
        const fresh = readings.filter((r) => !r.stale && exactSign(r.value) > 0);
        const reference = fresh[0] ?? readings[0]!;
        let bps: number | null = null;
        if (fresh.length >= 2) {
          bps = 0;
          for (const other of fresh.slice(1)) bps = Math.max(bps, gapBpsRoundUp(fresh[0]!.value, other.value));
        }
        result[key] = {
          ...reference,
          disagreement: { bps, marked: bps !== null && bps > limitBps, limitBps, compared: bps === null ? [] : fresh.map((r) => r.source) },
          readings,
        };
      }
      if (!any && outcomes.every((o) => o.failed)) throw new Error("Every provider failed for prices");
      return result;
    },

    history: (mint, range) => memo(`history ${mint} ${range}`, () => firstOf(priceProviders, (p) => p.history?.(mint, range), "history")),

    async pools(mint) {
      return memo(`pools ${mint}`, async () => {
        const merged = new Map<string, PoolLiquidity>();
        let answered = false;
        let last: unknown;
        for (const p of poolProviders) {
          const pending = p.pools?.(mint);
          if (!pending) continue;
          try {
            for (const pool of await pending) if (!merged.has(pool.pool)) merged.set(pool.pool, pool);
            answered = true;
          } catch (e) {
            last = e;
          }
        }
        if (!answered) throw new Error(`Every provider failed for pools${last === undefined ? "" : `: ${last instanceof Error ? last.message : String(last)}`}`);
        return [...merged.values()];
      });
    },

    async tokenInfo(mint) {
      return memo(`tokenInfo ${mint}`, async () => {
        const parts: TokenInfo[] = [];
        for (const p of priceProviders) {
          const pending = p.tokenInfo?.(mint);
          if (!pending) continue;
          try {
            parts.push(await pending);
          } catch { /* the other providers still answer */ }
        }
        if (parts.length === 0) throw new Error("No provider served tokenInfo");
        const info: TokenInfo = { flags: [] };
        for (const part of parts) {
          info.marketCapUsd ??= part.marketCapUsd;
          info.volume24hUsd ??= part.volume24hUsd;
          info.top10HolderPct ??= part.top10HolderPct;
          for (const flag of part.flags) if (!info.flags.some((f) => JSON.stringify(f) === JSON.stringify(flag))) info.flags.push(flag);
        }
        for (const k of ["marketCapUsd", "volume24hUsd", "top10HolderPct"] as const) if (info[k] === undefined) delete info[k];
        return info;
      });
    },

    global: () => memo("global", () => firstOf(priceProviders, (p) => p.global?.(), "global metrics")),

    attributions() {
      return options.providers.flatMap((p) => (p.attribution ? [{ provider: p.id, ...p.attribution }] : []));
    },

    clear() {
      priceCache.clear();
      answers.clear();
    },
  };
}
