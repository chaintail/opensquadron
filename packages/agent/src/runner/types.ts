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
   * Optional lookup for an execute transaction signature of a tracked proposal index (AG-11).
   * Verified via `rpc.getSignatureStatuses` (and `secondaryRpc` when configured) before counting a
   * closed proposal account as executed.
   */
  executeSignature?: (index: U64) => Promise<Sig | null> | Sig | null;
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
