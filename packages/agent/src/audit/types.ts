/**
 * Pure types for the proposal auditor duty. Safe for browser bundles.
 *
 * The auditor only reads chain, market and token state and publishes `audit.verdict` notifications.
 * It holds no signing key and exposes no transaction-signing or send surface.
 */
import type {
  Address, Exact, Finding, FindingVerdict, Notification, PerpPosition, PerpsVenue, PoolLiquidity, ProposalView,
  PushPayload, Rpc, Severity, SimulationCheck, SquadronSnapshot, U64, UnixMs, ValuedBalance,
} from "@opensquadron/contracts";
import type { AgentRunRecord, Policy } from "@opensquadron/contracts/agentic";
import type {
  CmcTokenClient, CoinGeckoTokenSource, PriceReading, TokenCheckInputs, TokenCheckOptions,
} from "@opensquadron/intel";
import type { LoadProposalsOptions } from "@opensquadron/squads";
import type { IdleVenueEquity } from "@opensquadron/risk";
import type { AgentAuditStore } from "../runner/index.ts";

/** Capitalized product-voice verdict word included in every `audit.verdict` notification. */
export type AuditVerdictWord = "Pass" | "Review" | "Stop";

/** Read-only subset of `Rpc`: no `send` and no signing capability. */
export type AuditReadOnlyRpc = Pick<Rpc, "getAccount" | "getAccounts" | "getProgramAccounts" | "readVerified">
  & Partial<Pick<Rpc, "getLatestBlockhash" | "simulate">>;

/** Market data inputs used by `@opensquadron/intel` market checks. */
export interface AuditMarketSource {
  prices(mints: (Address | "SOL")[]): Promise<Record<string, PriceReading>>;
  pools(mint: Address): Promise<PoolLiquidity[]>;
}

/** Deterministic summary of a proposal's intelligence findings. */
export interface AuditSummary {
  verdict: FindingVerdict;
  verdictWord: AuditVerdictWord;
  severity: Severity;
  decidingFinding: Finding | null;
  decidingCheck: string;
  reason: string;
}

/** Contract-validated `audit.verdict` notification and push payload ready for SRV-05 delivery. */
export interface AuditNotification {
  type: "audit.verdict";
  multisig: Address;
  index: U64;
  eventId: string;
  verdict: FindingVerdict;
  verdictWord: AuditVerdictWord;
  severity: Severity;
  reason: string;
  notification: Notification;
  payload: PushPayload;
}

/** Structural subset of SRV-05 `NotificationStore` used for durable, transactional delivery enqueue. */
export interface AuditNotificationStoreLike {
  transaction<T>(run: () => T): T;
  enqueue(notification: Notification, payload: PushPayload, now: number): boolean;
}

/** Publishes one `audit.verdict` notification to signers; returns false if already deduplicated downstream. */
export type AuditNotifier = (delivery: AuditNotification) => Promise<boolean | void> | boolean | void;

/** Result of auditing one proposal. */
export interface AuditProposalResult {
  multisig: Address;
  index: U64;
  creator: Address;
  findings: Finding[];
  summary: AuditSummary;
  notification: AuditNotification;
  notified: boolean;
  record: AgentRunRecord;
  skipped: boolean;
}

/** Result of scanning a squadron for new unaudited proposals. */
export interface AuditScanResult {
  multisig: Address;
  inspected: number;
  audited: AuditProposalResult[];
  skippedIndexes: U64[];
  errors: { index?: U64; message: string }[];
}

/** One complete treasury read. The timestamp includes the oldest account and mark evidence. */
export interface AuditTreasury {
  balances: readonly ValuedBalance[];
  positions: readonly PerpPosition[];
  idleEquity?: readonly IdleVenueEquity[];
  observedAt: UnixMs;
}

/** Inputs to pure intelligence orchestration for one decoded proposal. */
export interface AuditIntelligenceInput {
  snapshot: SquadronSnapshot;
  proposal: ProposalView;
  history?: { value: ProposalView[]; source: "chain"; observedAt: UnixMs; slot?: number; stale: boolean; endpoint?: string };
  balances?: readonly ValuedBalance[];
  treasury?: AuditTreasury;
  clock?: () => UnixMs;
  rpc?: Pick<Rpc, "readVerified">;
  market?: AuditMarketSource;
  policy?: Policy | null;
  coingecko?: CoinGeckoTokenSource;
  coingeckoGate?: unknown;
  cmc?: CmcTokenClient;
  includePoolDetail?: boolean;
  tokenCheckOptions?: Omit<TokenCheckOptions, "now" | "maxAgeMs">;
  /** Optional pre-gathered token check inputs keyed by mint (used when running offline without RPC mint reads). */
  tokenInputs?: Readonly<Record<Address, TokenCheckInputs>>;
  /** Extra findings produced during proposal decoding (for example an undecodable batch proposal). */
  extraFindings?: readonly Finding[];
  now: UnixMs;
  maxAgeMs: number;
  scope?: SimulationCheck["scope"];
  toleranceBps?: number;
  maxPoolImpactBps?: number;
  maxProviderSpreadBps?: number;
  treasuryShareThresholdPct?: Exact;
}

/** Configuration for `ProposalAuditor` (`createProposalAuditor`). */
export interface ProposalAuditorOptions {
  multisig: Address;
  rpc: AuditReadOnlyRpc;
  store: AgentAuditStore;
  notify: AuditNotifier;
  webOrigin: string;
  /** Optional known agent keys for tagging `kind: "agent"` on snapshots (never holds private keys). */
  agentKeys?: readonly Address[];
  /** A complete treasury loader. A failure leaves the share unknown. */
  treasury?: (snapshot: SquadronSnapshot) => Promise<AuditTreasury>;
  /** Compatibility input for callers that know the treasury holds only vault assets. */
  balances?: (snapshot: SquadronSnapshot) => Promise<readonly ValuedBalance[] | undefined> | readonly ValuedBalance[] | undefined;
  /** Optional policy loader for provenance hash and market tolerances; auditing still runs when null. */
  policy?: () => Promise<Policy | null> | Policy | null;
  market?: AuditMarketSource;
  /** Optional venue adapters whose `.decode` decodes venue instructions inside vault proposals. */
  venues?: readonly Pick<PerpsVenue, "decode">[];
  coingecko?: CoinGeckoTokenSource;
  coingeckoGate?: unknown;
  cmc?: CmcTokenClient;
  includePoolDetail?: boolean;
  tokenCheckOptions?: Omit<TokenCheckOptions, "now" | "maxAgeMs">;
  /**
   * Optional pre-approval simulation: `true` runs unsigned `simulateInnerAsVault` when RPC supports it,
   * or supply a callback returning a `SimulationCheck`. Default `false`.
   */
  simulate?: boolean | ((proposal: ProposalView, snapshot: SquadronSnapshot) => Promise<SimulationCheck | undefined>);
  /** Optional fee payer address (distinct from vault) when `simulate: true`. Defaults to `proposal.creator`. */
  simulateFeePayer?: Address;
  loadProposals?: (rpc: AuditReadOnlyRpc, multisig: Address, options?: LoadProposalsOptions) => Promise<ProposalView[]>;
  loadSquadron?: (rpc: AuditReadOnlyRpc, multisig: Address) => Promise<SquadronSnapshot>;
  scope?: SimulationCheck["scope"];
  maxAgeMs?: number;
  historyLimit?: number;
  toleranceBps?: number;
  maxPoolImpactBps?: number;
  maxProviderSpreadBps?: number;
  treasuryShareThresholdPct?: Exact;
  isPaused?: () => Promise<boolean> | boolean;
  now?: () => UnixMs;
  generateRunId?: (index: U64, now: UnixMs) => string;
}

export interface AuditorStartOptions {
  intervalMs?: number;
  onScan?: (result: AuditScanResult) => void;
  onError?: (error: unknown) => void;
}
