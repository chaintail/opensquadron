import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Address } from "@opensquadron/contracts";
import type { AgentView } from "@opensquadron/contracts/agentic";
import { createCmcTokenClient } from "@opensquadron/intel";
import type { CoinGeckoTokenSource } from "@opensquadron/intel";
import { createCallLog, createCoinGecko, createCoinMarketCap, createCompositeMarket, createKeylessMarket, jsonRpcAccountReader } from "@opensquadron/market";
import type { CoinGeckoAdapter, MarketSource } from "@opensquadron/market";
import { SolanaRpc } from "@opensquadron/solana";
import { createDiscoveryCache, discoverSquadrons } from "@opensquadron/squads";
import { buildSwapPlan } from "@opensquadron/swap";
import { createJupiterReader } from "@opensquadron/venue-jupiter";
import { createMcpAuth } from "../mcp-host/auth/index.ts";
import { createAuthenticatedMcpEndpoint } from "../mcp-host/endpoint/index.ts";
import type { McpServices } from "../mcp-host/endpoint/index.ts";
import { createIntelSource } from "../routes/intel/index.ts";
import type { IntelTokenClients } from "../routes/intel/index.ts";
import { readCoinGeckoEnv, resolveServerCoinGeckoPlan } from "../routes/market/index.ts";
import { createChainReadSource } from "../routes/read/index.ts";
import type { ReadSource } from "../routes/read/index.ts";
import type { CoreServices } from "./app.ts";
import { createHostedTools } from "./mcpServices.ts";
import type { MemberReader } from "./membership.ts";

export interface McpHostOptions {
  /** Overrides config.mcp.issuer when supplied. */
  issuer?: string;
  /** Overrides config.mcp.cookieKeys when supplied. */
  cookieKeys?: string[];
  /** Overrides config.mcp.trustProxy when supplied. */
  trustProxy?: boolean;
  /** Supplies the active agent view for a squadron. Defaults to null (fail-closed) when no agent runner is attached. */
  readAgent?: (multisig: Address) => Promise<AgentView | null>;
  /** Overrides for individual MCP tool services. */
  services?: Partial<McpServices>;
  /** Replaces the chain-backed ReadSource (used by offline tests). */
  readSource?: ReadSource;
  /** Environment variables for optional secondary RPC and market gate files. */
  env?: NodeJS.ProcessEnv;
}

const DEFAULT_M1_GATE = fileURLToPath(new URL("../../../../proof/gates/m1.json", import.meta.url));
const DEFAULT_M2_GATE = fileURLToPath(new URL("../../../../proof/gates/m2.json", import.meta.url));
const DEFAULT_D1_GATE = fileURLToPath(new URL("../../../../proof/gates/d1.json", import.meta.url));
const DEFAULT_SWAP_GATE = fileURLToPath(new URL("../../../../proof/gates/s1.json", import.meta.url));
const COINGECKO_ATTRIBUTION = { text: "Powered by Coingecko API", url: "https://www.coingecko.com/en/api/" } as const;

function readOptionalJson(path: string): unknown {
  try { return JSON.parse(readFileSync(path, "utf8")) as unknown; }
  catch { return null; }
}

function resolveCookieKeys(core: CoreServices, configured: readonly string[] | undefined): string[] {
  if (configured && configured.length > 0) return [...configured];
  core.store.db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_host_settings (
      id TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) STRICT;
  `);
  const row = core.store.db.prepare("SELECT value FROM mcp_host_settings WHERE id = 'cookie_keys'").get();
  if (row && typeof row.value === "string") {
    try {
      const parsed = JSON.parse(row.value) as unknown;
      if (Array.isArray(parsed) && parsed.length > 0
        && parsed.every((item): item is string => typeof item === "string" && Buffer.byteLength(item) >= 32)) {
        return parsed;
      }
    } catch { /* Regenerate below if the setting row was unreadable. */ }
  }
  const generated = [randomBytes(32).toString("base64url")];
  core.store.db.prepare("INSERT OR REPLACE INTO mcp_host_settings VALUES ('cookie_keys', ?)").run(JSON.stringify(generated));
  return generated;
}

function buildDefaultServices(
  core: CoreServices,
  readAgent: (multisig: Address) => Promise<AgentView | null>,
  options: McpHostOptions,
  fetcher: typeof fetch,
  now: () => number,
): McpServices {
  const env = options.env ?? process.env;
  const secondary = env.READ_RPC_SECONDARY?.trim() || (new URL(core.config.rpcUrl).hostname === "api.mainnet-beta.solana.com"
    ? "https://solana-rpc.publicnode.com" : "https://api.mainnet-beta.solana.com");
  const rpc = new SolanaRpc([core.config.rpcUrl, secondary], {
    fetch: fetcher, timeoutMs: core.config.rpcTimeoutMs, retries: 0, batchSize: 1,
  });
  const vaultIndexes = env.READ_VAULT_INDEXES?.split(",").map(value => Number(value.trim())) ?? [];
  if (vaultIndexes.some(index => !Number.isInteger(index) || index < 0 || index > 255)) throw new Error("Invalid READ_VAULT_INDEXES");
  const log = createCallLog();
  const timeoutMs = core.config.rpcTimeoutMs;
  const keyless = createKeylessMarket({
    accounts: jsonRpcAccountReader(core.config.rpcUrl, (url, init) => fetcher(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })),
    jupiter: { fetch: fetcher, now, timeoutMs }, pyth: { now },
  });
  const readSource = options.readSource ?? createChainReadSource(rpc, { market: keyless, vaultIndexes, now });
  const providers: MarketSource[] = [keyless];
  const m1Gate = readOptionalJson(env.CMC_GATE_FILE?.trim() || DEFAULT_M1_GATE);
  const m2Gate = readOptionalJson(env.COINGECKO_GATE_FILE?.trim() || DEFAULT_M2_GATE);
  const d1Gate = readOptionalJson(DEFAULT_D1_GATE) ?? undefined;
  const cmcKey = env.CMC_API_KEY?.trim();
  const cmcTokens = cmcKey ? createCmcTokenClient({ gate: m1Gate, apiKey: cmcKey, onCall: log.record, timeoutMs, fetch: fetcher }) : undefined;
  if (cmcKey) providers.push(createCoinMarketCap({ gate: m1Gate, apiKey: cmcKey, onCall: log.record, fetch: fetcher }));

  const cgConfig = readCoinGeckoEnv(env);
  let cgTokenSource: CoinGeckoTokenSource | (() => Promise<CoinGeckoTokenSource | undefined>) | undefined;
  if (cgConfig) {
    const cgFetch = log.fetch("coingecko", fetcher);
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
  const discoveryCache = createDiscoveryCache();
  const swapGate = readOptionalJson(env.SWAP_GATE_FILE?.trim() || DEFAULT_SWAP_GATE);
  const jupiter = createJupiterReader();
  return createHostedTools({
    rpc, now, appOrigin: core.config.siwsOrigin, source: readSource, readAgent, market, tokens,
    intel: createIntelSource(rpc, readSource),
    async discover(wallet, signal) {
      const result = await discoverSquadrons({ rpc, gate: d1Gate, cache: discoveryCache, now }, wallet, { signal });
      return result.squadrons.map(row => row.multisig);
    },
    activePolicy(multisig) {
      const host = core.agentHost;
      if (!host?.isOffered(multisig)) return null;
      const policy = host.getActivePolicy(multisig);
      return policy ? { policy, coSignatures: host.store.listActivePolicySignatures(multisig, policy.hash) } : null;
    },
    readRun(multisig, id) {
      const host = core.agentHost;
      return host?.isOffered(multisig) ? host.getRun(multisig, id) : null;
    },
    readProposalRun(multisig, index) {
      const host = core.agentHost;
      return host?.isOffered(multisig) ? host.getRunForProposal(multisig, index) : null;
    },
    quote: request => jupiter.quote({ rpc, now: now() }, request),
    quoteSwap: request => buildSwapPlan({
      gate: swapGate, clientOptions: { fetch: fetcher, now, timeoutMs, maxRetries: 1 },
    }, request),
  });
}

/**
 * Configures the remote MCP OAuth 2.1 host (`/.well-known/*`, `/oauth/*`) and stateless
 * Streamable HTTP MCP endpoint (`/mcp`), mounted at `/` by server core.
 */
export function configureMcp(
  core: CoreServices,
  readMember: MemberReader,
  options: McpHostOptions = {},
  fetcher: typeof fetch = fetch,
  now: () => number = Date.now,
) {
  const issuer = options.issuer ?? core.config.mcp.issuer;
  const cookieKeys = resolveCookieKeys(core, options.cookieKeys ?? core.config.mcp.cookieKeys);
  const trustProxy = options.trustProxy ?? core.config.mcp.trustProxy;
  const readAgent = options.readAgent ?? (async () => null);
  const auth = createMcpAuth(core, { issuer, cookieKeys, trustProxy, readMember, readAgent, now });
  const services: McpServices = {
    ...buildDefaultServices(core, readAgent, options, fetcher, now),
    ...options.services,
  };
  const endpoint = createAuthenticatedMcpEndpoint({ auth, services, readMember, origin: issuer });
  return { auth, endpoint, issuer };
}
