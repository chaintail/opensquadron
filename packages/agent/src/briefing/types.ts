/**
 * Types for the squadron briefing (PLAN section 3.7, screen S25).
 *
 * Pure browser-safe shapes shared by computation, rendering, and storage. Contract types come from
 * `@opensquadron/contracts` and `@opensquadron/contracts/agentic`.
 */
import type {
  Address,
  BRIEFING_BLOCKS,
  Briefing,
  BriefingLink,
  BriefingSummary,
  Exact,
  Finding,
  FindingVerdict,
  PerpPosition,
  PoolLiquidity,
  ProposalStatus,
  ProposalView,
  Reading,
  Source,
  SquadronSnapshot,
  U64,
  UnixMs,
  ValuedBalance,
} from "@opensquadron/contracts";
import type {
  AgentRunRecord,
  LlmProvider,
  Policy,
  PolicyEvaluation,
} from "@opensquadron/contracts/agentic";
import type { NamedLlmProvider } from "../llm/index.ts";
import type { MarketRead, PolicyExtras, TreasuryRead } from "../tools/index.ts";

/** The five briefing blocks in screen order (`BRIEFING_BLOCKS`). */
export type BriefingSectionId = (typeof BRIEFING_BLOCKS)[number];

/** Section titles from screen S25. */
export type BriefingSectionTitle = "NAV" | "Changes" | "Breaches" | "Pending" | "Agent";

/** Attribution metadata for market data providers. */
export interface BriefingAttribution {
  text: string;
  url: string;
}

/** Provenance and age attached to a single reading backing a briefing figure. */
export interface FigureProvenance {
  source: Source;
  observedAt: UnixMs;
  sourceAt?: UnixMs;
  /** Age of the reading in milliseconds relative to the briefing timestamp. */
  ageMs: number;
  stale: boolean;
  slot?: number;
  endpoint?: string;
  /** Formatted reading chip label, e.g. "Coingecko 12 s" or "Coingecko 6 min old". */
  label: string;
}

/** One computed figure in the briefing with its provenance, age, and link. */
export interface BriefingFigure {
  key: string;
  label: string;
  /** Exact decimal string when computable; null when a required source is missing. */
  value: Exact | null;
  /** Display string (formatted value or explicit missing indicator). */
  display: string;
  missing: boolean;
  missingReason?: string;
  sources: FigureProvenance[];
  /** Age of the oldest contributing reading in ms, or null when missing. */
  oldestAgeMs: number | null;
  stale: boolean;
  link?: BriefingLink;
}

/** A missing source or evaluation gap recorded instead of filling in a value. */
export interface BriefingGap {
  section: BriefingSectionId;
  source: string;
  reason: string;
}

/** Market prices and optional pool/attribution data accepted by `buildBriefing`. */
export interface BriefingMarketInput {
  /** Prices keyed by asset mint (`"SOL"` or base58 mint). */
  prices: Readonly<Record<string, Reading<Exact>>>;
  pools?: Readonly<Record<string, readonly PoolLiquidity[]>>;
  gaps?: readonly string[];
  observedAt?: UnixMs;
  attribution?: BriefingAttribution;
}

/** Proposal audit result from the auditor duty, mapped into a `checked` row in the Agent block. */
export interface BriefingAuditCheck {
  runId: string;
  multisig?: Address;
  at: UnixMs;
  transactionIndex: U64;
  findings?: readonly Finding[];
  verdict?: FindingVerdict;
}

/** Minimal proposal status snapshot kept in a briefing baseline for change detection. */
export interface BaselineProposalState {
  index: U64;
  status: ProposalStatus;
  stale: boolean;
}

/** Snapshot from the previous briefing used to compute exact deltas in NAV and Changes. */
export interface BriefingBaseline {
  at: UnixMs;
  navUsd?: Exact | null;
  prices?: Readonly<Record<string, Reading<Exact>>>;
  balances?: readonly ValuedBalance[];
  positions?: readonly PerpPosition[];
  proposals?: readonly BaselineProposalState[];
}

/** Inputs to compute and render a five-section briefing. */
export interface BriefingInput {
  multisig: Address;
  at: UnixMs;
  /** Optional deterministic id; derived from `at` when omitted. */
  id?: string;
  /** Scheduled agent run id that produced this briefing, if any. */
  runId?: string;
  /** Combined treasury read (`readTreasury`); individual fields below override it when set. */
  treasury?: TreasuryRead | null;
  snapshot?: SquadronSnapshot | null;
  balances?: readonly ValuedBalance[] | null;
  positions?: readonly PerpPosition[] | null;
  idleEquity?: TreasuryRead["idleEquity"];
  treasuryObservedAt?: UnixMs;
  /**
   * Market prices for held assets.
   * - Supply a `MarketRead` or `BriefingMarketInput` to value vault holdings from those readings.
   * - Pass `null` to explicitly mark the market price source as missing.
   * - Omit (`undefined`) to use readings already attached on `balances[].price`.
   */
  market?: MarketRead | BriefingMarketInput | null;
  /** Member-signed policy. `null` or `undefined` marks policy checks and runway as missing. */
  policy?: Policy | null;
  /** Optional explicit monthly spend USD override when policy is absent. */
  monthlySpendUsd?: Exact;
  /** Optional precomputed policy evaluations; computed from `policy` when omitted. */
  evaluations?: readonly PolicyEvaluation[] | null;
  policyExtras?: PolicyExtras;
  stableAssets?: readonly string[];
  /** Current on-chain proposals. `null` or `undefined` marks the Pending section as missing. */
  proposals?: readonly ProposalView[] | null;
  proposalsObservedAt?: UnixMs;
  /** Agent run records from the audit store. `null` or `undefined` marks the Agent section as missing. */
  runs?: readonly AgentRunRecord[] | null;
  /** Auditor duty checks since the previous briefing. */
  audits?: readonly BriefingAuditCheck[];
  /** Baseline from the previous briefing; `null` or `undefined` for the first briefing. */
  previous?: BriefingBaseline | null;
  /** Closed venue accounts known to have been liquidated since the previous briefing. */
  liquidatedAccounts?: readonly Address[];
  /** Freshness limit in milliseconds. Defaults to `DEFAULT_MAX_AGE_MS` (120000). */
  maxAgeMs?: number;
  /**
   * Optional planner/model interface for the summary sentence.
   * Off by default: ignored unless `useModelSummary` is explicitly `true`.
   */
  llm?: LlmProvider | NamedLlmProvider;
  /** Must be `true` to call `llm.write("briefing", facts)`. Defaults to `false` (deterministic template). */
  useModelSummary?: boolean;
}

/** Escaped, exact-decimal fact payload passed to `LlmProvider.write("briefing", facts)` in model mode. */
export interface BriefingSummaryFacts {
  multisig: Address;
  at: UnixMs;
  previousAt: UnixMs | null;
  navUsd: Exact | "missing";
  changeUsd: Exact | null | "missing";
  runwayMonths: Exact | null | "missing";
  priceSources: Source[];
  changesCount: number;
  breaches: { rule: string; current: Exact; limit: Exact; onChain: boolean }[] | "missing";
  pending: { transactionIndex: U64; status: "active" | "approved" }[] | "missing";
  agentRuns: { runId: string; status: string; transactionIndex?: U64; verdict?: FindingVerdict }[] | "missing";
  missingSources: string[];
}

/** One rendered row inside a briefing section. */
export interface RenderedBriefingRow {
  label: string;
  value: string;
  missing?: boolean;
  sources: FigureProvenance[];
  link?: BriefingLink;
}

/** One of the five rendered briefing sections. */
export interface RenderedBriefingSection {
  id: BriefingSectionId;
  title: BriefingSectionTitle;
  status: "ok" | "empty" | "missing";
  missingReasons: string[];
  rows: RenderedBriefingRow[];
  emptyText?: string;
  attribution?: BriefingAttribution;
}

/** Complete rendered briefing carrying all five sections, figure provenance, gaps, and contract payload. */
export interface RenderedBriefing {
  id: string;
  multisig: Address;
  at: UnixMs;
  previousAt: UnixMs | null;
  runId?: string;
  sections: readonly [
    RenderedBriefingSection,
    RenderedBriefingSection,
    RenderedBriefingSection,
    RenderedBriefingSection,
    RenderedBriefingSection,
  ];
  figures: BriefingFigure[];
  gaps: BriefingGap[];
  /** Schema-validated contract `Briefing` when NAV is computable; `null` when a required NAV source is missing. */
  briefing: Briefing | null;
  summary: BriefingSummary;
  attribution?: BriefingAttribution;
  /** Deterministic plain-text representation of the five sections, provenance, and summary. */
  text: string;
}

/** Briefing record persisted alongside its baseline so the next briefing can compute exact diffs. */
export interface StoredBriefing {
  briefing: Briefing;
  baseline: BriefingBaseline;
}

export interface ListBriefingsOptions {
  limit?: number;
  before?: string;
}

/** Append-only store of historical briefings per squadron. */
export interface BriefingStore {
  append(entry: StoredBriefing): Promise<void> | void;
  list(multisig: Address, options?: ListBriefingsOptions): Promise<StoredBriefing[]> | StoredBriefing[];
  latest(multisig: Address): Promise<StoredBriefing | null> | StoredBriefing | null;
  get(multisig: Address, id: string): Promise<StoredBriefing | null> | StoredBriefing | null;
}
