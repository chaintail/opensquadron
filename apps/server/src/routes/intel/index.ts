import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { SolanaRpc } from "@opensquadron/solana";
import { createCallLog, createCoinGecko, createCoinMarketCap, createCompositeMarket, createKeylessMarket, jsonRpcAccountReader } from "@opensquadron/market";
import type { MarketSource } from "@opensquadron/market";
import type { CoreServices } from "../../core/index.ts";
import { createChainReadSource } from "../read/index.ts";
import { createIntelRouter } from "./router.ts";
import { createIntelSource } from "./source.ts";

export { createIntelRouter, MAX_AGE_MS } from "./router.ts";
export type { IntelRouterDeps } from "./router.ts";
export { proposalFindings, treasuryShare, perpReferenceKey } from "./compute.ts";
export type { IntelInputs, IntelMarket } from "./compute.ts";
export { createIntelSource, decodeProposalView, HISTORY_LIMIT, UnsupportedProposal } from "./source.ts";
export type { IntelSource } from "./source.ts";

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
 * Chain reads use the core RPC URL and a second endpoint (READ_RPC_SECONDARY, else a public one), as the read
 * routes do. Market readings come from CoinMarketCap (CMC_API_KEY, endpoints proved by CMC_GATE_FILE),
 * CoinGecko (COINGECKO_API_KEY, COINGECKO_PLAN) and the keyless readers. Without keys the checks still run on the
 * keyless prices and the key-gated references answer Review.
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
  const cmcKey = env.CMC_API_KEY?.trim();
  if (cmcKey) providers.push(createCoinMarketCap({ gate: readGate(env), apiKey: cmcKey, onCall: log.record }));
  const key = env.COINGECKO_API_KEY?.trim();
  const plan = env.COINGECKO_PLAN?.trim() || "demo";
  if (key && plan !== "demo" && plan !== "pro") throw new Error("Invalid COINGECKO_PLAN: use demo or pro.");
  if (key) providers.push(createCoinGecko({ plan: plan as "demo" | "pro", apiKey: key, fetch: log.fetch("coingecko") }));
  const market = createCompositeMarket({ providers, log });

  return createIntelRouter({ source: createIntelSource(rpc, read), market });
}
