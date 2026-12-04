import type { CallLogEntry, Exact, GlobalMetrics, MarketData, PoolLiquidity, Reading, TokenInfo } from "@opensquadron/contracts";
import { decimal, id, list, mint, object, parseWire, text, time } from "./wire.ts";

export interface CoinMarketCapOptions {
  /** Parsed proof/gates/m1.json. Missing results enable no endpoints. */
  gate: unknown;
  apiKey: string;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  maxAgeMs?: number;
  timeoutMs?: number;
  /** Known Solana pool addresses, usable when pair discovery is not served. */
  pairs?: readonly string[];
  onCall?: (entry: CallLogEntry) => void;
  /** Endpoint metadata for result contracts that cannot carry staleness themselves. */
  onReading?: (reading: Reading<unknown>) => void;
}

const HOST = "https://pro-api.coinmarketcap.com";
const SOL = "So11111111111111111111111111111111111111112";
const MAP = "/v1/cryptocurrency/map";
const INFO = "/v2/cryptocurrency/info";
const GLOBAL = "/v1/global-metrics/quotes/latest";
const FEAR = "/v3/fear-and-greed/latest";
const SPOTS = "/v4/dex/spot-pairs/latest";
const PAIRS = "/v4/dex/pairs/quotes/latest";
const QUOTES = ["/v3/cryptocurrency/quotes/latest", "/v2/cryptocurrency/quotes/latest", "/v1/cryptocurrency/quotes/latest"];
const SUPPORTED = new Set([MAP, INFO, GLOBAL, FEAR, SPOTS, PAIRS, ...QUOTES]);
type Rows = Record<string, Record<string, unknown>>;

function rows(value: unknown): Rows {
  const result: Rows = {};
  for (const raw of Object.values(object(value))) {
    for (const item of Array.isArray(raw) ? raw : [raw]) {
      const row = object(item);
      const key = id(row.id);
      if (result[key]) throw new Error("Ambiguous CMC ID");
      result[key] = row;
    }
  }
  return result;
}

/** Read projections only. Endpoint access comes exclusively from the G-M1 result. */
export function createCoinMarketCap(options: CoinMarketCapOptions): MarketData {
  const allowed = new Set<string>();
  let expiresAt = Infinity;
  if (options.gate != null) {
    const gate = object(options.gate);
    if (gate.gate !== "G-M1") throw new Error("Expected G-M1 result");
    const seen = new Set<string>();
    for (const raw of list(gate.endpoints)) {
      const endpoint = object(raw);
      const path = text(endpoint.path);
      if (seen.has(path) || typeof endpoint.status !== "number" || !Number.isInteger(endpoint.status) || endpoint.status < 100 || endpoint.status > 599) throw new Error("Invalid G-M1 endpoint result");
      seen.add(path);
      if (endpoint.status === 200 && SUPPORTED.has(path)) allowed.add(path);
    }
    if (gate.expiresAt != null) expiresAt = time(gate.expiresAt);
  }
  if (!options.apiKey.trim() || /[\r\n]/.test(options.apiKey)) throw new Error("CMC API key required");
  const fetcher = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const maxAge = options.maxAgeMs ?? 120_000;
  const timeout = options.timeoutMs ?? 10_000;
  const knownPairs = [...new Set(options.pairs ?? [])].map(mint);
  if (!Number.isSafeInteger(maxAge) || maxAge < 0 || !Number.isSafeInteger(timeout) || timeout <= 0) throw new Error("Invalid CMC timing options");
  const cache = new Map<string, Reading<unknown>>();
  const quotePath = QUOTES.find((path) => allowed.has(path));
  const aged = (sourceAt: number | undefined, at: number) => sourceAt === undefined || sourceAt > at || at - sourceAt > maxAge;

  async function get<T>(path: string, query: Record<string, string>, decode: (data: unknown) => T, sourceTime?: (data: unknown) => number | undefined): Promise<Reading<T>> {
    const url = new URL(HOST + path);
    for (const [key, value] of Object.entries(query).sort()) url.searchParams.set(key, value);
    const endpoint = url.toString();
    const previous = cache.get(endpoint) as Reading<T> | undefined;
    let status = 0;
    const started = now();
    let result: Reading<T>;
    try {
      if (!allowed.has(path) || started >= expiresAt) throw new Error("CMC endpoint unavailable");
      const response = await fetcher(endpoint, { method: "GET", headers: { accept: "application/json", "X-CMC_PRO_API_KEY": options.apiKey }, signal: AbortSignal.timeout(timeout), redirect: "error" });
      status = response.status;
      if (!response.ok) throw new Error("CMC HTTP error");
      const raw = await response.text();
      if (raw.length > 8_000_000) throw new Error("CMC response too large");
      const body = object(parseWire(raw));
      const state = object(body.status);
      if (state.error_code !== "0") throw new Error("CMC API error");
      const observedAt = now();
      const sourceAt = sourceTime ? sourceTime(body.data) : time(state.timestamp);
      result = { value: decode(body.data), source: "cmc", endpoint, observedAt, sourceAt, stale: aged(sourceAt, observedAt) };
      // Cache fully validated responses, with independent identities for different queries.
      cache.delete(endpoint);
      cache.set(endpoint, structuredClone(result));
    } catch {
      if (!previous) throw new Error(`CMC endpoint unavailable: ${path}`);
      result = { ...structuredClone(previous), stale: true };
    } finally {
      options.onCall?.({ provider: "cmc", endpoint, at: started, status, latencyMs: Math.max(0, now() - started), ...(cache.has(endpoint) ? { lastLiveAt: cache.get(endpoint)!.observedAt } : {}) });
    }
    options.onReading?.(structuredClone(result));
    return result;
  }

  function onSolana(raw: unknown, address: string): boolean {
    if (raw == null) return false;
    const platform = object(raw);
    return platform.id === "5426" && platform.token_address === address;
  }

  function mappedRows(data: unknown): Record<string, unknown>[] {
    const result = list(data).map(object);
    const seen = new Set<string>();
    for (const row of result) {
      id(row.id);
      if (row.platform == null) continue;
      const platform = object(row.platform);
      if (platform.id !== "5426") continue;
      const address = mint(platform.token_address);
      if (seen.has(address)) throw new Error("Ambiguous CMC mint mapping");
      seen.add(address);
    }
    return result;
  }

  function infoMatches(row: Record<string, unknown>, address: string): boolean {
    return onSolana(row.platform, address) || (Array.isArray(row.contract_address) && row.contract_address.some((raw) => {
      const entry = object(raw);
      return entry.contract_address === address && object(entry.platform).coin === "5426";
    }));
  }

  async function resolve(address: string): Promise<{ id: string; stale: boolean } | undefined> {
    if (address === "SOL" || address === SOL) return { id: "5426", stale: false };
    mint(address);
    if (allowed.has(INFO)) {
      const info = await get(INFO, { address }, (data) => {
        const result = rows(data);
        if (Object.values(result).filter((row) => infoMatches(row, address)).length > 1) throw new Error("Ambiguous CMC mint mapping");
        return result;
      });
      const matches = Object.values(info.value).filter((row) => infoMatches(row, address));
      if (matches.length > 1) throw new Error("Ambiguous CMC mint mapping");
      if (matches[0]) return { id: id(matches[0].id), stale: info.stale };
    }
    if (!allowed.has(MAP)) return undefined;
    // Exact platform and address match; never choose by token symbol.
    for (let page = 0; page < 100; page++) {
      const response = await get(MAP, { start: String(1 + page * 5000), limit: "5000", aux: "platform" }, mappedRows);
      const matches = response.value.filter((row) => onSolana(row.platform, address));
      if (matches.length > 1) throw new Error("Ambiguous CMC mint mapping");
      if (matches[0]) return { id: id(matches[0].id), stale: response.stale };
      if (response.value.length < 5000) return undefined;
    }
    throw new Error("CMC map page limit reached");
  }

  function quoteRows(data: unknown): Rows {
    const result = rows(data);
    for (const row of Object.values(result)) {
      const quote = object(object(row.quote).USD);
      if (quote.price != null) decimal(quote.price);
      if (quote.market_cap != null) decimal(quote.market_cap);
      if (quote.volume_24h != null) decimal(quote.volume_24h);
      if (quote.last_updated != null) time(quote.last_updated);
    }
    return result;
  }

  function quoteTime(data: unknown): number | undefined {
    const timestamps = Object.values(rows(data)).map((row) => object(object(row.quote).USD).last_updated);
    if (!timestamps.length || timestamps.some((value) => value == null)) return undefined;
    return Math.min(...timestamps.map(time));
  }

  function poolTime(data: unknown): number | undefined {
    const pools = poolRows(data);
    return pools.length ? Math.min(...pools.map((pool) => pool.observedAt)) : undefined;
  }

  function poolRows(data: unknown): PoolLiquidity[] {
    return list(data).map((raw) => {
      const row = object(raw);
      if (row.network_slug !== "solana") throw new Error("CMC pool network mismatch");
      const quote = list(row.quote).map(object).find((q) => q.convert_id === "2781");
      if (!quote) throw new Error("CMC pool USD quote absent");
      return { pool: mint(row.contract_address), dex: text(row.dex_slug), baseMint: mint(row.base_asset_contract_address), quoteMint: mint(row.quote_asset_contract_address), reserveUsd: decimal(quote.liquidity), volume24hUsd: decimal(quote.volume_24h), source: "cmc", observedAt: time(quote.last_updated ?? row.last_updated) };
    });
  }

  const provider: MarketData = {
    id: "cmc",
    async prices(mints): Promise<Record<string, Reading<Exact>>> {
      const addresses = [...new Set(mints)];
      for (const address of addresses) if (address !== "SOL") mint(address);
      if (!quotePath || !addresses.length) return {};
      const mapped: { address: string; id: string; stale: boolean }[] = [];
      for (const address of addresses) {
        const match = await resolve(address);
        if (match) mapped.push({ address, ...match });
      }
      const result: Record<string, Reading<Exact>> = {};
      for (let start = 0; start < mapped.length; start += 100) {
        const batch = mapped.slice(start, start + 100);
        const response = await get(quotePath, { id: [...new Set(batch.map((row) => row.id))].sort().join(","), convert: "USD" }, quoteRows, quoteTime);
        for (const row of batch) {
          const asset = response.value[row.id];
          if (!asset) continue;
          const quote = object(object(asset.quote).USD);
          if (quote.price == null) continue;
          const sourceAt = quote.last_updated == null ? undefined : time(quote.last_updated);
          result[row.address] = { ...response, value: decimal(quote.price), sourceAt, stale: response.stale || row.stale || aged(sourceAt, now()) };
        }
      }
      return result;
    },
    async history() { throw new Error("CMC history is not enabled by this adapter"); },
    async pools(address): Promise<PoolLiquidity[]> {
      mint(address);
      const readings: Reading<PoolLiquidity[]>[] = [];
      if (allowed.has(SPOTS)) {
        for (const side of ["base", "quote"]) readings.push(await get(SPOTS, { network_slug: "solana", [`${side}_asset_contract_address`]: address, convert_id: "2781", limit: "100" }, poolRows, poolTime));
      }
      const contracts = [...new Set([...knownPairs, ...readings.flatMap((r) => r.value.map((p) => p.pool))])];
      if (allowed.has(PAIRS) && contracts.length) {
        readings.length = 0;
        for (let start = 0; start < contracts.length; start += 100) readings.push(await get(PAIRS, { network_slug: "solana", contract_address: contracts.slice(start, start + 100).join(","), convert_id: "2781" }, poolRows, poolTime));
      }
      const result = new Map<string, PoolLiquidity>();
      for (const reading of readings) for (const pool of reading.value) {
        if (pool.baseMint === address || pool.quoteMint === address) result.set(pool.pool, pool);
      }
      return [...result.values()];
    },
    async tokenInfo(address): Promise<TokenInfo> {
      mint(address);
      if (!quotePath) return { flags: [] };
      const mapped = await resolve(address);
      if (!mapped) return { flags: [] };
      const reading = await get(quotePath, { id: mapped.id, convert: "USD" }, quoteRows, quoteTime);
      const row = reading.value[mapped.id];
      if (!row) return { flags: [] };
      const quote = object(object(row.quote).USD);
      return { ...(quote.market_cap == null ? {} : { marketCapUsd: decimal(quote.market_cap) }), ...(quote.volume_24h == null ? {} : { volume24hUsd: decimal(quote.volume_24h) }), flags: [] };
    },
  };
  if (allowed.has(GLOBAL)) provider.global = async (): Promise<GlobalMetrics> => {
    const metrics = await get(GLOBAL, { convert: "USD" }, (data) => {
      const row = object(data);
      return { marketCapUsd: decimal(object(object(row.quote).USD).total_market_cap), btcDominancePct: decimal(row.btc_dominance) };
    }, (data) => {
      const value = object(object(object(data).quote).USD).last_updated;
      return value == null ? undefined : time(value);
    });
    let fearGreed: number | undefined;
    if (allowed.has(FEAR)) {
      try {
        const fear = await get(FEAR, {}, (data) => {
          const raw = text(object(data).value);
          if (!/^(?:[0-9]|[1-9][0-9]|100)$/.test(raw)) throw new Error("Invalid CMC fear and greed");
          return Number(raw);
        }, (data) => {
          const value = object(data).update_time;
          return value == null ? undefined : time(value);
        });
        fearGreed = fear.value;
      } catch { /* Sentiment is optional; retain the available global metrics. */ }
    }
    return { ...metrics.value, observedAt: metrics.observedAt, ...(fearGreed === undefined ? {} : { fearGreed }) };
  };
  return provider;
}
