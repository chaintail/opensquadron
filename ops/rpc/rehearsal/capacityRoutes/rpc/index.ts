/** Isolated mount for createApp. Its public limiter, JSON parser and error handler stay in place. */
import { AsyncLocalStorage } from "node:async_hooks";
import type { MarketData } from "@opensquadron/contracts";
import { createCallLog, createCompositeMarket } from "@opensquadron/market";
import { createMarketRouter } from "../../../../../apps/server/src/routes/market/market.ts";
import { createMarketCmcRouter } from "../../../../../apps/server/src/routes/market-cmc/router.ts";
import { createRouter as agentRouter } from "../../../../../apps/server/src/routes/agent/index.ts";
import { native } from "../../capacityLedger.ts";
import { Router, type ErrorRequestHandler } from "express";
import type { CoreServices } from "../../../../../apps/server/src/core/index.ts";
import { createRpcRouter, type RpcRouterOptions } from "../../../../../apps/server/src/routes/rpc/index.ts";

export const injection = new AsyncLocalStorage<Required<RpcRouterOptions>>();

export function createRouter(core: CoreServices) {
  const options = injection.getStore();
  if (!options) throw new Error("Offline capacity fixture required");
  const router = Router();
  // Public price lookups spend the very same HTTP budget as the RPC path.
  const now = options.now;
  const keyless: Pick<MarketData, "id" | "prices"> = {
    id: "keyless",
    prices: async mints => Object.fromEntries(mints.filter(m => m === "SOL" || m === native)
      .map(m => [m, { value: "100", source: "jupiter", stale: false, observedAt: now() }])),
  };
  const log = createCallLog();
  const composite = createCompositeMarket({ providers: [keyless], log, now });
  const market = createMarketRouter({
    keyless, now, pools: { pools: async () => { throw new Error("Unexpected pools request"); } },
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
