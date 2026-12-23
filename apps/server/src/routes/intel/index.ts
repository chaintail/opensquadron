import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createCmcTokenClient } from "@opensquadron/intel";
import { createCallLog, createCoinMarketCap, createCompositeMarket, createDexScreener, createKeylessMarket } from "@opensquadron/market";
import type { MarketSource } from "@opensquadron/market";
import { SolanaRpc } from "@opensquadron/solana";
import { createSafeAccountReader, parseVaultIndexes, resolveSecondaryRpcUrl } from "../../core/index.ts";
import type { CoreServices } from "../../core/index.ts";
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

/** The G-M1 result decides which CoinMarketCap endpoints are called. A missing file enables none. */
function readGate(env: NodeJS.ProcessEnv): unknown {
  const path = env.CMC_GATE_FILE?.trim() || DEFAULT_M1_GATE;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error("Invalid CMC_GATE_FILE: the G-M1 result could not be read.");
  }
}

/**
 * Chain reads use the core RPC URL and a second endpoint (READ_RPC_SECONDARY, else a public one), as the read
 * routes do. Market readings and token security checks reuse the same two-endpoint RPC, CoinMarketCap
 * (CMC_API_KEY, endpoints proved by CMC_GATE_FILE), DexScreener pools and keyless readers. Without a key the
 * checks still run and unproved/down providers answer Review, never Pass.
 */
export function createRouter(core: CoreServices, env: NodeJS.ProcessEnv = process.env) {
  const secondary = resolveSecondaryRpcUrl(core.config.rpcUrl, env);
  const rpc = new SolanaRpc([core.config.rpcUrl, secondary], { timeoutMs: core.config.rpcTimeoutMs, retries: 0, batchSize: 1 });
  const indexes = parseVaultIndexes(env.READ_VAULT_INDEXES);
  const read = createChainReadSource(rpc, { vaultIndexes: indexes });

  const log = createCallLog();
  const timeoutMs = core.config.rpcTimeoutMs;
  const providers: MarketSource[] = [
    createKeylessMarket({ accounts: createSafeAccountReader(core.config.rpcUrl, timeoutMs) }),
    createDexScreener({ timeoutMs }),
  ];

  const m1Gate = readGate(env);

  const cmcKey = env.CMC_API_KEY?.trim();
  const cmcTokens = cmcKey
    ? createCmcTokenClient({ gate: m1Gate, apiKey: cmcKey, onCall: log.record, timeoutMs })
    : undefined;
  if (cmcKey) providers.push(createCoinMarketCap({ gate: m1Gate, apiKey: cmcKey, onCall: log.record }));

  const market = createCompositeMarket({ providers, log });
  const tokens: IntelTokenClients = {
    rpc,
    ...(cmcTokens ? { cmc: cmcTokens } : {}),
  };

  return createIntelRouter({ source: createIntelSource(rpc, read), market, tokens });
}
