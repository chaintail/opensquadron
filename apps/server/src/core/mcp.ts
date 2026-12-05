import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Address, Finding, FindingVerdict, ProposalView, SquadronListItem } from "@opensquadron/contracts";
import type { AgentView, ProposalCard, ProposalListItem } from "@opensquadron/contracts/agentic";
import { describe } from "@opensquadron/decode";
import { createCmcTokenClient } from "@opensquadron/intel";
import type { CoinGeckoTokenSource } from "@opensquadron/intel";
import { createCallLog, createCoinGecko, createCoinMarketCap, createCompositeMarket, createKeylessMarket, jsonRpcAccountReader } from "@opensquadron/market";
import type { CoinGeckoAdapter, MarketSource } from "@opensquadron/market";
import { SolanaRpc } from "@opensquadron/solana";
import { createDiscoveryCache, discoverSquadrons } from "@opensquadron/squads";
import { createMcpAuth } from "../mcp-host/auth/index.ts";
import { createAuthenticatedMcpEndpoint, createReadToolHandlers } from "../mcp-host/endpoint/index.ts";
import type { McpServices } from "../mcp-host/endpoint/index.ts";
import { createIntelSource, MAX_AGE_MS, proposalFindings } from "../routes/intel/index.ts";
import type { IntelTokenClients } from "../routes/intel/index.ts";
import { readCoinGeckoEnv, resolveServerCoinGeckoPlan } from "../routes/market/index.ts";
import { createChainReadSource } from "../routes/read/index.ts";
import type { ReadSource } from "../routes/read/index.ts";
import type { CoreServices } from "./app.ts";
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

function worstVerdict(findings: readonly Finding[]): FindingVerdict {
  if (findings.some((finding) => finding.verdict === "stop")) return "stop";
  if (findings.some((finding) => finding.verdict === "review")) return "review";
  return "pass";
}

function agentRunId(memo: string | undefined): string | undefined {
  if (!memo) return undefined;
  const match = /^agent:([A-Za-z0-9._-]+)$/.exec(memo.trim());
  return match?.[1];
}

function proposalTitle(proposal: ProposalView): string {
  const first = proposal.actions[0];
  if (first) return describe(first).title;
  if (proposal.kind === "config") return "Configuration proposal";
  if (proposal.kind === "batch") return "Batch proposal";
  return "Proposal";
}

function unconfigured(tool: string): never {
  throw new Error(`MCP service ${tool} is not configured on this host.`);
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
  const vaultIndexes = env.READ_VAULT_INDEXES?.split(",").map((value) => Number(value.trim())).filter((n) => Number.isInteger(n) && n >= 0 && n <= 255) ?? [];
  const readSource = options.readSource ?? createChainReadSource(rpc, { vaultIndexes, now });
  const intelSource = createIntelSource(rpc, readSource);
  const readHandlers = createReadToolHandlers({
    source: readSource, appOrigin: core.config.siwsOrigin, now, evaluations: async () => [],
  });

  const log = createCallLog();
  const timeoutMs = core.config.rpcTimeoutMs;
  const providers: MarketSource[] = [
    createKeylessMarket({ accounts: jsonRpcAccountReader(core.config.rpcUrl, (url, init) => fetcher(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })) }),
  ];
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

  return {
    ...readHandlers,
    async list_squadrons(_input, context) {
      const discovered = await discoverSquadrons({ rpc, gate: d1Gate, cache: discoveryCache, now }, context.principal.key, { signal: context.signal });
      const squadrons: SquadronListItem[] = discovered.squadrons.map((item) => ({
        multisig: item.multisig, threshold: item.threshold, memberCount: item.memberCount, pendingCount: 0, health: "ok",
      }));
      return { structuredContent: { squadrons } };
    },
    async list_proposals(input) {
      const snapshot = await readSource.snapshot(input.multisig);
      const [proposals, agent] = await Promise.all([
        readSource.proposals(snapshot),
        readAgent(input.multisig).catch(() => null),
      ]);
      const filtered = input.status ? proposals.filter((p) => p.status === input.status) : proposals;
      const limited = input.limit === undefined ? filtered : filtered.slice(0, input.limit);
      const items: ProposalListItem[] = limited.map((p) => ({
        index: p.index,
        status: p.status,
        kind: p.kind,
        title: proposalTitle(p),
        creator: p.creator,
        byAgent: Boolean((agent && p.creator === agent.key) || agentRunId(p.memo)),
        approvals: p.approved.length,
        threshold: p.threshold,
        flags: p.flags.map((f) => f.code),
        statusAt: p.statusAt,
      }));
      return { structuredContent: { multisig: input.multisig, proposals: items } };
    },
    async analyze_proposal(input) {
      const at = now();
      const snapshot = await intelSource.snapshot(input.multisig);
      const proposal = await intelSource.proposal(snapshot, input.index);
      if (!proposal) throw new Error("Proposal not found.");
      const [history, balances, agent] = await Promise.all([
        intelSource.history(snapshot),
        intelSource.balances(snapshot).catch(() => undefined),
        readAgent(input.multisig).catch(() => null),
      ]);
      const findings = await proposalFindings({
        snapshot, proposal, balances, market, tokens, now: at, maxAgeMs: MAX_AGE_MS, scope: "innerAsVault",
        history: { value: history.proposals, source: "chain", observedAt: at, slot: snapshot.slot, stale: history.unreadable > 0 },
      });
      const runId = agentRunId(proposal.memo);
      const card: ProposalCard = {
        kind: "proposal",
        multisig: input.multisig,
        index: proposal.index,
        status: proposal.status,
        proposalKind: proposal.kind,
        creator: proposal.creator,
        byAgent: Boolean((agent && proposal.creator === agent.key) || runId),
        ...(runId ? { runId } : {}),
        actions: proposal.actions,
        flags: proposal.flags,
        verdict: worstVerdict(findings),
        findings,
        approvals: { approved: proposal.approved.length, rejected: proposal.rejected.length, threshold: proposal.threshold },
        ...(proposal.executableAt === undefined ? {} : { executableAt: proposal.executableAt }),
        link: `${core.config.siwsOrigin}/s/${input.multisig}/p/${proposal.index}`,
        observedAt: at,
      };
      return { structuredContent: card };
    },
    async get_policies(input) {
      return { structuredContent: { multisig: input.multisig, evaluations: [], observedAt: now() } };
    },
    async check_compliance() { return unconfigured("check_compliance"); },
    async simulate_hedge() { return unconfigured("simulate_hedge"); },
    async draft_transfer() { return unconfigured("draft_transfer"); },
    async draft_swap() { return unconfigured("draft_swap"); },
    async draft_perp_order() { return unconfigured("draft_perp_order"); },
    async submitProposal() { return unconfigured("submit_proposal"); },
  };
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
