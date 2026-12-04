import { ADDRESS_PATTERN, HISTORY_RANGES } from "@opensquadron/contracts";
import type { Address, Exact, HistoryRange, MarketData, PoolLiquidity, PricePoint, Reading } from "@opensquadron/contracts";
import { Router } from "express";
import type { RequestHandler } from "express";
import { HttpError } from "../../core/index.ts";

/** The most mints one prices request may carry. */
export const MAX_PRICE_MINTS = 50;

export interface MarketRouterDeps {
  /** Keyed provider. Absent when no CoinGecko key is configured; pools and history then answer 503. */
  coingecko?: MarketData;
  /** Keyless prices (Jupiter, with the venue oracle behind it). */
  keyless: Pick<MarketData, "id" | "prices">;
  now?: () => number;
  /** How long a pools or history answer is reused. Prices are never reused here. */
  cacheTtlMs?: number;
}

const addressPattern = new RegExp(ADDRESS_PATTERN);

function single(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) throw new HttpError(400, "INVALID_REQUEST", `Query parameter ${name} is required.`);
  return value;
}

function asMint(value: string, allowSol: boolean): Address | "SOL" {
  if (allowSol && value === "SOL") return "SOL";
  if (!addressPattern.test(value)) throw new HttpError(400, "INVALID_REQUEST", "A mint must be a base58 address.");
  return value;
}

export function parseMints(raw: unknown): (Address | "SOL")[] {
  const parts = single(raw, "mints").split(",");
  const mints = [...new Set(parts.map((part) => asMint(part, true)))];
  if (mints.length > MAX_PRICE_MINTS) throw new HttpError(400, "INVALID_REQUEST", `At most ${MAX_PRICE_MINTS} mints per request.`);
  return mints;
}

function notConfigured(): HttpError {
  return new HttpError(503, "PROVIDER_NOT_CONFIGURED", "This market data needs a provider key that this server does not hold.");
}

function unavailable(): HttpError {
  return new HttpError(502, "PROVIDER_UNAVAILABLE", "The market data providers did not answer.");
}

/**
 * Read-path market routes. CoinGecko answers when its key is configured; the keyless readers fill
 * every price it does not return fresh. Readings pass through with their own source, observation
 * time and endpoint. Provider error text is never forwarded: it can echo credentials.
 */
export function createMarketRouter(deps: MarketRouterDeps): Router {
  const now = deps.now ?? Date.now;
  const ttl = deps.cacheTtlMs ?? 30_000;
  const cache = new Map<string, { at: number; value: unknown }>();

  async function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    const hit = cache.get(key);
    if (hit && now() - hit.at < ttl) return hit.value as T;
    let value: T;
    try { value = await load(); } catch { throw unavailable(); }
    if (cache.size >= 500) cache.delete(cache.keys().next().value as string);
    cache.set(key, { at: now(), value });
    return value;
  }

  async function prices(keys: (Address | "SOL")[]): Promise<Record<string, Reading<Exact>>> {
    const out: Record<string, Reading<Exact>> = {};
    let answered = 0;
    let attempted = 0;
    if (deps.coingecko) {
      attempted++;
      try {
        const got = await deps.coingecko.prices(keys);
        answered++;
        for (const key of keys) if (got[key]) out[key] = got[key];
      } catch { /* the keyless readers below are the fallback */ }
    }
    const need = keys.filter((key) => !out[key] || out[key].stale);
    if (need.length > 0) {
      attempted++;
      try {
        const got = await deps.keyless.prices(need);
        answered++;
        for (const key of need) {
          const next = got[key];
          if (next && (!out[key] || !next.stale)) out[key] = next;
        }
      } catch { /* reported below only when no provider answered */ }
    }
    if (attempted > 0 && answered === 0) throw unavailable();
    return out;
  }

  const router = Router();

  const getPrices: RequestHandler = async (req, res, next) => {
    try { res.json(await prices(parseMints(req.query.mints))); } catch (error) { next(error); }
  };
  const getPools: RequestHandler = async (req, res, next) => {
    try {
      const mint = asMint(single(req.query.mint, "mint"), false) as Address;
      const provider = deps.coingecko;
      if (!provider) throw notConfigured();
      res.json(await cached<PoolLiquidity[]>(`pools:${mint}`, () => provider.pools(mint)));
    } catch (error) { next(error); }
  };
  const getHistory: RequestHandler = async (req, res, next) => {
    try {
      const mint = asMint(single(req.query.mint, "mint"), true);
      const range = single(req.query.range, "range");
      if (!(HISTORY_RANGES as readonly string[]).includes(range)) throw new HttpError(400, "INVALID_REQUEST", "Range must be 1D, 30D or 1Y.");
      const provider = deps.coingecko;
      if (!provider) throw notConfigured();
      res.json(await cached<PricePoint[]>(`history:${mint}:${range}`, () => provider.history(mint, range as HistoryRange)));
    } catch (error) { next(error); }
  };

  router.get("/market/prices", getPrices);
  router.get("/market/pools", getPools);
  router.get("/market/history", getHistory);
  return router;
}
