import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createCallLog, createCoinGecko, createCoinMarketCap, createCompositeMarket, createKeylessMarket, jsonRpcAccountReader } from "@opensquadron/market";
import type { MarketSource } from "@opensquadron/market";
import type { CoreServices } from "../../core/index.ts";
import { createMarketCmcRouter } from "./router.ts";

export { createMarketCmcRouter, lastCalls } from "./router.ts";
export type { MarketCmcRouterDeps } from "./router.ts";

const DEFAULT_GATE = fileURLToPath(new URL("../../../../../proof/gates/m1.json", import.meta.url));

/** The G-M1 result decides which CoinMarketCap endpoints are called. A missing file enables none. */
function readGate(env: NodeJS.ProcessEnv): unknown {
  const path = env.CMC_GATE_FILE?.trim() || DEFAULT_GATE;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error("Invalid CMC_GATE_FILE: the G-M1 result could not be read.");
  }
}

/**
 * Providers come from the server environment. CMC_API_KEY enables CoinMarketCap for the endpoints the
 * G-M1 result (CMC_GATE_FILE, default proof/gates/m1.json) proved; COINGECKO_API_KEY and
 * COINGECKO_PLAN enable CoinGecko as in the market routes. The keyless readers always take part.
 * Every CoinMarketCap and CoinGecko call is recorded in the call log behind `/v1/market/calls`.
 */
export function createRouter(core: CoreServices, env: NodeJS.ProcessEnv = process.env) {
  const log = createCallLog();
  const timeoutMs = core.config.rpcTimeoutMs;
  const providers: MarketSource[] = [
    createKeylessMarket({ accounts: jsonRpcAccountReader(core.config.rpcUrl, (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })) }),
  ];
  let globalEnabled = false;

  const cmcKey = env.CMC_API_KEY?.trim();
  if (cmcKey) {
    const cmc = createCoinMarketCap({ gate: readGate(env), apiKey: cmcKey, onCall: log.record });
    globalEnabled = typeof cmc.global === "function";
    providers.push(cmc);
  }

  const key = env.COINGECKO_API_KEY?.trim();
  const plan = env.COINGECKO_PLAN?.trim() || "demo";
  if (key && plan !== "demo" && plan !== "pro") throw new Error("Invalid COINGECKO_PLAN: use demo or pro.");
  if (key) providers.push(createCoinGecko({ plan: plan as "demo" | "pro", apiKey: key, fetch: log.fetch("coingecko") }));

  const composite = createCompositeMarket({ providers, log });
  return createMarketCmcRouter({ composite, log, globalEnabled });
}
