/** Isolated mount for createApp. Its public limiter, JSON parser and error handler stay in place. */
import { AsyncLocalStorage } from "node:async_hooks";
import { createCallLog, createCompositeMarket, type MarketSource } from "@opensquadron/market";
import { createMarketRouter } from "../../../../../apps/server/src/routes/market/market.ts";
import { createMarketCmcRouter } from "../../../../../apps/server/src/routes/market-cmc/router.ts";
import { createRouter as agentRouter } from "../../../../../apps/server/src/routes/agent/index.ts";
import { native } from "../../capacityLedger.ts";
import { Router, type ErrorRequestHandler } from "express";
import type { CoreServices } from "../../../../../apps/server/src/core/index.ts";
import { createRpcRouter, type RpcRouterOptions } from "../../../../../apps/server/src/routes/rpc/index.ts";

export type HistoryMode = "available" | "keyless" | "temporary" | "delayed";
export const injection = new AsyncLocalStorage<Required<RpcRouterOptions> & { history: HistoryMode }>();

export function createRouter(core: CoreServices) {
  const options = injection.getStore();
  if (!options) throw new Error("Offline capacity fixture required");
  const router = Router();
  // Public price lookups spend the very same HTTP budget as the RPC path.
  const now = options.now;
  const keyless: MarketSource = {
    id: "keyless",
    prices: async mints => Object.fromEntries(mints.filter(m => m === "SOL" || m === native)
      .map(m => [m, { value: "100", source: "jupiter", stale: false, observedAt: now() }])),
  };
  const log = createCallLog({ now });
  const composite = createCompositeMarket({ providers: [keyless], log, now });
  // Supply an empty, valid history for the baseline so optional price retries
  // cannot depend on machine speed. The keyless case keeps the normal 503.
  const market = createMarketRouter({
    keyless, now, coingecko: options.history !== "keyless" ? {
      id: "coingecko", prices: async () => ({}),
      // Keep the successful historical point distinct from the current $100.
      history: async () => options.history === "available" ? [] : [{ t: now() - 600_000, price: "125" }],
      pools: async () => { throw new Error("Unexpected pools request"); },
      tokenInfo: async () => { throw new Error("Unexpected token request"); },
    } : undefined,
  });
  // Deliberately different from the market router's typed missing-key response.
  // Inject after the public middleware so each attempt still costs one request.
  let first = true;
  router.get("/market/history", (_req, res, next) => {
    if (!first) return next();
    first = false;
    if (options.history === "temporary") {
      res.status(503).type("text").send("Temporarily unavailable");
      return;
    }
    if (options.history === "delayed") {
      res.locals.marketDelay = true;
      res.status(429).set("Retry-After", "2").json({ error: { code: "RATE_LIMITED", message: "Try later." } });
      return;
    }
    next();
  });
  router.use(market, createMarketCmcRouter({ composite, log, globalEnabled: false }));
  router.get("/squadrons/:multisig/agent", agentRouter(core, {}));
  router.use((_req, res, next) => { res.locals.enteredProxy = true; next(); });
  router.use(createRpcRouter(core, options));
  const observe: ErrorRequestHandler = (error, _req, res, next) => {
    res.locals.refusedReservation = error.status === 429;
    next(error);
  };
  router.use(observe);
  return router;
}
