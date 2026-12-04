import type { CallLogEntry, GlobalMetrics } from "@opensquadron/contracts";
import type { CallLog, CompositeMarket, CompositeReading } from "@opensquadron/market";
import { Router } from "express";
import type { RequestHandler } from "express";
import { HttpError } from "../../core/index.ts";
import { parseMints } from "../market/market.ts";

export interface MarketCmcRouterDeps {
  composite: CompositeMarket;
  /** The log every provider call of `composite` is written to. */
  log: CallLog;
  /** True when a CoinMarketCap endpoint for global metrics is enabled. */
  globalEnabled: boolean;
}

function unavailable(): HttpError {
  return new HttpError(502, "PROVIDER_UNAVAILABLE", "The market data providers did not answer.");
}

/**
 * The last call per provider endpoint: origin and path only (a query can carry mints or
 * credentials), with its time, status, latency and the last time that endpoint answered live.
 */
export function lastCalls(log: CallLog): CallLogEntry[] {
  return log.endpoints().map((row) => ({
    provider: row.provider,
    endpoint: row.endpoint,
    at: row.last.at,
    status: row.last.status,
    latencyMs: row.last.latencyMs,
    ...(row.lastLiveAt === undefined ? {} : { lastLiveAt: row.lastLiveAt }),
  }));
}

/**
 * Read-path routes over the composite reader: prices with the provider gap, global metrics and the
 * call log. Provider error text is never forwarded: it can echo credentials.
 */
export function createMarketCmcRouter(deps: MarketCmcRouterDeps): Router {
  const router = Router();

  const getComposite: RequestHandler = async (req, res, next) => {
    try {
      const mints = parseMints(req.query.mints);
      let out: Record<string, CompositeReading>;
      try { out = await deps.composite.prices(mints); } catch { throw unavailable(); }
      res.json(out);
    } catch (error) { next(error); }
  };
  const getGlobal: RequestHandler = async (_req, res, next) => {
    try {
      if (!deps.globalEnabled) throw new HttpError(503, "PROVIDER_NOT_CONFIGURED", "This market data needs a provider key that this server does not hold.");
      let out: GlobalMetrics;
      try { out = await deps.composite.global(); } catch { throw unavailable(); }
      res.json(out);
    } catch (error) { next(error); }
  };
  const getCalls: RequestHandler = (_req, res) => { res.json(lastCalls(deps.log)); };

  router.get("/market/composite", getComposite);
  router.get("/market/global", getGlobal);
  router.get("/market/calls", getCalls);
  return router;
}
