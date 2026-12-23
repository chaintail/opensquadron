import { createDexScreener, createKeylessMarket } from "@opensquadron/market";
import { createSafeAccountReader } from "../../core/index.ts";
import type { CoreServices } from "../../core/index.ts";
import { createMarketRouter } from "./market.ts";

export { createMarketRouter, parseMints, MAX_PRICE_MINTS } from "./market.ts";
export type { MarketRouterDeps } from "./market.ts";

/** Every source here is keyless: Jupiter with the venue oracle behind it for prices, DexScreener for pools. */
export function createRouter(core: CoreServices) {
  return createMarketRouter({
    pools: createDexScreener({ timeoutMs: core.config.rpcTimeoutMs }),
    keyless: createKeylessMarket({
      accounts: createSafeAccountReader(core.config.rpcUrl, core.config.rpcTimeoutMs),
    }),
  });
}
