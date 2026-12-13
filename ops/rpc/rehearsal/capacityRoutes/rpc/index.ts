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

export const injection = new AsyncLocalStorage<Required<RpcRouterOptions> & { history: boolean }>();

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
    keyless, now, coingecko: options.history ? {
      id: "coingecko", prices: async () => ({}), history: async () => [],
      pools: async () => { throw new Error("Unexpected pools request"); },
      tokenInfo: async () => { throw new Error("Unexpected token request"); },
    } : undefined,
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
