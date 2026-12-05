/**
 * Pure types shared by the agent runner, audit store and host. Safe for browser bundles.
 */
import type {
  Address, MarketData, ProposalStatus, Rpc, Sig, SquadsBuilders, SquadronSnapshot, U64, UnixMs,
} from "@opensquadron/contracts";
import type {
  AGENT_TRIGGERS, AgentRunRecord, LlmProvider, Policy,
} from "@opensquadron/contracts/agentic";
import type { PolicySignature } from "@opensquadron/policy";
import type { NamedLlmProvider } from "../llm/index.ts";
import type { HedgeVenues, SwapPlanner, ToolsConfig, TreasurySource } from "../tools/index.ts";

export type BaseAgentTrigger = (typeof AGENT_TRIGGERS)[number];
export type AgentTrigger = BaseAgentTrigger | `${BaseAgentTrigger}:${string}`;

export type AgentPermissionRefusalCode =
  | "AGENT_NOT_MEMBER"
  | "AGENT_OVERPRIVILEGED"
  | "AGENT_MISSING_INITIATE"
  | "AGENT_SPENDING_LIMIT";

export type AgentPermissionCheck =
  | { ok: true; member: SquadronSnapshot["members"][number] }
  | { ok: false; code: AgentPermissionRefusalCode; detail: string };

/** Recorded to the append-only audit store before signing or sending a proposal. */
export interface ProposalAttempt {
  kind: "attempt";
  runId: string;
  multisig: Address;
  breachKey: string;
  optionId: string;
  transactionIndex: U64;
  policyHash: string;
  inputsHash: string;
  at: UnixMs;
  /** Last valid block height of the drafted create transaction (AG-14 expiry resolution). */
  lastValidBlockHeight?: number;
  /** Two-endpoint verified slot when the attempt was prepared (AG-14 slot plausibility check). */
  attemptSlot?: number;
  /** Create transaction signature if known when persisted (AG-14). */
  createSig?: Sig;
}

export type RunResolution =
  | "advised"
  | "proposed"
  | "refused-by-guard"
  | "failed-before-send"
  | "send-uncertain"
  | "error";

export interface RefusedOptionSummary {
  id: string;
  reason: string;
}

export interface ObservedProposalState {
  index: U64;
  status: ProposalStatus;
  stale: boolean;
  /** Confirmed execute transaction signature when execution was verified via `getSignatureStatuses`. */
  executeSig?: Sig;
}

export type AttemptResolutionOutcome =
  | "adopted"
  | "released-expired"
  | "released-failed"
  | "released-collision"
  | "released-aged-out";

/** Durable append-only settlement recorded for an earlier `attempt` or `send-uncertain` entry (AG-14). */
export interface AttemptResolution {
  runId: string;
  index: U64;
  breachKey: string;
  outcome: AttemptResolutionOutcome;
  /** Recorded create transaction signature used during resolution, if any. */
  createSig?: Sig;
  /** True when the entry was released by bounded age without definitive chain confirmation. */
  flagged?: boolean;
  /** Human-readable explanation of how the unresolved attempt was settled. */
  reason?: string;
  at: UnixMs;
}

/** Outcome of classifying a confirmed-closed proposal account for breach deduplication (AG-11, AG-13). */
export type ClosedProposalOutcome = "executed" | "stale" | "rejected";

/** Creation-boundary hint passed to `executeSignature` so paginated lookup stops at proposal creation (AG-23). */
export interface ExecuteSignatureLookupHint {
  /** Earliest slot where the proposal existed (from `attemptSlot`); lookup stops once history falls below this slot. */
  minSlot?: number;
  /** Recorded proposal creation signature, if known; lookup stops once reached. */
  untilSig?: Sig;
}

/** Input to `classifyClosedProposal` deciding executed vs dead-stale vs rejected for a closed account. */
export interface ClosedProposalDecisionInput {
  /** Last on-chain state observed for this proposal in the append-only audit store, if any. */
  observed?: ObservedProposalState;
  /**
   * Verified execute transaction signature for `(multisig, index)`, provided by the server/caller ONLY
   * after verifying that the transaction confirmed on both RPC endpoints (`err === null`, `confirmed` or
   * `finalized`) and executed Squads v4 `vault_transaction_execute` for `(multisig, index)`.
   *
   * Omit or pass `null` when no verified execute signature is available; the rule then falls back
   * strictly to `observed` and never infers execution from account absence or `approved` alone.
   */
  executeSig?: Sig | null;
}

/** Folded unresolved `attempt` or `send-uncertain` entry awaiting AG-14 reconciliation. */
export interface UnresolvedAttemptEntry {
  kind: "attempt" | "uncertain";
  runId: string;
  breachKey: string;
  index: U64;
  policyHash: string;
  at: UnixMs;
  createSig?: Sig;
  lastValidBlockHeight?: number;
  attemptSlot?: number;
  passedAfter: boolean;
}

/** Block height and context slot reported by one RPC endpoint (AG-14). */
export interface BlockHeightReading {
  blockHeight: number;
  slot: number;
}

/** Result of checking create-transaction block-height expiry with slot plausibility across two endpoints. */
export type BlockHeightExpiryResult =
  | { state: "expired"; minBlockHeight: number; minSlot: number }
  | { state: "not-expired"; minBlockHeight: number; minSlot: number }
  | { state: "implausible"; reason: string };

/** Completed run entry in the append-only audit store. */
export interface StoredRunEvent {
  kind: "run";
  record: AgentRunRecord;
  breachKey?: string;
  resolution: RunResolution;
  /** Options dropped because they would breach the signed policy, with their reasons. */
  refusedOptions?: RefusedOptionSummary[];
  /** On-chain statuses of tracked agent proposals observed during this run. */
  observedProposals?: ObservedProposalState[];
  /** Proposal indexes confirmed closed (absent via two-endpoint PDA read) during this run (AG-15). */
  closedProposals?: U64[];
  /** Create transaction signature recorded on `send-uncertain` runs for AG-14 resolution. */
  createSig?: Sig;
  /** Last valid block height of the create transaction on `send-uncertain` runs (AG-14). */
  lastValidBlockHeight?: number;
  /** Two-endpoint verified slot when the create transaction was prepared (AG-14). */
  attemptSlot?: number;
  /** Settlements recorded for earlier unresolved `attempt` / `send-uncertain` entries (AG-14). */
  attemptResolutions?: AttemptResolution[];
}

export type AuditEvent = ProposalAttempt | StoredRunEvent;

export interface AgentRunStats {
  lastRunId?: string;
  lastRunAt?: UnixMs;
  proposalsCreated: number;
}

export interface ListRunsOptions {
  limit?: number;
  before?: string;
}

/**
 * Append-only audit store read at start to reconstruct breach deduplication and daily proposal counts
 * across restarts. Existing entries are never mutated or deleted.
 */
export interface AgentAuditStore {
  appendAttempt(attempt: ProposalAttempt): Promise<void> | void;
  appendRun(event: StoredRunEvent): Promise<void> | void;
  readEvents(multisig: Address): Promise<AuditEvent[]> | AuditEvent[];
  listRuns(multisig: Address, options?: ListRunsOptions): Promise<AgentRunRecord[]> | AgentRunRecord[];
  getRun(multisig: Address, runId: string): Promise<AgentRunRecord | null> | AgentRunRecord | null;
  stats(multisig: Address): Promise<AgentRunStats> | AgentRunStats;
}

/** Minimal on-chain proposal state used to reconcile open vs terminal agent proposals. */
export interface ProposalChainState {
  index: U64;
  status: ProposalStatus;
  stale: boolean;
  creator: Address;
}

export type BreachBlockReason = "open-proposal" | "interrupted-attempt" | "rejected-episode";

export interface BreachBlock {
  breachKey: string;
  reason: BreachBlockReason;
  runId: string;
  index: U64;
}

export interface AgentRunnerNotification {
  type: "agent.proposal" | "policy.breach";
  multisig: Address;
  runId: string;
  index?: U64;
  reason: string;
  severity: "info" | "warn" | "danger";
  eventId: string;
}

export interface WatcherTriggerEvent {
  kind: "watcher.balance" | "watcher.position" | "watcher.proposal";
  multisig: Address;
  detail?: string;
}

export interface RunnerScheduleHandle {
  close(): Promise<void>;
}

export interface RunnerStartOptions {
  intervalMs?: number;
  onRun?: (record: AgentRunRecord | null) => void;
  onError?: (error: unknown) => void;
}

export interface RunnerHooks {
  /** Called right after the crash-safety attempt record is durably appended, before signing. */
  afterAttemptPersisted?: (attempt: ProposalAttempt) => Promise<void> | void;
  /** Called right after a proposal transaction is confirmed on chain, before the run record is appended. */
  afterProposalSent?: (sent: { index: U64; sig: Sig; runId: string }) => Promise<void> | void;
}

export interface AgentRunnerCommonOptions {
  multisig: Address;
  agentKey: Address;
  rpc: Rpc;
  source: TreasurySource;
  policy: () => Promise<Policy | null> | Policy | null;
  /**
   * Optional explanation returned when `policy()` returns `null` (no active policy), so the runner
   * records an `advised` run explaining why nothing was proposed instead of silently returning `null`
   * (AG-18). The runner never evaluates, sizes options against, or proposes under a pending policy.
   */
  noActivePolicyReason?: (snapshot: SquadronSnapshot) => Promise<string | null> | string | null;
  /**
   * Additional member signatures stored for `policy` (AG-2 threshold check when the squadron's
   * on-chain threshold is above 1).
   */
  policySignatures?: (policy: Policy) => Promise<readonly PolicySignature[]> | readonly PolicySignature[];
  coingecko: MarketData | undefined;
  swap?: SwapPlanner;
  hedge?: HedgeVenues | ((now: UnixMs) => HedgeVenues);
  llm?: LlmProvider | NamedLlmProvider;
  store: AgentAuditStore;
  builders?: Pick<SquadsBuilders, "createProposal">;
  /** Reads on-chain proposal states to distinguish open proposals from executed or stale ones. */
  proposals?: (snapshot: SquadronSnapshot) => Promise<ProposalChainState[]>;
  /**
   * Optional lookup for the execute transaction signature of a closed tracked proposal index (AG-11).
   *
   * Server caller contract:
   * - Called ONLY for tracked proposal indexes confirmed closed on chain (absent via two-endpoint PDA read)
   *   that were not already observed `rejected`, `cancelled`, or `executed`.
   * - The server MUST return a signature ONLY when it has verified that the transaction contains a
   *   Squads v4 `vault_transaction_execute` instruction for `(multisig, index)` — matching `multisig`,
   *   `proposalPda(multisig, index)`, and `transactionPda(multisig, index)` — and succeeded (`err === null`).
   * - Never return a signature for `proposal_cancel`, `proposal_reject`, or `vault_transaction_accounts_close`.
   * - Return `null` when no verified execute transaction is found.
   * - `AgentRunner` independently verifies the returned signature's confirmation status (`err === null`,
   *   `confirmed`/`finalized`) on `rpc` (and on `secondaryRpc` with matching slot when configured). When
   *   omitted or returning `null`, the runner falls back strictly to the append-only audit store's last
   *   observed state (`observedProposals`) and never treats absence or `approved` alone as executed (AG-13).
   */
  executeSignature?: (index: U64, hint?: ExecuteSignatureLookupHint) => Promise<Sig | null> | Sig | null;
  /**
   * Optional reader for an endpoint's current block height and context slot (AG-14).
   * Defaults to deriving `{ blockHeight: latest.lastValidBlockHeight - 150, slot: latest.slot }`
   * from `rpc.getLatestBlockhash({ commitment: "confirmed" })`.
   */
  getBlockHeight?: (endpointRpc: Rpc) => Promise<BlockHeightReading>;
  /**
   * Bounded age in milliseconds after which an unresolved `attempt` or `send-uncertain` entry whose
   * status remains unknown is released and flagged in the run record (AG-14).
   * Defaults to `DEFAULT_MAX_UNRESOLVED_ATTEMPT_AGE_MS` (900_000 ms = 15 minutes).
   */
  maxUnresolvedAttemptAgeMs?: number;
  /**
   * Minimum interval in milliseconds between automated watcher-triggered runs for this squadron (AG-20).
   * Explicit `runNow` and scheduled ticks bypass this throttle; overlapping triggers always coalesce to
   * at most one in flight and one queued. Defaults to `DEFAULT_MIN_WATCHER_RUN_INTERVAL_MS` (5_000 ms).
   */
  minRunIntervalMs?: number;
  isPaused?: () => Promise<boolean> | boolean;
  toolsConfig?: ToolsConfig;
  onNotify?: (event: AgentRunnerNotification) => Promise<void> | void;
  now?: () => UnixMs;
  generateRunId?: (now: UnixMs) => string;
  confirmTimeoutMs?: number;
  confirmPollMs?: number;
  /** When true (default), cross-check agent member permissions via `rpc.readVerified([multisig])`. */
  verifyPermissionsOnChain?: boolean;
  /** Optional secondary RPC used to cross-check spending-limit discovery across both endpoints. */
  secondaryRpc?: Rpc;
  hooks?: RunnerHooks;
}
