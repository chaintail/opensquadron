import { ADDRESS_PATTERN } from "@opensquadron/contracts";
import type { Address, Exact, MarketData, Reading } from "@opensquadron/contracts";
import { Router } from "express";
import type { RequestHandler } from "express";
import { HttpError } from "../../core/index.ts";

/** The most mints one prices request may carry. */
export const MAX_PRICE_MINTS = 50;

export interface MarketRouterDeps {
  /** Pool depth by token (DexScreener). It keeps its own cache. */
  pools: Pick<MarketData, "pools">;
  /** Keyless prices (Jupiter, with the venue oracle behind it). */
  keyless: Pick<MarketData, "id" | "prices">;
  now?: () => number;
  /** How long an answer for the same prices is reused. Default 15 000 ms. */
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

function unavailable(): HttpError {
  return new HttpError(502, "PROVIDER_UNAVAILABLE", "The market data providers did not answer.");
}

/**
 * Read-path market routes: keyless prices and DexScreener pools. Readings pass through with their own source, observation
 * time and endpoint. Provider error text is never forwarded: it can echo credentials.
 */
export function createMarketRouter(deps: MarketRouterDeps): Router {
  const now = deps.now ?? Date.now;
  const ttl = deps.cacheTtlMs ?? 15_000;
  const cache = new Map<string, { at: number; value: Record<string, Reading<Exact>> }>();

  async function prices(keys: (Address | "SOL")[]): Promise<Record<string, Reading<Exact>>> {
    const id = [...keys].sort().join(",");
    const hit = cache.get(id);
    if (hit && now() - hit.at < ttl) return hit.value;
    let value: Record<string, Reading<Exact>>;
    try { value = await deps.keyless.prices(keys); } catch { throw unavailable(); }
    if (cache.size >= 500) cache.delete(cache.keys().next().value as string);
    cache.set(id, { at: now(), value });
    return value;
  }

  const router = Router();

  const getPrices: RequestHandler = async (req, res, next) => {
    try { res.json(await prices(parseMints(req.query.mints))); } catch (error) { next(error); }
  };
  const getPools: RequestHandler = async (req, res, next) => {
    try {
      const mint = asMint(single(req.query.mint, "mint"), false);
      let pools: Awaited<ReturnType<MarketData["pools"]>>;
      try { pools = await deps.pools.pools(mint); } catch { throw unavailable(); }
      res.json(pools);
    } catch (error) { next(error); }
  };
  router.get("/market/prices", getPrices);
  router.get("/market/pools", getPools);
  return router;
}
