import { createCoinGecko, createKeylessMarket, jsonRpcAccountReader } from "@opensquadron/market";
import type { CoreServices } from "../../core/index.ts";
import { createMarketRouter } from "./market.ts";

export { createMarketRouter, parseMints, MAX_PRICE_MINTS } from "./market.ts";
export type { MarketRouterDeps } from "./market.ts";

/**
 * Providers come from the server environment. COINGECKO_API_KEY enables CoinGecko; COINGECKO_PLAN
 * (demo or pro, default demo) picks the host and header that key belongs to. Without a key, prices
 * come from the keyless readers and pools and history answer 503.
 */
export function createRouter(core: CoreServices, env: NodeJS.ProcessEnv = process.env) {
  const key = env.COINGECKO_API_KEY?.trim();
  const plan = env.COINGECKO_PLAN?.trim() || "demo";
  if (key && plan !== "demo" && plan !== "pro") throw new Error("Invalid COINGECKO_PLAN: use demo or pro.");
  const timeoutMs = core.config.rpcTimeoutMs;
  const keyless = createKeylessMarket({
    accounts: jsonRpcAccountReader(core.config.rpcUrl, (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })),
  });
  const coingecko = key ? createCoinGecko({ plan: plan as "demo" | "pro", apiKey: key }) : undefined;
  return createMarketRouter({ keyless, ...(coingecko ? { coingecko } : {}) });
}
