import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createCmcTokenClient } from "@opensquadron/intel";
import type { CoinGeckoTokenSource } from "@opensquadron/intel";
import { createCallLog, createCoinGecko, createCoinMarketCap, createCompositeMarket, createKeylessMarket, jsonRpcAccountReader } from "@opensquadron/market";
import type { CoinGeckoAdapter, MarketSource } from "@opensquadron/market";
import { SolanaRpc } from "@opensquadron/solana";
import type { CoreServices } from "../../core/index.ts";
import { readCoinGeckoEnv, resolveServerCoinGeckoPlan } from "../market/index.ts";
import { createChainReadSource } from "../read/index.ts";
import type { IntelTokenClients } from "./compute.ts";
import { createIntelRouter } from "./router.ts";
import { createIntelSource } from "./source.ts";

export { createIntelRouter, MAX_AGE_MS } from "./router.ts";
export type { IntelRouterDeps } from "./router.ts";
export { proposalFindings, treasuryShare, perpReferenceKey } from "./compute.ts";
export type { IntelInputs, IntelMarket, IntelTokenClients } from "./compute.ts";
export { createIntelSource, decodeProposalView, HISTORY_LIMIT, readIntelTreasury, UnsupportedProposal } from "./source.ts";
export type { IntelSource } from "./source.ts";

const DEFAULT_M1_GATE = fileURLToPath(new URL("../../../../../proof/gates/m1.json", import.meta.url));
const DEFAULT_M2_GATE = fileURLToPath(new URL("../../../../../proof/gates/m2.json", import.meta.url));
const COINGECKO_ATTRIBUTION = { text: "Powered by Coingecko API", url: "https://www.coingecko.com/en/api/" } as const;

/** Gate files decide which provider endpoints are called. A missing file enables none. */
function readGateFile(env: NodeJS.ProcessEnv, envVar: string, defaultPath: string, label: string): unknown {
  const path = env[envVar]?.trim() || defaultPath;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`Invalid ${envVar}: the ${label} result could not be read.`);
  }
}

/**
 * Chain reads use the core RPC URL and a second endpoint (READ_RPC_SECONDARY, else a public one), as the read
 * routes do. Market readings and token security checks reuse the same two-endpoint RPC, CoinMarketCap
 * (CMC_API_KEY, endpoints proved by CMC_GATE_FILE), CoinGecko (COINGECKO_API_KEY, COINGECKO_PLAN, endpoints
 * proved by COINGECKO_GATE_FILE) and keyless readers. Without keys the checks still run and unproved/down
 * providers answer Review, never Pass.
 */
export function createRouter(core: CoreServices, env: NodeJS.ProcessEnv = process.env) {
  const secondary = env.READ_RPC_SECONDARY?.trim() || (new URL(core.config.rpcUrl).hostname === "api.mainnet-beta.solana.com"
    ? "https://solana-rpc.publicnode.com" : "https://api.mainnet-beta.solana.com");
  const rpc = new SolanaRpc([core.config.rpcUrl, secondary], { timeoutMs: core.config.rpcTimeoutMs, retries: 0, batchSize: 1 });
  const indexes = env.READ_VAULT_INDEXES?.split(",").map((value) => Number(value.trim())) ?? [];
  if (indexes.some((index) => !Number.isInteger(index) || index < 0 || index > 255)) throw new Error("Invalid READ_VAULT_INDEXES");
  const read = createChainReadSource(rpc, { vaultIndexes: indexes });

  const log = createCallLog();
  const timeoutMs = core.config.rpcTimeoutMs;
  const providers: MarketSource[] = [
    createKeylessMarket({ accounts: jsonRpcAccountReader(core.config.rpcUrl, (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })) }),
  ];

  const m1Gate = readGateFile(env, "CMC_GATE_FILE", DEFAULT_M1_GATE, "G-M1");
  const m2Gate = readGateFile(env, "COINGECKO_GATE_FILE", DEFAULT_M2_GATE, "G-M2");

  const cmcKey = env.CMC_API_KEY?.trim();
  const cmcTokens = cmcKey
    ? createCmcTokenClient({ gate: m1Gate, apiKey: cmcKey, onCall: log.record, timeoutMs })
    : undefined;
  if (cmcKey) providers.push(createCoinMarketCap({ gate: m1Gate, apiKey: cmcKey, onCall: log.record }));

  const cgConfig = readCoinGeckoEnv(env);
  let cgTokenSource: CoinGeckoTokenSource | (() => Promise<CoinGeckoTokenSource | undefined>) | undefined;
  if (cgConfig) {
    const cgFetch = log.fetch("coingecko");
    if (cgConfig.plan) {
      const adapter = createCoinGecko({ plan: cgConfig.plan, apiKey: cgConfig.apiKey, fetch: cgFetch });
      providers.push(adapter);
      cgTokenSource = adapter;
    } else {
      const planPromise = resolveServerCoinGeckoPlan(core, cgConfig, { fetch: cgFetch });
      let resolved: CoinGeckoAdapter | undefined;
      const adapter = async (): Promise<CoinGeckoAdapter> => {
        if (!resolved) {
          const plan = await planPromise;
          resolved = createCoinGecko({ plan, apiKey: cgConfig.apiKey, fetch: cgFetch });
        }
        return resolved;
      };
      providers.push({
        id: "coingecko",
        attribution: COINGECKO_ATTRIBUTION,
        prices: async (mints) => (await adapter()).prices(mints),
        history: async (mint, range) => (await adapter()).history(mint, range),
        pools: async (mint) => (await adapter()).pools(mint),
        tokenInfo: async (mint) => (await adapter()).tokenInfo(mint),
      });
      cgTokenSource = adapter;
    }
  }

  const market = createCompositeMarket({ providers, log });
  const tokens: IntelTokenClients = {
    rpc,
    coingeckoGate: m2Gate,
    ...(cgTokenSource ? { coingecko: cgTokenSource } : {}),
    ...(cmcTokens ? { cmc: cmcTokens } : {}),
  };

  return createIntelRouter({ source: createIntelSource(rpc, read), market, tokens });
}
