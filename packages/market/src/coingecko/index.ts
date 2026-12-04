import type { Address, Exact, HistoryRange, MarketData, PoolLiquidity, PricePoint, Reading, TokenInfo, UnixMs } from "@opensquadron/contracts";
import { decimal, isoTimestamp, list, nonNegativeInt, object, optionalDecimal, optionalSignedDecimal, optionalText, parseWireJson, text, timestamp } from "./wire.ts";

export type CoinGeckoPlan = "demo" | "pro";
export type OhlcvTimeframe = "day" | "hour" | "minute";
export type AuthorityState = "yes" | "no" | "unknown" | null;

export interface CoinGeckoOptions {
  plan: CoinGeckoPlan;
  apiKey: string;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  maxAgeMs?: number;
  /** How long a successful response is reused from cache without hitting the provider again. Default 15 000 ms. */
  cacheTtlMs?: number;
  /** Maximum outbound requests per 60-second sliding window. Defaults to 500 on pro, 30 on the free tier. */
  rateLimitPerMinute?: number;
  /** Minimum delay in milliseconds between consecutive outbound requests. Default 0. */
  minIntervalMs?: number;
  timeoutMs?: number;
}

export interface DetectCoinGeckoPlanOptions {
  apiKey: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

export type PoolMetricWindow = "m5" | "m15" | "m30" | "h1" | "h6" | "h24";

export interface PoolWindowCounts {
  buys: number;
  sells: number;
  buyers: number;
  sellers: number;
  uniqueTraders: number;
}

export interface PoolDetail extends PoolLiquidity {
  name: string;
  basePriceUsd?: Exact;
  quotePriceUsd?: Exact;
  basePriceQuote?: Exact;
  quotePriceBase?: Exact;
  feePct?: Exact;
  lockedLiquidityPct?: Exact;
  fdvUsd?: Exact;
  marketCapUsd?: Exact;
  createdAt?: UnixMs;
  priceChangePct?: Partial<Record<PoolMetricWindow, Exact>>;
  volumeByWindowUsd?: Partial<Record<PoolMetricWindow, Exact>>;
  transactions?: Partial<Record<PoolMetricWindow, PoolWindowCounts>>;
}

export interface PoolTrade {
  id: string;
  blockNumber: number;
  blockTimestamp: UnixMs;
  txHash: string;
  trader: Address;
  kind: "buy" | "sell";
  fromToken: Address;
  toToken: Address;
  fromAmount: Exact;
  toAmount: Exact;
  priceFromUsd?: Exact;
  priceToUsd?: Exact;
  volumeUsd: Exact;
  anomalous: boolean;
}

export interface OhlcvCandle {
  t: UnixMs;
  open: Exact;
  high: Exact;
  low: Exact;
  close: Exact;
  volume: Exact;
}

export interface OnchainTokenHolders {
  count: number;
  top10Pct?: Exact;
  rank11To20Pct?: Exact;
  rank21To40Pct?: Exact;
  restPct?: Exact;
  lastUpdated?: UnixMs;
}

export interface OnchainTokenInfo {
  address: Address;
  name: string;
  symbol: string;
  decimals: number;
  coingeckoCoinId: string | null;
  holders?: OnchainTokenHolders;
  mintAuthority: AuthorityState;
  freezeAuthority: AuthorityState;
  isHoneypot: AuthorityState;
  gtScore?: Exact;
  gtVerified?: boolean;
  developerAddress: string | null;
  developerHoldingPct?: Exact;
}

export interface PoolOhlcvOptions {
  limit?: number;
  aggregate?: number;
}

export interface CoinGeckoAdapter extends MarketData {
  readonly plan: CoinGeckoPlan;
  poolDetail(pool: Address): Promise<Reading<PoolDetail>>;
  poolTrades(pool: Address): Promise<Reading<PoolTrade[]>>;
  poolOhlcv(pool: Address, timeframe?: OhlcvTimeframe, options?: PoolOhlcvOptions): Promise<Reading<OhlcvCandle[]>>;
  onchainTokenInfo(address: Address): Promise<Reading<OnchainTokenInfo>>;
  onchainTokenPrices(mints: readonly Address[]): Promise<Record<Address, Reading<Exact>>>;
}

const WRAPPED_SOL = "So11111111111111111111111111111111111111112";
const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const PLANS = {
  demo: { host: "https://api.coingecko.com/api/v3", header: "x-cg-demo-api-key", rateLimitPerMinute: 30 },
  pro: { host: "https://pro-api.coingecko.com/api/v3", header: "x-cg-pro-api-key", rateLimitPerMinute: 500 },
} as const;
const DAYS: Record<HistoryRange, string> = { "1D": "1", "30D": "30", "1Y": "365" };
const TIMEFRAMES: readonly OhlcvTimeframe[] = ["day", "hour", "minute"];
const METRIC_WINDOWS: readonly PoolMetricWindow[] = ["m5", "m15", "m30", "h1", "h6", "h24"];
const WINDOW_MS = 60_000;
const CACHE_CAPACITY = 500;
const ONCHAIN_PRICE_BATCH = 100;

function mint(value: string): string {
  if (!MINT.test(value)) throw new Error("Invalid Solana mint");
  return value;
}

function validateApiKey(apiKey: string): string {
  if (!apiKey.trim() || /[\r\n]/.test(apiKey)) throw new Error("CoinGecko API key required");
  return apiKey;
}

function related(row: Record<string, unknown>, name: string): string {
  const id = object(object(object(row.relationships)[name]).data).id;
  if (typeof id !== "string" || !id) throw new Error("Invalid CoinGecko relationship");
  return id;
}

function authorityState(value: unknown): AuthorityState {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (value === "yes" || value === "no" || value === "unknown") return value;
  throw new Error("Invalid CoinGecko authority state");
}

function parseWindowDecimals(raw: unknown, signed: boolean): Partial<Record<PoolMetricWindow, Exact>> | undefined {
  if (raw === null || raw === undefined) return undefined;
  const record = object(raw);
  const out: Partial<Record<PoolMetricWindow, Exact>> = {};
  for (const key of METRIC_WINDOWS) {
    const parsed = signed ? optionalSignedDecimal(record[key]) : optionalDecimal(record[key]);
    if (parsed !== undefined) out[key] = parsed;
  }
  return Object.keys(out).length ? out : undefined;
}

function parseWindowTransactions(raw: unknown): Partial<Record<PoolMetricWindow, PoolWindowCounts>> | undefined {
  if (raw === null || raw === undefined) return undefined;
  const record = object(raw);
  const out: Partial<Record<PoolMetricWindow, PoolWindowCounts>> = {};
  for (const key of METRIC_WINDOWS) {
    if (record[key] === null || record[key] === undefined) continue;
    const w = object(record[key]);
    out[key] = {
      buys: nonNegativeInt(w.buys),
      sells: nonNegativeInt(w.sells),
      buyers: nonNegativeInt(w.buyers),
      sellers: nonNegativeInt(w.sellers),
      uniqueTraders: nonNegativeInt(w.unique_traders),
    };
  }
  return Object.keys(out).length ? out : undefined;
}

function createRateLimiter(
  rateLimitPerMinute: number,
  minIntervalMs: number,
  now: () => number,
  sleep: (ms: number) => Promise<void>,
) {
  let queue: Promise<void> = Promise.resolve();
  const hits: number[] = [];
  let lastAt = -Infinity;

  return function acquire(): Promise<void> {
    const next = queue.then(async () => {
      let current = now();
      const prune = (at: number) => {
        while (hits.length > 0 && (at - hits[0]! >= WINDOW_MS || hits[0]! > at)) hits.shift();
      };
      prune(current);
      const gapWait = minIntervalMs > 0 && lastAt <= current ? Math.max(0, lastAt + minIntervalMs - current) : 0;
      const windowWait = hits.length >= rateLimitPerMinute ? Math.max(0, hits[0]! + WINDOW_MS - current) : 0;
      const wait = Math.max(gapWait, windowWait);
      if (wait > 0) {
        await sleep(wait);
        current = Math.max(now(), current + wait);
        prune(current);
      }
      hits.push(current);
      lastAt = current;
    });
    queue = next.catch(() => {});
    return next;
  };
}

/** Parse an explicit plan value. Empty or undefined returns undefined so callers can auto-detect. */
export function parseCoinGeckoPlan(raw: string | undefined): CoinGeckoPlan | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (trimmed === "demo" || trimmed === "pro") return trimmed;
  throw new Error("Invalid CoinGecko plan");
}

/**
 * Detect whether a key belongs to the paid host by issuing one GET /key request to pro-api.coingecko.com.
 * HTTP 200 with a clean JSON object selects "pro"; HTTP 400/401/403 selects the public host instead of assuming it.
 */
export async function detectCoinGeckoPlan(options: DetectCoinGeckoPlanOptions): Promise<CoinGeckoPlan> {
  const apiKey = validateApiKey(options.apiKey);
  const fetcher = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error("Invalid CoinGecko timing options");
  try {
    const response = await fetcher(`${PLANS.pro.host}/key`, {
      method: "GET",
      headers: { accept: "application/json", [PLANS.pro.header]: apiKey },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
    if (response.status === 200) {
      const body = object(parseWireJson(await response.text()));
      if (body.error !== undefined || body.status !== undefined) throw new Error("CoinGecko plan detection failed");
      return "pro";
    }
    if (response.status === 400 || response.status === 401 || response.status === 403) {
      return "demo";
    }
    throw new Error(`CoinGecko HTTP ${response.status}`);
  } catch (error) {
    if (error instanceof Error && /^CoinGecko HTTP \d{3}$/.test(error.message)) throw error;
    throw new Error("CoinGecko plan detection failed");
  }
}

interface CachedResponse {
  body: Record<string, unknown>;
  endpoint: string;
  observedAt: number;
}

/** Read-path only. Host and authentication header always come from the same plan. */
export function createCoinGecko(options: CoinGeckoOptions): CoinGeckoAdapter {
  if (options.plan !== "demo" && options.plan !== "pro") throw new Error("Invalid CoinGecko plan");
  const apiKey = validateApiKey(options.apiKey);
  const plan = PLANS[options.plan];
  const fetcher = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const maxAgeMs = options.maxAgeMs ?? 120_000;
  const cacheTtlMs = options.cacheTtlMs ?? 15_000;
  const rateLimitPerMinute = options.rateLimitPerMinute ?? plan.rateLimitPerMinute;
  const minIntervalMs = options.minIntervalMs ?? 0;
  const timeoutMs = options.timeoutMs ?? 10_000;
  if (
    !Number.isSafeInteger(maxAgeMs) || maxAgeMs < 0
    || !Number.isSafeInteger(cacheTtlMs) || cacheTtlMs < 0
    || !Number.isSafeInteger(rateLimitPerMinute) || rateLimitPerMinute <= 0
    || !Number.isSafeInteger(minIntervalMs) || minIntervalMs < 0
    || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0
  ) {
    throw new Error("Invalid CoinGecko timing options");
  }

  const cache = new Map<string, CachedResponse>();
  const inflight = new Map<string, Promise<CachedResponse>>();
  const acquireRateSlot = createRateLimiter(rateLimitPerMinute, minIntervalMs, now, sleep);

  async function get(path: string, query: Record<string, string> = {}): Promise<CachedResponse> {
    const url = new URL(plan.host + path);
    for (const [key, value] of Object.entries(query).sort()) url.searchParams.set(key, value);
    const endpoint = url.toString();
    const started = now();

    const hit = cache.get(endpoint);
    if (hit && cacheTtlMs > 0 && started >= hit.observedAt && started - hit.observedAt < cacheTtlMs) {
      return structuredClone(hit);
    }

    const pending = inflight.get(endpoint);
    if (pending) return structuredClone(await pending);

    const task = (async (): Promise<CachedResponse> => {
      try {
        await acquireRateSlot();
        const response = await fetcher(endpoint, {
          method: "GET",
          headers: { accept: "application/json", [plan.header]: apiKey },
          signal: AbortSignal.timeout(timeoutMs),
          redirect: "error",
        });
        // Never include response bodies or transport error messages: they may echo credentials.
        if (!response.ok) throw new Error(`CoinGecko HTTP ${response.status}`);
        const body = object(parseWireJson(await response.text()));
        if (body.error !== undefined || body.status !== undefined) throw new Error("CoinGecko API error");
        const entry: CachedResponse = { body, endpoint, observedAt: now() };
        if (cache.size >= CACHE_CAPACITY) cache.delete(cache.keys().next().value as string);
        cache.delete(endpoint);
        cache.set(endpoint, structuredClone(entry));
        return entry;
      } catch (error) {
        if (error instanceof Error && /^CoinGecko HTTP \d{3}$/.test(error.message)) throw error;
        throw new Error("CoinGecko request or response failed");
      }
    })();

    inflight.set(endpoint, task);
    try {
      return structuredClone(await task);
    } finally {
      inflight.delete(endpoint);
    }
  }

  const isStale = (observedAt: number) => {
    const current = now();
    return observedAt > current || current - observedAt > maxAgeMs;
  };

  return {
    id: "coingecko",
    plan: options.plan,
    // docs/listings/coingecko-attribution.md, section 3 (G-CG1).
    attribution: { text: "Powered by Coingecko API", url: "https://www.coingecko.com/en/api/" },

    async prices(mints): Promise<Record<string, Reading<Exact>>> {
      const unique = [...new Set(mints)];
      for (const value of unique) if (value !== "SOL") mint(value);
      const result: Record<string, Reading<Exact>> = {};
      function add(key: string, raw: unknown, response: CachedResponse) {
        if (raw === undefined || raw === null) return;
        const quote = object(raw);
        if (quote.usd === undefined || quote.usd === null) return;
        const sourceAt = quote.last_updated_at == null ? undefined : timestamp(quote.last_updated_at, 1000);
        const checkedAt = now();
        result[key] = {
          value: decimal(quote.usd), source: "coingecko", endpoint: response.endpoint, observedAt: response.observedAt,
          ...(sourceAt === undefined ? {} : { sourceAt }),
          stale: sourceAt === undefined || sourceAt > checkedAt || checkedAt - sourceAt > maxAgeMs,
        };
      }
      if (unique.some((value) => value === "SOL" || value === WRAPPED_SOL)) {
        const response = await get("/simple/price", { ids: "solana", vs_currencies: "usd", include_last_updated_at: "true", precision: "full" });
        for (const key of unique) if (key === "SOL" || key === WRAPPED_SOL) add(key, response.body.solana, response);
      }
      const tokens = unique.filter((value) => value !== "SOL" && value !== WRAPPED_SOL);
      // The documented maximum is 515 for either plan.
      const batchSize = 515;
      for (let start = 0; start < tokens.length; start += batchSize) {
        const batch = tokens.slice(start, start + batchSize);
        const response = await get("/simple/token_price/solana", {
          contract_addresses: batch.join(","), vs_currencies: "usd", include_last_updated_at: "true", precision: "full",
        });
        for (const key of batch) add(key, response.body[key], response);
      }
      return result;
    },

    async history(address, range): Promise<PricePoint[]> {
      const days = DAYS[range];
      if (days === undefined) throw new Error("Invalid history range");
      const path = address === "SOL" || address === WRAPPED_SOL
        ? "/coins/solana/market_chart"
        : `/coins/solana/contract/${mint(address)}/market_chart`;
      const { body } = await get(path, { vs_currency: "usd", days, precision: "full" });
      return list(body.prices).map((raw) => {
        const point = list(raw);
        if (point.length !== 2) throw new Error("Invalid CoinGecko history point");
        return { t: timestamp(point[0]), price: decimal(point[1]) };
      });
    },

    async pools(address): Promise<PoolLiquidity[]> {
      const { body, observedAt } = await get(`/onchain/networks/solana/tokens/${mint(address)}/pools`, { page: "1" });
      return list(body.data).map((raw) => {
        const row = object(raw);
        const attrs = object(row.attributes);
        const base = related(row, "base_token");
        const quote = related(row, "quote_token");
        if (!base.startsWith("solana_") || !quote.startsWith("solana_")) throw new Error("Invalid CoinGecko pool network");
        const baseMint = mint(base.slice(7));
        const quoteMint = mint(quote.slice(7));
        if (baseMint !== address && quoteMint !== address) throw new Error("CoinGecko pool token mismatch");
        return {
          pool: mint(String(attrs.address)), dex: related(row, "dex"), baseMint, quoteMint,
          reserveUsd: decimal(attrs.reserve_in_usd), volume24hUsd: decimal(object(attrs.volume_usd).h24),
          source: "coingecko", observedAt,
        };
      });
    },

    async tokenInfo(address): Promise<TokenInfo> {
      const { body } = await get(`/coins/solana/contract/${mint(address)}`);
      const market = object(body.market_data);
      const cap = market.market_cap == null ? undefined : object(market.market_cap).usd;
      const volume = market.total_volume == null ? undefined : object(market.total_volume).usd;
      return {
        ...(cap == null ? {} : { marketCapUsd: decimal(cap) }),
        ...(volume == null ? {} : { volume24hUsd: decimal(volume) }),
        // This endpoint does not establish holder concentration or token safety.
        flags: [],
      };
    },

    async poolDetail(pool): Promise<Reading<PoolDetail>> {
      const target = mint(pool);
      const { body, endpoint, observedAt } = await get(`/onchain/networks/solana/pools/${target}`);
      const row = object(body.data);
      const attrs = object(row.attributes);
      const poolAddress = mint(String(attrs.address));
      if (poolAddress !== target) throw new Error("CoinGecko pool address mismatch");
      const base = related(row, "base_token");
      const quote = related(row, "quote_token");
      if (!base.startsWith("solana_") || !quote.startsWith("solana_")) throw new Error("Invalid CoinGecko pool network");
      const baseMint = mint(base.slice(7));
      const quoteMint = mint(quote.slice(7));
      const basePriceUsd = optionalDecimal(attrs.base_token_price_usd);
      const quotePriceUsd = optionalDecimal(attrs.quote_token_price_usd);
      const basePriceQuote = optionalDecimal(attrs.base_token_price_quote_token);
      const quotePriceBase = optionalDecimal(attrs.quote_token_price_base_token);
      const feePct = optionalDecimal(attrs.pool_fee_percentage);
      const lockedLiquidityPct = optionalDecimal(attrs.locked_liquidity_percentage);
      const fdvUsd = optionalDecimal(attrs.fdv_usd);
      const marketCapUsd = optionalDecimal(attrs.market_cap_usd);
      const createdAt = attrs.pool_created_at == null ? undefined : isoTimestamp(attrs.pool_created_at);
      const priceChangePct = parseWindowDecimals(attrs.price_change_percentage, true);
      const volumeByWindowUsd = parseWindowDecimals(attrs.volume_usd, false);
      const transactions = parseWindowTransactions(attrs.transactions);
      const value: PoolDetail = {
        pool: poolAddress,
        dex: related(row, "dex"),
        name: text(attrs.pool_name ?? attrs.name),
        baseMint,
        quoteMint,
        reserveUsd: decimal(attrs.reserve_in_usd),
        volume24hUsd: decimal(object(attrs.volume_usd).h24),
        source: "coingecko",
        observedAt,
        ...(basePriceUsd === undefined ? {} : { basePriceUsd }),
        ...(quotePriceUsd === undefined ? {} : { quotePriceUsd }),
        ...(basePriceQuote === undefined ? {} : { basePriceQuote }),
        ...(quotePriceBase === undefined ? {} : { quotePriceBase }),
        ...(feePct === undefined ? {} : { feePct }),
        ...(lockedLiquidityPct === undefined ? {} : { lockedLiquidityPct }),
        ...(fdvUsd === undefined ? {} : { fdvUsd }),
        ...(marketCapUsd === undefined ? {} : { marketCapUsd }),
        ...(createdAt === undefined ? {} : { createdAt }),
        ...(priceChangePct === undefined ? {} : { priceChangePct }),
        ...(volumeByWindowUsd === undefined ? {} : { volumeByWindowUsd }),
        ...(transactions === undefined ? {} : { transactions }),
      };
      return { value, source: "coingecko", endpoint, observedAt, stale: isStale(observedAt) };
    },

    async poolTrades(pool): Promise<Reading<PoolTrade[]>> {
      const target = mint(pool);
      const { body, endpoint, observedAt } = await get(`/onchain/networks/solana/pools/${target}/trades`);
      const value = list(body.data).map((raw): PoolTrade => {
        const row = object(raw);
        const attrs = object(row.attributes);
        const kind = attrs.kind;
        if (kind !== "buy" && kind !== "sell") throw new Error("Invalid CoinGecko trade kind");
        if (attrs.is_anomalous !== undefined && typeof attrs.is_anomalous !== "boolean") throw new Error("Invalid CoinGecko trade flag");
        const priceFromUsd = optionalDecimal(attrs.price_from_in_usd);
        const priceToUsd = optionalDecimal(attrs.price_to_in_usd);
        return {
          id: text(row.id),
          blockNumber: nonNegativeInt(attrs.block_number),
          blockTimestamp: isoTimestamp(attrs.block_timestamp),
          txHash: text(attrs.tx_hash),
          trader: mint(String(attrs.tx_from_address)),
          kind,
          fromToken: mint(String(attrs.from_token_address)),
          toToken: mint(String(attrs.to_token_address)),
          fromAmount: decimal(attrs.from_token_amount),
          toAmount: decimal(attrs.to_token_amount),
          ...(priceFromUsd === undefined ? {} : { priceFromUsd }),
          ...(priceToUsd === undefined ? {} : { priceToUsd }),
          volumeUsd: decimal(attrs.volume_in_usd),
          anomalous: attrs.is_anomalous === true,
        };
      });
      return { value, source: "coingecko", endpoint, observedAt, stale: isStale(observedAt) };
    },

    async poolOhlcv(pool, timeframe: OhlcvTimeframe = "day", ohlcvOptions: PoolOhlcvOptions = {}): Promise<Reading<OhlcvCandle[]>> {
      const target = mint(pool);
      if (!TIMEFRAMES.includes(timeframe)) throw new Error("Invalid CoinGecko OHLCV timeframe");
      const query: Record<string, string> = {};
      if (ohlcvOptions.limit !== undefined) {
        if (!Number.isSafeInteger(ohlcvOptions.limit) || ohlcvOptions.limit < 1 || ohlcvOptions.limit > 1000) throw new Error("Invalid CoinGecko OHLCV limit");
        query.limit = String(ohlcvOptions.limit);
      }
      if (ohlcvOptions.aggregate !== undefined) {
        if (!Number.isSafeInteger(ohlcvOptions.aggregate) || ohlcvOptions.aggregate < 1 || ohlcvOptions.aggregate > 1000) throw new Error("Invalid CoinGecko OHLCV aggregate");
        query.aggregate = String(ohlcvOptions.aggregate);
      }
      const { body, endpoint, observedAt } = await get(`/onchain/networks/solana/pools/${target}/ohlcv/${timeframe}`, query);
      const attrs = object(object(body.data).attributes);
      const value = list(attrs.ohlcv_list).map((raw): OhlcvCandle => {
        const entry = list(raw);
        if (entry.length !== 6) throw new Error("Invalid CoinGecko OHLCV candle");
        return {
          t: timestamp(entry[0], 1000),
          open: decimal(entry[1]),
          high: decimal(entry[2]),
          low: decimal(entry[3]),
          close: decimal(entry[4]),
          volume: decimal(entry[5]),
        };
      });
      return { value, source: "coingecko", endpoint, observedAt, stale: isStale(observedAt) };
    },

    async onchainTokenInfo(address): Promise<Reading<OnchainTokenInfo>> {
      const target = mint(address);
      const { body, endpoint, observedAt } = await get(`/onchain/networks/solana/tokens/${target}/info`);
      const attrs = object(object(body.data).attributes);
      const tokenAddress = mint(String(attrs.address));
      if (tokenAddress !== target) throw new Error("CoinGecko token address mismatch");
      let holders: OnchainTokenHolders | undefined;
      if (attrs.holders !== null && attrs.holders !== undefined) {
        const rawHolders = object(attrs.holders);
        const dist = rawHolders.distribution_percentage == null ? undefined : object(rawHolders.distribution_percentage);
        const top10Pct = optionalDecimal(dist?.top_10);
        const rank11To20Pct = optionalDecimal(dist?.["11_20"]);
        const rank21To40Pct = optionalDecimal(dist?.["21_40"]);
        const restPct = optionalDecimal(dist?.rest);
        const lastUpdated = rawHolders.last_updated == null ? undefined : isoTimestamp(rawHolders.last_updated);
        holders = {
          count: nonNegativeInt(rawHolders.count),
          ...(top10Pct === undefined ? {} : { top10Pct }),
          ...(rank11To20Pct === undefined ? {} : { rank11To20Pct }),
          ...(rank21To40Pct === undefined ? {} : { rank21To40Pct }),
          ...(restPct === undefined ? {} : { restPct }),
          ...(lastUpdated === undefined ? {} : { lastUpdated }),
        };
      }
      if (attrs.gt_verified !== undefined && attrs.gt_verified !== null && typeof attrs.gt_verified !== "boolean") {
        throw new Error("Invalid CoinGecko token verification flag");
      }
      const gtScore = optionalDecimal(attrs.gt_score);
      const developerHoldingPct = optionalDecimal(attrs.developer_holding_percentage);
      const value: OnchainTokenInfo = {
        address: tokenAddress,
        name: text(attrs.name),
        symbol: text(attrs.symbol),
        decimals: nonNegativeInt(attrs.decimals),
        coingeckoCoinId: optionalText(attrs.coingecko_coin_id),
        ...(holders === undefined ? {} : { holders }),
        mintAuthority: authorityState(attrs.mint_authority),
        freezeAuthority: authorityState(attrs.freeze_authority),
        isHoneypot: authorityState(attrs.is_honeypot),
        ...(gtScore === undefined ? {} : { gtScore }),
        ...(typeof attrs.gt_verified === "boolean" ? { gtVerified: attrs.gt_verified } : {}),
        developerAddress: optionalText(attrs.developer_address),
        ...(developerHoldingPct === undefined ? {} : { developerHoldingPct }),
      };
      return { value, source: "coingecko", endpoint, observedAt, stale: isStale(observedAt) };
    },

    async onchainTokenPrices(mints): Promise<Record<Address, Reading<Exact>>> {
      const unique = [...new Set(mints)].map(mint);
      const result: Record<Address, Reading<Exact>> = {};
      for (let start = 0; start < unique.length; start += ONCHAIN_PRICE_BATCH) {
        const batch = unique.slice(start, start + ONCHAIN_PRICE_BATCH);
        const { body, endpoint, observedAt } = await get(`/onchain/simple/networks/solana/token_price/${batch.join(",")}`);
        const tokenPrices = object(object(object(body.data).attributes).token_prices);
        const stale = isStale(observedAt);
        for (const key of batch) {
          const raw = tokenPrices[key];
          if (raw === undefined || raw === null) continue;
          result[key] = { value: decimal(raw), source: "coingecko", endpoint, observedAt, stale };
        }
      }
      return result;
    },
  };
}
