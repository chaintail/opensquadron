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

/** Per-PDA pagination cursor for an unfinished closed-proposal history scan (AG-24). */
export interface ExecuteLookupAddressCursor {
  /** Oldest signature already scanned on the primary RPC endpoint (`before` cursor for the next run). */
  primaryBefore?: Sig;
  /** Oldest signature already scanned on the secondary RPC endpoint (`before` cursor for the next run). */
  secondaryBefore?: Sig;
  /** True once the primary endpoint reached proposal creation (`untilSig`/`minSlot`) or end of history. */
  primaryDone: boolean;
  /** True once the secondary endpoint reached proposal creation (`untilSig`/`minSlot`) or end of history. */
  secondaryDone: boolean;
}

/** Append-only incremental lookup progress stored for an undecided closed proposal (AG-24, AG-27). */
export interface ExecuteLookupCursor {
  index: U64;
  proposal: ExecuteLookupAddressCursor;
  transaction: ExecuteLookupAddressCursor;
  /** True if a verified `proposal_reject` instruction was observed in already-scanned pages. */
  sawReject?: boolean;
  /** True if a verified `proposal_cancel` or `proposal_cancel_v2` instruction was observed in already-scanned pages. */
  sawCancel?: boolean;
  /** Cumulative count of signatures scanned across runs for this proposal. */
  scannedSignatures?: number;
  /** Count of undecided lookup attempts (transient read failure or inconclusive scan) recorded for this proposal (AG-27). */
  undecidedAttempts?: number;
  /** True once this undecided proposal has been reported to members after reaching the retry count (AG-27). */
  reported?: boolean;
  /** Reason from the most recent undecided lookup attempt (AG-27). */
  lastReason?: string;
}

/** Descriptor of the budget tier that rejected a `tryConsume` call (AG-26). */
export interface ExhaustedBudgetInfo {
  scope: "run" | "window";
  maxCalls: number;
  usedCalls: number;
  nextWindowAt?: UnixMs;
}

/** Shared bounded RPC call budget passed across all lookups (or operations) within one run (AG-24, AG-26). */
export interface ExecuteLookupRunBudget {
  readonly maxCalls: number;
  usedCalls: number;
  remaining(): number;
  tryConsume(calls?: number): boolean;
  /** Budget scope: `"window"` for a per-squadron windowed share, `"run"` for a single run (AG-26). */
  readonly scope?: "run" | "window";
  /** Unix ms timestamp when a windowed share resets to the next window (AG-26). */
  resetAt?(): UnixMs;
  /** Details of which budget tier denied the most recent `tryConsume` call (AG-26). */
  lastExhausted?(): ExhaustedBudgetInfo | null;
}

/** Structured outcome returned by a verified closed-proposal history lookup (AG-11, AG-24, AG-27). */
export type ExecuteSignatureLookupOutcome =
  | { status: "executed"; executeSig: Sig; callsUsed?: number; signaturesScanned?: number }
  | { status: "rejected"; callsUsed?: number; signaturesScanned?: number }
  | { status: "cancelled"; callsUsed?: number; signaturesScanned?: number }
  | { status: "not-found"; callsUsed?: number; signaturesScanned?: number }
  | {
      status: "unfinished";
      cursor: ExecuteLookupCursor;
      reason: string;
      /** True when a transient read/verification failure prevented positively deciding a candidate (AG-27). */
      transientError?: boolean;
      callsUsed?: number;
      signaturesScanned?: number;
    };

/** Creation-boundary and incremental-resume hints passed to `executeSignature` (AG-11, AG-23, AG-24). */
export interface ExecuteSignatureLookupHint {
  /** Earliest slot where the proposal existed (from `attemptSlot`); lookup stops once history falls below this slot. */
  minSlot?: number;
  /** Recorded proposal creation signature, if known; lookup stops once reached. */
  untilSig?: Sig;
  /** Persisted cursor from an earlier unfinished run so this run continues without rescanning (AG-24). */
  cursor?: ExecuteLookupCursor;
  /** Shared per-run RPC call budget for closed-proposal lookups (AG-24). */
  budget?: ExecuteLookupRunBudget;
  /** Per-proposal signature scan bound for this run (AG-24). */
  maxSignatures?: number;
  /** Run-deadline abort signal so in-flight RPC calls abort immediately (AG-24). */
  signal?: AbortSignal;
  /** Verified Execute-capable members when `!isStale` (membership guaranteed unchanged since creation, AG-24). */
  executeSigners?: readonly Address[];
  /** Verified Vote-capable members when `!isStale` (membership guaranteed unchanged since creation, AG-24). */
  voteSigners?: readonly Address[];
  /** True when two-endpoint multisig state proves `index <= staleTransactionIndex` (AG-11). */
  isStale?: boolean;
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
  /** True when two-endpoint multisig state proves `index <= staleTransactionIndex` (AG-11). */
  isStale?: boolean;
  /** True when a closed-proposal lookup hit its RPC budget or errored and remains unfinished (AG-24). */
  lookupUnfinished?: boolean;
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
  /** Incremental scan cursors persisted for undecided closed proposals whose lookup did not finish (AG-24). */
  executeLookupCursors?: ExecuteLookupCursor[];
  /** Closed proposal indexes whose lookup stopped on budget or transient RPC error in this run (AG-24). */
  unfinishedLookups?: U64[];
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

export type BreachBlockReason = "open-proposal" | "interrupted-attempt" | "lookup-unfinished" | "rejected-episode";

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
  /** Extra vaults named for monitoring never extend the independently verified proposal scope. */
  readVaultIndexes?: readonly number[];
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
  market: Pick<MarketData, "prices" | "pools"> | undefined;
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
  executeSignature?: (
    index: U64,
    hint?: ExecuteSignatureLookupHint,
  ) => Promise<Sig | null | ExecuteSignatureLookupOutcome> | Sig | null | ExecuteSignatureLookupOutcome;
  /**
   * Wall-clock deadline (ms) for one agent run; on timeout, in-flight RPC calls abort, the slot is
   * released and a timeout error run record is appended (AG-24). Defaults to `DEFAULT_RUN_DEADLINE_MS` (30_000 ms).
   */
  runDeadlineMs?: number;
  /**
   * Maximum total RPC calls permitted across a single run (AG-24). Defaults to `DEFAULT_RUN_RPC_BUDGET` (120).
   */
  runRpcCallBudget?: number;
  /**
   * Maximum RPC calls permitted for all closed-proposal history lookups combined within one run (AG-24).
   * Defaults to `DEFAULT_LOOKUP_RUN_RPC_BUDGET` (60).
   */
  lookupRpcCallBudget?: number;
  /**
   * Maximum signatures scanned per undecided closed proposal in a single run (AG-24).
   * Defaults to `DEFAULT_LOOKUP_MAX_SIGNATURES_PER_PROPOSAL` (50).
   */
  lookupMaxSignaturesPerProposal?: number;
  /**
   * Number of undecided execute-lookup attempts (transient failure or inconclusive scan) before
   * reporting to members and pausing background retries (AG-27). Defaults to `DEFAULT_UNDECIDED_EXECUTE_MAX_RETRIES` (5).
   */
  undecidedExecuteMaxRetries?: number;
  /**
   * Optional shared host-wide RPC budget checked alongside the per-run budget so background agent runs
   * cannot exhaust shared RPC quota needed by interactive member pause (AG-24).
   */
  hostRpcBudget?: ExecuteLookupRunBudget;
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
  /** Check whether the trigger is still allowed at startup, before signing and before sending. */
  isPaused?: (trigger: AgentTrigger) => Promise<boolean> | boolean;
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
