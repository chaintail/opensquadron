/**
 * The server process's single agent host: created once by `createApp` and shared across the
 * background scheduler, watcher event triggers and HTTP agent routes.
 *
 * Without `AGENT_KEY_SECRET`, the host is still constructed with `keys: null` so policy storage,
 * read routes, the proposal auditor duty (AGT-05) and briefings (AGT-06) remain available while
 * key-backed mutations return the typed 503 `AGENT_UNAVAILABLE` state.
 * Construction starts no timers and makes no outbound requests.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { MarketData, Rpc, RpcClient } from "@opensquadron/contracts";
import { createLlmProvider, llmConfigFromEnv } from "@opensquadron/agent/server";
import { createCmcTokenClient } from "@opensquadron/intel";
import type { CoinGeckoTokenSource } from "@opensquadron/intel";
import {
  createCallLog,
  createCoinGecko,
  createCoinMarketCap,
  createCompositeMarket,
  createKeylessMarket,
  jsonRpcAccountReader,
} from "@opensquadron/market";
import type { CoinGeckoAdapter, MarketSource } from "@opensquadron/market";
import { SolanaRpc } from "@opensquadron/solana";
import { AGENT_KEY_SECRET_ENV, AgentKeyService } from "../agent-host/keys/index.ts";
import {
  DEFAULT_BRIEFING_INTERVAL_MS,
  DEFAULT_MAX_POLICY_WRITES_PER_MEMBER_PER_DAY,
  MAX_POLICY_WRITES_PER_MEMBER_PER_DAY_CEILING,
  createAgentHost,
  createConfiguredPerpsVenues,
  createConfiguredSwapPlanner,
  createVerifiedExecuteSignatureLookup,
} from "../agent-host/runner/index.ts";
import type {
  AgentHost,
  AgentHostOptions,
  AuditCoinGeckoSource,
} from "../agent-host/runner/index.ts";
import { readCoinGeckoEnv, resolveServerCoinGeckoPlan } from "../routes/market/coingecko.ts";
import type { CoreServices } from "./app.ts";
import { parseAgentSquadrons, validateAgentSquadrons } from "./config.ts";

const DEFAULT_M1_GATE = fileURLToPath(new URL("../../../../proof/gates/m1.json", import.meta.url));
const DEFAULT_M2_GATE = fileURLToPath(new URL("../../../../proof/gates/m2.json", import.meta.url));
const COINGECKO_ATTRIBUTION = { text: "Powered by Coingecko API", url: "https://www.coingecko.com/en/api/" } as const;
const MAX_BRIEFING_INTERVAL_MS = 7 * 86_400_000;
const MIN_ENV_BRIEFING_INTERVAL_MS = 60_000;

export interface ServerAgentHostOptions extends Partial<AgentHostOptions> {
  env?: NodeJS.ProcessEnv;
  intervalMs?: number;
  fetcher?: typeof fetch;
  /** Optional sink for the one-line start-up summary (defaults to `console.info`). */
  log?: (line: string) => void;
}

function readGateFile(env: NodeJS.ProcessEnv, envVar: string, defaultPath: string, label: string): unknown {
  const path = env[envVar]?.trim() || defaultPath;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`Invalid ${envVar}: the ${label} result could not be read.`);
  }
}

function parseDailyPolicyWriteMax(env: NodeJS.ProcessEnv): number {
  const raw = env.AGENT_POLICY_WRITES_PER_DAY_MAX?.trim();
  if (!raw) return DEFAULT_MAX_POLICY_WRITES_PER_MEMBER_PER_DAY;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > MAX_POLICY_WRITES_PER_MEMBER_PER_DAY_CEILING) {
    throw new Error("Invalid agent configuration: AGENT_POLICY_WRITES_PER_DAY_MAX");
  }
  return value;
}

function parseBriefingIntervalMs(env: NodeJS.ProcessEnv): number {
  const raw = env.AGENT_BRIEFING_INTERVAL_MS?.trim();
  if (!raw) return DEFAULT_BRIEFING_INTERVAL_MS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < MIN_ENV_BRIEFING_INTERVAL_MS || value > MAX_BRIEFING_INTERVAL_MS) {
    throw new Error("Invalid agent configuration: AGENT_BRIEFING_INTERVAL_MS");
  }
  return value;
}

function resolveSecondaryRpcUrl(primaryUrl: string, env: NodeJS.ProcessEnv): string {
  const configured = env.READ_RPC_SECONDARY?.trim();
  if (configured) return configured;
  const hostname = new URL(primaryUrl).hostname;
  if (hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "[::1]") {
    return primaryUrl;
  }
  return hostname === "api.mainnet-beta.solana.com"
    ? "https://solana-rpc.publicnode.com"
    : "https://api.mainnet-beta.solana.com";
}

export function createServerAgentHost(
  core: CoreServices,
  options: ServerAgentHostOptions = {},
): AgentHost {
  const env = options.env ?? process.env;
  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = core.config.rpcTimeoutMs;

  const secondaryUrl = resolveSecondaryRpcUrl(core.config.rpcUrl, env);
  const rpc: RpcClient = options.rpc ?? new SolanaRpc([core.config.rpcUrl, secondaryUrl], {
    fetch: fetcher,
    timeoutMs,
    retries: 0,
    batchSize: 1,
  });
  const secondaryRpc: Rpc | undefined = options.secondaryRpc ?? (options.rpc
    ? undefined
    : new SolanaRpc([secondaryUrl], {
        fetch: fetcher,
        timeoutMs,
        retries: 0,
        batchSize: 1,
      }));

  const keys = options.keys !== undefined
    ? options.keys
    : (env[AGENT_KEY_SECRET_ENV]?.trim() ? AgentKeyService.fromEnv(env) : null);

  const allowedSquadrons = options.allowedSquadrons !== undefined
    ? validateAgentSquadrons(options.allowedSquadrons)
    : options.env !== undefined && Object.hasOwn(options.env, "AGENT_SQUADRONS")
      ? parseAgentSquadrons(options.env.AGENT_SQUADRONS)
      : core.config.agentSquadrons;

  const log = createCallLog();
  const providers: MarketSource[] = [
    createKeylessMarket({
      accounts: jsonRpcAccountReader(core.config.rpcUrl, (url, init) => fetcher(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })),
      jupiter: { fetch: fetcher },
    }),
  ];

  const m1Gate = readGateFile(env, "CMC_GATE_FILE", DEFAULT_M1_GATE, "G-M1");
  const m2Gate = options.coingeckoGate !== undefined
    ? options.coingeckoGate
    : readGateFile(env, "COINGECKO_GATE_FILE", DEFAULT_M2_GATE, "G-M2");

  const cmcKey = env.CMC_API_KEY?.trim();
  const cmc = options.cmc !== undefined
    ? options.cmc
    : (cmcKey ? createCmcTokenClient({ gate: m1Gate, apiKey: cmcKey, onCall: log.record, timeoutMs, fetch: fetcher }) : undefined);
  if (cmcKey && options.market === undefined) {
    providers.push(createCoinMarketCap({ gate: m1Gate, apiKey: cmcKey, onCall: log.record, fetch: fetcher }));
  }

  let coingecko: MarketData | undefined = options.coingecko;
  let auditCoingecko: AuditCoinGeckoSource | undefined = options.auditCoingecko;
  if (coingecko === undefined) {
    const cgConfig = readCoinGeckoEnv(env);
    if (cgConfig) {
      const cgFetch = log.fetch("coingecko", fetcher);
      if (cgConfig.plan) {
        const adapter = createCoinGecko({ plan: cgConfig.plan, apiKey: cgConfig.apiKey, fetch: cgFetch });
        coingecko = adapter;
        if (auditCoingecko === undefined) auditCoingecko = adapter;
        providers.push(adapter);
      } else {
        const planPromise = resolveServerCoinGeckoPlan(core, cgConfig, { fetch: cgFetch });
        let resolved: CoinGeckoAdapter | undefined;
        const resolveAdapter = async (): Promise<CoinGeckoAdapter> => {
          if (!resolved) {
            const plan = await planPromise;
            resolved = createCoinGecko({ plan, apiKey: cgConfig.apiKey, fetch: cgFetch });
          }
          return resolved;
        };
        const lazyMarket: MarketData = {
          id: "coingecko",
          attribution: COINGECKO_ATTRIBUTION,
          prices: async (mints) => (await resolveAdapter()).prices(mints),
          history: async (mint, range) => (await resolveAdapter()).history(mint, range),
          pools: async (mint) => (await resolveAdapter()).pools(mint),
          tokenInfo: async (mint) => (await resolveAdapter()).tokenInfo(mint),
        };
        coingecko = lazyMarket;
        if (auditCoingecko === undefined) auditCoingecko = resolveAdapter;
        providers.push(lazyMarket);
      }
    }
  } else if (auditCoingecko === undefined && "plan" in coingecko && "onchainTokenInfo" in coingecko) {
    auditCoingecko = coingecko as CoinGeckoTokenSource;
  }

  const market = options.market ?? createCompositeMarket({ providers, log });
  const swap = options.swap !== undefined ? options.swap : createConfiguredSwapPlanner(env);
  const venues = options.venues ?? createConfiguredPerpsVenues();
  const llm = options.llm ?? createLlmProvider(llmConfigFromEnv(env));
  const maxPolicyWritesPerMemberPerDay = options.maxPolicyWritesPerMemberPerDay ?? parseDailyPolicyWriteMax(env);
  const briefingIntervalMs = options.briefingIntervalMs ?? parseBriefingIntervalMs(env);
  const briefingsDir = options.briefingsDir ?? (env.AGENT_BRIEFINGS_DIR?.trim() || undefined);
  const executeSignature = options.executeSignature ?? createVerifiedExecuteSignatureLookup({
    primaryRpcUrl: core.config.rpcUrl,
    secondaryRpcUrl: secondaryUrl,
    rpc,
    fetcher,
    timeoutMs,
  });

  const host = createAgentHost(core, {
    ...options,
    readVaultIndexes: options.readVaultIndexes ?? env.READ_VAULT_INDEXES?.split(",").map(value => Number(value.trim())) ?? [],
    allowedSquadrons,
    rpc,
    ...(secondaryRpc ? { secondaryRpc } : {}),
    executeSignature,
    keys,
    maxPolicyWritesPerMemberPerDay,
    ...(coingecko ? { coingecko } : {}),
    market,
    ...(auditCoingecko ? { auditCoingecko } : {}),
    coingeckoGate: m2Gate,
    ...(cmc ? { cmc } : {}),
    ...(swap ? { swap } : {}),
    venues,
    llm,
    webOrigin: options.webOrigin ?? core.config.siwsOrigin,
    ...(briefingsDir ? { briefingsDir } : {}),
    briefingIntervalMs,
  });
  const count = host.offeredSquadrons().length;
  const logLine = options.log ?? ((line: string) => console.info(line));
  logLine(`OpenSquadron agent host active for ${count} ${count === 1 ? "squadron" : "squadrons"}.`);
  return host;
}
