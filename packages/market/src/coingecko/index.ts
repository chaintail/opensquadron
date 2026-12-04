import type { Exact, HistoryRange, MarketData, PoolLiquidity, PricePoint, Reading, TokenInfo } from "@opensquadron/contracts";
import { decimal, list, object, parseWireJson, timestamp } from "./wire.ts";

export interface CoinGeckoOptions {
  plan: "demo" | "pro";
  apiKey: string;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  maxAgeMs?: number;
  timeoutMs?: number;
}

const WRAPPED_SOL = "So11111111111111111111111111111111111111112";
const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const PLANS = {
  demo: { host: "https://api.coingecko.com/api/v3", header: "x-cg-demo-api-key" },
  pro: { host: "https://pro-api.coingecko.com/api/v3", header: "x-cg-pro-api-key" },
} as const;
const DAYS: Record<HistoryRange, string> = { "1D": "1", "30D": "30", "1Y": "365" };

function mint(value: string): string {
  if (!MINT.test(value)) throw new Error("Invalid Solana mint");
  return value;
}

function related(row: Record<string, unknown>, name: string): string {
  const id = object(object(object(row.relationships)[name]).data).id;
  if (typeof id !== "string" || !id) throw new Error("Invalid CoinGecko relationship");
  return id;
}

/** Read-path only. Host and authentication header always come from the same plan. */
export function createCoinGecko(options: CoinGeckoOptions): MarketData {
  if (options.plan !== "demo" && options.plan !== "pro") throw new Error("Invalid CoinGecko plan");
  if (!options.apiKey.trim() || /[\r\n]/.test(options.apiKey)) throw new Error("CoinGecko API key required");
  const plan = PLANS[options.plan];
  const apiKey = options.apiKey;
  const fetcher = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const maxAgeMs = options.maxAgeMs ?? 120_000;
  const timeoutMs = options.timeoutMs ?? 10_000;
  if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs < 0 || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error("Invalid CoinGecko timing options");
  }

  async function get(path: string, query: Record<string, string> = {}) {
    const url = new URL(plan.host + path);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    const endpoint = url.toString();
    try {
      const response = await fetcher(endpoint, {
        method: "GET", headers: { accept: "application/json", [plan.header]: apiKey },
        signal: AbortSignal.timeout(timeoutMs), redirect: "error",
      });
      // Never include response bodies or transport error messages: they may echo credentials.
      if (!response.ok) throw new Error(`CoinGecko HTTP ${response.status}`);
      const body = object(parseWireJson(await response.text()));
      if (body.error !== undefined || body.status !== undefined) throw new Error("CoinGecko API error");
      return { body, endpoint, observedAt: now() };
    } catch (error) {
      if (error instanceof Error && /^CoinGecko HTTP \d{3}$/.test(error.message)) throw error;
      throw new Error("CoinGecko request or response failed");
    }
  }

  return {
    id: "coingecko",
    // docs/listings/coingecko-attribution.md, section 3 (G-CG1).
    attribution: { text: "Powered by Coingecko API", url: "https://www.coingecko.com/en/api/" },

    async prices(mints): Promise<Record<string, Reading<Exact>>> {
      const unique = [...new Set(mints)];
      for (const value of unique) if (value !== "SOL") mint(value);
      const result: Record<string, Reading<Exact>> = {};
      function add(key: string, raw: unknown, response: { endpoint: string; observedAt: number }) {
        if (raw === undefined || raw === null) return;
        const quote = object(raw);
        if (quote.usd === undefined || quote.usd === null) return;
        const sourceAt = quote.last_updated_at == null ? undefined : timestamp(quote.last_updated_at, 1000);
        result[key] = {
          value: decimal(quote.usd), source: "coingecko", endpoint: response.endpoint, observedAt: response.observedAt,
          ...(sourceAt === undefined ? {} : { sourceAt }),
          stale: sourceAt === undefined || sourceAt > response.observedAt || response.observedAt - sourceAt > maxAgeMs,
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
  };
}
