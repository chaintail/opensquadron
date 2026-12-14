import { createHash } from "node:crypto";
import type { MarketData } from "@opensquadron/contracts";
import { createCoinGecko, detectCoinGeckoPlan, parseCoinGeckoPlan } from "@opensquadron/market";
import type { CoinGeckoAdapter, CoinGeckoOptions, CoinGeckoPlan } from "@opensquadron/market";
import type { CoreServices } from "../../core/index.ts";

export interface CoinGeckoEnvConfig {
  apiKey: string;
  plan?: CoinGeckoPlan;
}

export type ServerCoinGeckoOptions = Omit<CoinGeckoOptions, "plan" | "apiKey">;

const ATTRIBUTION = { text: "Powered by Coingecko API", url: "https://www.coingecko.com/en/api/" } as const;
const detectedPlans = new WeakMap<object, Map<string, Promise<CoinGeckoPlan>>>();

function keyDigest(apiKey: string): string {
  return createHash("sha256").update(apiKey).digest("hex");
}

/**
 * The single place in the server that reads COINGECKO_API_KEY and COINGECKO_PLAN.
 * Returns undefined when no key is set; throws synchronously on an invalid explicit plan.
 */
export function readCoinGeckoEnv(env: NodeJS.ProcessEnv = process.env): CoinGeckoEnvConfig | undefined {
  const apiKey = env.COINGECKO_API_KEY?.trim();
  if (!apiKey) return undefined;
  let plan: CoinGeckoPlan | undefined;
  try {
    plan = parseCoinGeckoPlan(env.COINGECKO_PLAN);
  } catch {
    throw new Error("Invalid COINGECKO_PLAN: use demo or pro.");
  }
  return { apiKey, ...(plan ? { plan } : {}) };
}

/**
 * Resolve the CoinGecko plan once per server startup (keyed on core and key digest).
 * Explicit COINGECKO_PLAN makes no network call; when unset, one GET /key call to the paid host decides.
 */
export function resolveServerCoinGeckoPlan(
  core: CoreServices,
  config: CoinGeckoEnvConfig,
  options: { fetch?: typeof globalThis.fetch; timeoutMs?: number } = {},
): Promise<CoinGeckoPlan> {
  if (config.plan) return Promise.resolve(config.plan);
  let byKey = detectedPlans.get(core);
  if (!byKey) {
    byKey = new Map();
    detectedPlans.set(core, byKey);
  }
  const digest = keyDigest(config.apiKey);
  const existing = byKey.get(digest);
  if (existing) return existing;
  const detection = detectCoinGeckoPlan({
    apiKey: config.apiKey,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    timeoutMs: options.timeoutMs ?? core.config.rpcTimeoutMs,
  });
  // Evict failed detections so a transient startup blip does not permanently brick CoinGecko.
  detection.catch(() => {
    if (byKey.get(digest) === detection) byKey.delete(digest);
  });
  byKey.set(digest, detection);
  return detection;
}

/**
 * Build a CoinGecko MarketData adapter from the server environment.
 * Validates COINGECKO_PLAN synchronously; when unset, detects the plan lazily on first use and caches it.
 */
export function createConfiguredCoinGecko(
  core: CoreServices,
  env: NodeJS.ProcessEnv = process.env,
  options: ServerCoinGeckoOptions = {},
): MarketData | undefined {
  const config = readCoinGeckoEnv(env);
  if (!config) return undefined;
  if (config.plan) return createCoinGecko({ plan: config.plan, apiKey: config.apiKey, ...options });

  let resolvedAdapter: CoinGeckoAdapter | undefined;
  async function adapter(): Promise<CoinGeckoAdapter> {
    if (!resolvedAdapter) {
      const plan = await resolveServerCoinGeckoPlan(core, config!, {
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      });
      resolvedAdapter = createCoinGecko({ plan, apiKey: config!.apiKey, ...options });
    }
    return resolvedAdapter;
  }

  return {
    id: "coingecko",
    attribution: ATTRIBUTION,
    prices: async (mints) => (await adapter()).prices(mints),
    history: async (mint, range) => (await adapter()).history(mint, range),
    pools: async (mint) => (await adapter()).pools(mint),
    tokenInfo: async (mint) => (await adapter()).tokenInfo(mint),
  };
}
