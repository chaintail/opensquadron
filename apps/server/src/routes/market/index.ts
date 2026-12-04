import { createKeylessMarket, jsonRpcAccountReader } from "@opensquadron/market";
import type { CoreServices } from "../../core/index.ts";
import { createConfiguredCoinGecko } from "./coingecko.ts";
import { createMarketRouter } from "./market.ts";

export { createMarketRouter, parseMints, MAX_PRICE_MINTS } from "./market.ts";
export type { MarketRouterDeps } from "./market.ts";
export { createConfiguredCoinGecko, readCoinGeckoEnv, resolveServerCoinGeckoPlan } from "./coingecko.ts";
export type { CoinGeckoEnvConfig, ServerCoinGeckoOptions } from "./coingecko.ts";

/**
 * Providers come from the server environment. COINGECKO_API_KEY enables CoinGecko; COINGECKO_PLAN
 * (demo or pro, or detected once via /key on the paid host when unset) picks the host and header.
 * Without a key, prices come from the keyless readers and pools and history answer 503.
 */
export function createRouter(core: CoreServices, env: NodeJS.ProcessEnv = process.env) {
  const timeoutMs = core.config.rpcTimeoutMs;
  const keyless = createKeylessMarket({
    accounts: jsonRpcAccountReader(core.config.rpcUrl, (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })),
  });
  const coingecko = createConfiguredCoinGecko(core, env);
  return createMarketRouter({ keyless, ...(coingecko ? { coingecko } : {}) });
}
