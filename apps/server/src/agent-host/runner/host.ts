/**
 * Server agent host (PLAN section 3.4 `agent-host` and section 3.7):
 *
 * Composes `AgentKeyService`, `AgentHostStore` (append-only SQLite audit log + versioned policies +
 * profiles), `AgentRunner`, `ProposalAuditor` (AGT-05), `runBriefingDuty` + `FileBriefingStore`
 * (AGT-06), schedule loop, watcher event triggers and signer notifications.
 * Construction starts no timers and makes no network calls.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { z } from "zod";
import { AddressSchema, BriefingSchema, SHA256_HEX_PATTERN, SigSchema, U64Schema, UnixMsSchema } from "@opensquadron/contracts";
import type {
  Address, Briefing, FindingVerdict, MarketData, PerpsVenue, PreparedTx, ProposalView, PushType,
  Rpc, RpcClient, Severity, Sig, SignIntent, SquadsBuilders, SquadronSnapshot, U64, UnixMs,
  ValuedBalance, VerifyOptions,
} from "@opensquadron/contracts";
import {
  AgentCreatedSchema, AgentRunRecordSchema, AgentViewSchema, PolicySchema,
} from "@opensquadron/contracts/agentic";
import type {
  AgentCreateRequest, AgentCreated, AgentDuty, AgentPatch, AgentRunRecord, LlmProviderId, Policy,
} from "@opensquadron/contracts/agentic";
import { describePush } from "@opensquadron/decode";
import type { CmcTokenClient, CoinGeckoTokenSource } from "@opensquadron/intel";
import type { CompositeMarket } from "@opensquadron/market";
import {
  DEFAULT_LOOKUP_MAX_SIGNATURES_PER_PROPOSAL,
  DEFAULT_LOOKUP_RUN_RPC_BUDGET,
  DEFAULT_RUN_DEADLINE_MS,
  DEFAULT_RUN_RPC_BUDGET,
  DEFAULT_UNDECIDED_EXECUTE_MAX_RETRIES,
  MAX_LOOKUP_MAX_SIGNATURES_PER_PROPOSAL,
  MAX_LOOKUP_RUN_RPC_BUDGET,
  MAX_RUN_DEADLINE_MS,
  MAX_RUN_RPC_BUDGET,
  MAX_UNDECIDED_EXECUTE_MAX_RETRIES,
  MIN_LOOKUP_MAX_SIGNATURES_PER_PROPOSAL,
  MIN_LOOKUP_RUN_RPC_BUDGET,
  MIN_RUN_DEADLINE_MS,
  MIN_RUN_RPC_BUDGET,
  MIN_UNDECIDED_EXECUTE_MAX_RETRIES,
  RunRpcBudgetError,
  RunTimeoutError,
  createRuleProvider,
  readTreasury,
  parseAuditProposalKey,
  parseAuditRunId,
  validateWebOrigin,
} from "@opensquadron/agent";
import type {
  AgentRunnerNotification, AuditMarketSource, AuditNotificationStoreLike, AuditNotifier,
  AuditReadOnlyRpc, AuditScanResult, BriefingAuditCheck, BriefingStore, ExecuteLookupRunBudget,
  ExecuteSignatureLookupHint, ExecuteSignatureLookupOutcome, ExhaustedBudgetInfo, ListBriefingsOptions,
  ListRunsOptions, NamedLlmProvider, ProposalAuditorOptions, ProposalChainState, RenderedBriefing,
  RunnerHooks, RunnerScheduleHandle, SwapPlanner, ToolsConfig, TreasurySource, WatcherTriggerEvent,
} from "@opensquadron/agent";
import {
  AgentRunner,
  DEFAULT_SCHEDULE_INTERVAL_MS,
  MAX_WATCHER_AUDIT_HINTS,
  FileBriefingStore,
  MemoryBriefingStore,
  ProposalAuditor,
  computeInputsHash,
  createAgentRunner,
  createProposalAuditor,
  createStoreNotificationPublisher,
  isAgentPermissionError,
  makeRunId,
  runBriefingDuty,
  verifyOnChainAgentPermissions,
  watcherProposalIndex,
} from "@opensquadron/agent/server";
import type { DraftStepSigner, GuardedSignature } from "@opensquadron/agent/server";
import { canReplacePendingPolicy, checkPolicy, checkPolicyThreshold } from "@opensquadron/policy";
import type { PolicySignature } from "@opensquadron/policy";
import { loadProposalHistory, loadSquadron, squadronSnapshot } from "@opensquadron/squads";
import { HttpError } from "../../core/errors.ts";
import { validateAgentSquadrons } from "../../core/config.ts";
import type { CoreServices } from "../../core/app.ts";
import { isAgentKeyError } from "../keys/index.ts";
import type { AgentKeyInfo, AgentKeyIssued } from "../keys/index.ts";
import type { VerifiedExecuteSignatureLookup } from "./execute-signature.ts";
import {
  AgentHostStore, DEFAULT_AGENT_DUTIES, DEFAULT_AGENT_LABEL,
} from "./store.ts";
import {
  createAgentTreasurySource, createConfiguredPerpsVenues, createConfiguredSwapPlanner,
} from "./treasury.ts";

const Sha256HexSchema = z.string().regex(new RegExp(SHA256_HEX_PATTERN));

/** HTTP status code for unlisted squadrons (consistent with `NOT_FOUND` / `AGENT_NOT_FOUND`, reveals nothing). */
export const AGENT_NOT_OFFERED_STATUS = 404;
/** Typed ApiError code returned when the server does not offer the hosted agent for a squadron. */
export const AGENT_NOT_OFFERED_CODE = "AGENT_NOT_OFFERED";
/** Typed ApiError message returned when the server does not offer the hosted agent for a squadron. */
export const AGENT_NOT_OFFERED_MESSAGE = "The hosted agent is not offered for this squadron on this server.";

/** Creates the typed `AGENT_NOT_OFFERED` error without revealing whether the squadron exists. */
export function agentNotOfferedError(): HttpError {
  return new HttpError(AGENT_NOT_OFFERED_STATUS, AGENT_NOT_OFFERED_CODE, AGENT_NOT_OFFERED_MESSAGE);
}

/** Default interval between scheduled briefings (24 hours, daily morning brief). */
export const DEFAULT_BRIEFING_INTERVAL_MS = 86_400_000;
/** Default minimum interval (5 s) between automated runner runs per squadron (AG-20). */
export const DEFAULT_MIN_RUN_INTERVAL_MS = 5_000;
/** Default minimum interval (5 s) between automated proposal-auditor scans per squadron (AG-20). */
export const DEFAULT_MIN_AUDIT_INTERVAL_MS = 5_000;
/** Default global concurrency cap for agent runner executions across all squadrons (AG-20). */
export const DEFAULT_MAX_CONCURRENT_RUNS = 4;
/** Default global concurrency cap for proposal-auditor scans across all squadrons (AG-20). */
export const DEFAULT_MAX_CONCURRENT_AUDITS = 4;
/** Default wall-clock deadline (20 s) for one proposal-auditor scan (AG-24). */
export const DEFAULT_AUDIT_DEADLINE_MS = 20_000;
/** Default process-wide RPC call pool divided across operator-listed squadrons per window (AG-24, AG-26). */
export const DEFAULT_AGENT_HOST_RPC_BUDGET_PER_WINDOW = 600;
/** Default guaranteed minimum RPC calls per listed squadron per window (1 full run budget, AG-26). */
export const DEFAULT_MIN_SQUADRON_RPC_SHARE_PER_WINDOW = DEFAULT_RUN_RPC_BUDGET;
/** Default window duration (60 s) for the per-squadron agent RPC call share (AG-24, AG-26). */
export const DEFAULT_AGENT_HOST_RPC_WINDOW_MS = 60_000;
/** Default per-squadron time bound (15 s) inside `pollAll` so one slow squadron cannot stall others (AG-20). */
export const DEFAULT_POLL_SQUADRON_TIMEOUT_MS = 15_000;
/** Default worker concurrency inside `pollAll` for fair parallel polling across squadrons (AG-20). */
export const DEFAULT_POLL_CONCURRENCY = 4;
const MAX_MIN_INTERVAL_MS = 3_600_000;
const MAX_CONCURRENCY_CEILING = 64;
const MIN_POLL_SQUADRON_TIMEOUT_MS = 25;
const MAX_POLL_SQUADRON_TIMEOUT_MS = 300_000;
const MIN_AUDIT_DEADLINE_MS = 50;
const MAX_AUDIT_DEADLINE_MS = 300_000;
const MIN_HOST_RPC_BUDGET = 10;
const MAX_HOST_RPC_BUDGET = 50_000;
const MIN_HOST_RPC_WINDOW_MS = 1_000;
const MAX_HOST_RPC_WINDOW_MS = 3_600_000;
const NO_ACTIVE_POLICY_HASH = "0".repeat(64);
/** Pattern accepted for briefing ids in briefing read routes. */
export const BRIEFING_ID_PATTERN = "^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$";

/** Local server route schemas for briefing read routes (AGT-06; contracts package is frozen). */
export const BriefingResponseSchema = BriefingSchema;
export type BriefingResponse = Briefing;
export const BriefingListResponseSchema = BriefingSchema.array();
export type BriefingListResponse = Briefing[];
export const BriefingListQuerySchema = z.strictObject({
  limit: z.int().min(1).max(100).optional(),
  before: z.string().regex(new RegExp(BRIEFING_ID_PATTERN)).optional(),
});
export type BriefingListQuery = z.infer<typeof BriefingListQuerySchema>;

/** Local server route request body for `POST /v1/squadrons/:multisig/policy/signatures` (AG-2). */
export const PolicySignatureSubmissionSchema = z.strictObject({
  hash: Sha256HexSchema,
  signedBy: AddressSchema,
  sig: SigSchema,
});
export type PolicySignatureSubmission = z.infer<typeof PolicySignatureSubmissionSchema>;

export const PolicyCoSignatureSchema = z.strictObject({
  signedBy: AddressSchema,
  sig: SigSchema,
});
export const PolicyCoSignaturesSchema = z.array(PolicyCoSignatureSchema);

export const PolicyApprovalReadySchema = z.strictObject({
  state: z.literal("approved"),
  policyHash: Sha256HexSchema,
  version: z.int().min(1),
  threshold: z.int().min(1),
  validSignatures: z.int().min(1),
  remainingSignatures: z.literal(0),
  signers: z.array(AddressSchema),
  message: z.string().min(1),
});

export const PolicyApprovalWaitingSchema = z.strictObject({
  state: z.literal("waitingForSignatures"),
  policyHash: Sha256HexSchema,
  version: z.int().min(1),
  threshold: z.int().min(2),
  validSignatures: z.int().min(1),
  remainingSignatures: z.int().min(1),
  signers: z.array(AddressSchema),
  message: z.string().min(1),
});

/** Local server response body for `POST /v1/squadrons/:multisig/policy/signatures` (AG-2). */
export const PolicyApprovalResponseSchema = z.discriminatedUnion("state", [
  PolicyApprovalReadySchema,
  PolicyApprovalWaitingSchema,
]);
export type PolicyApprovalResponse = z.infer<typeof PolicyApprovalResponseSchema>;

/** Typed pending-policy signature status for the single pending proposal slot per squadron (AG-16). */
export const PendingPolicyApprovalSchema = z.strictObject({
  state: z.literal("waitingForSignatures"),
  policyHash: Sha256HexSchema,
  version: z.int().min(1),
  signedBy: AddressSchema,
  threshold: z.int().min(2),
  validSignatures: z.int().min(1),
  remainingSignatures: z.int().min(1),
  signers: z.array(AddressSchema),
  storedAt: UnixMsSchema,
  expiresAt: UnixMsSchema,
  message: z.string().min(1),
});
export type PendingPolicyApproval = z.infer<typeof PendingPolicyApprovalSchema>;

export const PendingPolicyUnverifiedSchema = z.strictObject({
  state: z.literal("unverified"),
  policyHash: Sha256HexSchema,
  version: z.int().min(1),
  signedBy: AddressSchema,
  storedAt: UnixMsSchema,
  expiresAt: UnixMsSchema,
  message: z.string().min(1),
});

/** Local server response body for `GET /v1/squadrons/:multisig/policy/pending` (AG-16). */
export const PendingPolicyStateResponseSchema = z.strictObject({
  policy: PolicySchema,
  approval: z.discriminatedUnion("state", [
    PendingPolicyApprovalSchema,
    PendingPolicyUnverifiedSchema,
  ]),
});
export type PendingPolicyStateResponse = z.infer<typeof PendingPolicyStateResponseSchema>;

/** Compact summary reporting both active and pending policy versions and needed signatures (AG-16). */
export const AgentPolicySummarySchema = z.strictObject({
  activeVersion: z.int().min(1).nullable(),
  activePolicyHash: Sha256HexSchema.nullable(),
  pendingVersion: z.int().min(1).nullable(),
  pendingPolicyHash: Sha256HexSchema.nullable(),
  pendingRemainingSignatures: z.int().min(0).nullable(),
  pendingValidSignatures: z.int().min(0).nullable(),
  pendingThreshold: z.int().min(1).nullable(),
  pendingMessage: z.string().min(1).nullable(),
});
export type AgentPolicySummary = z.infer<typeof AgentPolicySummarySchema>;

/** Typed policy signature status attached to `GET`/`PATCH /v1/squadrons/:multisig/agent` (AG-2). */
export const AgentPolicyApprovalSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("noPolicy") }),
  PolicyApprovalReadySchema,
  PolicyApprovalWaitingSchema,
  z.strictObject({
    state: z.literal("invalid"),
    policyHash: Sha256HexSchema,
    version: z.int().min(1),
    code: z.string().min(1),
    message: z.string().min(1),
  }),
  z.strictObject({
    state: z.literal("unverified"),
    policyHash: Sha256HexSchema,
    version: z.int().min(1),
    message: z.string().min(1),
  }),
]);
export type AgentPolicyApproval = z.infer<typeof AgentPolicyApprovalSchema>;

/** Local extension of frozen `AgentView` carrying typed active & pending policy threshold status. */
export const AgentStateViewSchema = AgentViewSchema.extend({
  policyApproval: AgentPolicyApprovalSchema.optional(),
  pendingPolicyApproval: PendingPolicyApprovalSchema.nullable().optional(),
  policySummary: AgentPolicySummarySchema.optional(),
  runReceipt: z.strictObject({
    state: z.literal("recorded"),
    runId: AgentRunRecordSchema.shape.runId,
    at: UnixMsSchema,
    statusRead: z.enum(["before", "after"]),
  }).optional(),
});
export type AgentStateView = z.infer<typeof AgentStateViewSchema>;

/** Subset of `AgentKeyService` the host needs; keeps key sealing isolated in `agent-host/keys`. */
export interface AgentKeyServiceLike {
  create(multisig: Address): AgentKeyIssued;
  get(multisig: Address): AgentKeyInfo | null;
  list(): AgentKeyInfo[];
  pause(multisig: Address): AgentKeyInfo;
  resume(multisig: Address): AgentKeyInfo;
  setPaused(multisig: Address, paused: boolean): AgentKeyInfo;
  signProposal(
    multisig: Address,
    prepared: PreparedTx,
    intent: SignIntent,
    options?: VerifyOptions,
  ): Promise<GuardedSignature>;
}

export type AgentNotificationPublisher = (input: {
  type: PushType;
  multisig: Address;
  index?: U64;
  eventId: string;
  severity?: Severity;
  body?: string;
}) => boolean | void | Promise<boolean | void>;

export interface AgentHostPollResult {
  squadrons: number;
  proposed: number;
  advised: number;
  errors: Address[];
}

export type AuditCoinGeckoSource =
  | CoinGeckoTokenSource
  | (() => Promise<CoinGeckoTokenSource | undefined>);

export interface AgentHostOptions {
  rpc: RpcClient;
  /** Optional secondary RPC used to cross-check spending-limit discovery across both endpoints. */
  secondaryRpc?: Rpc;
  /** Optional read-only RPC used by the proposal auditor (defaults to `rpc`). */
  auditRpc?: AuditReadOnlyRpc;
  keys: AgentKeyServiceLike | null;
  store?: AgentHostStore;
  source?: TreasurySource;
  /** Additional observed vaults. This does not authorize new proposal sources. */
  readVaultIndexes?: readonly number[];
  coingecko?: MarketData;
  /** Composite or single market source passed to the proposal auditor and briefing fallback. */
  market?: AuditMarketSource | CompositeMarket;
  /** CoinGecko on-chain token source for the proposal auditor (sync adapter or lazy resolver). */
  auditCoingecko?: AuditCoinGeckoSource;
  /** Parsed G-M2 gate result passed to the proposal auditor. */
  coingeckoGate?: unknown;
  /** CoinMarketCap token client passed to the proposal auditor. */
  cmc?: CmcTokenClient;
  /** HTTPS web origin used for `audit.verdict` notification links (defaults to `core.config.siwsOrigin`). */
  webOrigin?: string;
  /** Explicit `AuditNotifier` (e.g. `runtime.auditPublisher`). */
  auditNotify?: AuditNotifier;
  /** Structural `NotificationStore` adapted via `createStoreNotificationPublisher(store, now)`. */
  auditNotificationStore?: AuditNotificationStoreLike;
  /** Optional auditor loader overrides (used by offline tests). */
  auditLoadProposals?: ProposalAuditorOptions["loadProposals"];
  auditLoadSquadron?: ProposalAuditorOptions["loadSquadron"];
  auditTokenCheckOptions?: ProposalAuditorOptions["tokenCheckOptions"];
  auditSimulate?: ProposalAuditorOptions["simulate"];
  /** Briefing store (defaults to `FileBriefingStore` alongside SQLite, or `MemoryBriefingStore` for `:memory:`). */
  briefingStore?: BriefingStore;
  /** Directory for `FileBriefingStore` when `briefingStore` is not supplied directly. */
  briefingsDir?: string;
  /** Minimum interval between scheduled briefings per squadron in milliseconds (default 24 h). */
  briefingIntervalMs?: number;
  /** Optional briefing projection. Return null unless all open decisions and recent activity are available. */
  briefingProposals?: (multisig: Address, snapshot: SquadronSnapshot | null) => Promise<ProposalView[] | null> | ProposalView[] | null;
  /** Optional discovery callbacks for squadrons subscribed to `audit.verdict` without an agent key. */
  auditSquadrons?: () => Address[];
  hasAuditSubscriber?: (multisig: Address) => boolean;
  swap?: SwapPlanner;
  venues?: readonly PerpsVenue[];
  llm?: NamedLlmProvider;
  builders?: Pick<SquadsBuilders, "createProposal">;
  proposals?: (snapshot: SquadronSnapshot) => Promise<ProposalChainState[]>;
  executeSignature?:
    | VerifiedExecuteSignatureLookup
    | ((
        multisig: Address,
        index: U64,
        hint?: ExecuteSignatureLookupHint,
      ) => Promise<Sig | null | ExecuteSignatureLookupOutcome> | Sig | null | ExecuteSignatureLookupOutcome);
  maxPolicyWritesPerMemberPerDay?: number;
  maxPolicyWritesPerSessionPerDay?: number;
  maxPolicyWritesPerSquadronPerDay?: number;
  maxPolicySignatureWritesPerMemberPerDay?: number;
  maxPolicySignatureWritesPerSessionPerDay?: number;
  maxPolicySignatureWritesPerSquadronPerDay?: number;
  pendingPolicyTtlMs?: number;
  /** Minimum interval (ms) between automated watch runs per squadron (AG-20). Default 5_000. */
  minRunIntervalMs?: number;
  /** Minimum interval (ms) between automated audit scans per squadron (AG-20). Default 5_000. */
  minAuditIntervalMs?: number;
  /** Global concurrency cap for runner executions across squadrons (AG-20). Default 4. */
  maxConcurrentRuns?: number;
  /** Global concurrency cap for audit scans across squadrons (AG-20). Default 4. */
  maxConcurrentAudits?: number;
  /** Wall-clock deadline (ms) for one agent run; aborts RPC calls, releases slot, records timeout (AG-24). Default 30_000. */
  runDeadlineMs?: number;
  /** Wall-clock deadline (ms) for one audit scan; aborts RPC calls, releases slot, records timeout (AG-24). Default 20_000. */
  auditDeadlineMs?: number;
  /** Total RPC call budget per agent run (AG-24). Default 120. */
  runRpcCallBudget?: number;
  /** Shared RPC call budget per run for all closed-proposal history lookups (AG-24). Default 60. */
  lookupRpcCallBudget?: number;
  /** Per-proposal signature scan bound per run (AG-24). Default 50 (25 per PDA). */
  lookupMaxSignaturesPerProposal?: number;
  /** Operator-configured allowlist of multisig addresses served by this agent host (`AGENT_SQUADRONS`). Defaults to `core.config.agentSquadrons` (empty = serves none). */
  allowedSquadrons?: readonly Address[];
  /** Process-wide RPC call pool divided across listed squadrons per window (AG-24, AG-26). Default 600. */
  hostRpcCallBudgetPerWindow?: number;
  /** Guaranteed minimum RPC call share per listed squadron per window (AG-26). Default `min(120, runRpcCallBudget, hostRpcCallBudgetPerWindow)`. */
  minSquadronRpcSharePerWindow?: number;
  /** Window duration (ms) for per-squadron RPC shares (AG-24, AG-26). Default 60_000. */
  hostRpcBudgetWindowMs?: number;
  /** Retry attempts for an undecided closed-proposal execute lookup before reporting to members (AG-27). Default 5. */
  undecidedExecuteMaxRetries?: number;
  /** Per-squadron time bound (ms) inside `pollAll` so a slow squadron cannot stall others (AG-20). Default 15_000. */
  pollSquadronTimeoutMs?: number;
  /** Concurrent workers in `pollAll` (AG-20). Default 4. */
  pollConcurrency?: number;
  toolsConfig?: ToolsConfig;
  publishNotification?: AgentNotificationPublisher;
  now?: () => UnixMs;
  generateRunId?: (now: UnixMs) => string;
  confirmTimeoutMs?: number;
  confirmPollMs?: number;
  verifyPermissionsOnChain?: boolean;
  hooks?: RunnerHooks;
}

function viewProvider(llm: NamedLlmProvider): { mode: "rule" | "model"; provider: LlmProviderId; model?: string } {
  if (llm.providerId === "none") return { mode: "rule", provider: "none" };
  const provider: LlmProviderId = llm.providerId === "anthropic" ? "anthropic" : "openai-compatible";
  return { mode: "model", provider, ...(llm.model ? { model: llm.model } : {}) };
}

function runUncertain(): HttpError {
  return new HttpError(503, "AGENT_RUN_UNCERTAIN", "The run could not be confirmed. Check the run history before trying again.");
}

function keyErrorToHttp(error: unknown): never {
  if (isAgentKeyError(error)) {
    throw new HttpError(error.status, `AGENT_${error.code.toUpperCase()}`, error.message);
  }
  throw error;
}

function isCoinGeckoTokenSource(value: unknown): value is CoinGeckoTokenSource {
  return typeof value === "object"
    && value !== null
    && "plan" in value
    && typeof (value as { plan?: unknown }).plan === "string"
    && "onchainTokenInfo" in value
    && typeof (value as { onchainTokenInfo?: unknown }).onchainTokenInfo === "function";
}

function isCompositeMarket(value: AuditMarketSource | CompositeMarket | undefined): value is CompositeMarket {
  return typeof value === "object"
    && value !== null
    && "attributions" in value
    && typeof (value as CompositeMarket).attributions === "function";
}

function resolveBriefingStore(core: CoreServices, options: AgentHostOptions): BriefingStore {
  if (options.briefingStore) return options.briefingStore;
  const dir = options.briefingsDir?.trim();
  if (dir) return new FileBriefingStore(dir);
  if (core.config.databasePath !== ":memory:") {
    return new FileBriefingStore(join(dirname(core.config.databasePath), "agent-briefings"));
  }
  return new MemoryBriefingStore();
}

function isValidHttpsOrigin(origin: string): boolean {
  try {
    validateWebOrigin(origin);
    return true;
  } catch {
    return false;
  }
}

function validateHostInt(name: string, value: number, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be a safe integer between ${min} and ${max}`);
  }
  return value;
}

interface HostExecContext {
  signal: AbortSignal;
  deadlineMs: number;
  kind: "run" | "audit";
  budget?: ExecuteLookupRunBudget;
}

function abortSignalError(signal: AbortSignal, deadlineMs: number, kind: "run" | "audit"): Error {
  if (signal.reason instanceof Error) return signal.reason;
  return new RunTimeoutError(deadlineMs, kind);
}

function raceWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  deadlineMs: number,
  kind: "run" | "audit",
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(abortSignalError(signal, deadlineMs, kind));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(abortSignalError(signal, deadlineMs, kind));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Per-listed-squadron fixed-window RPC budget shared only by that squadron's own background runs and
 * audit scans so one squadron's traffic can never spend another squadron's share or starve interactive
 * member pause (AG-24, AG-26).
 */
class WindowedRpcBudget implements ExecuteLookupRunBudget {
  readonly maxCalls: number;
  readonly scope = "window" as const;
  readonly #windowMs: number;
  readonly #now: () => UnixMs;
  #windowStart: UnixMs;
  #used = 0;
  #exhausted: ExhaustedBudgetInfo | null = null;

  constructor(maxCalls: number, windowMs: number, now: () => UnixMs) {
    this.maxCalls = maxCalls;
    this.#windowMs = windowMs;
    this.#now = now;
    this.#windowStart = now();
  }

  #rollWindow(): void {
    const current = this.#now();
    if (current < this.#windowStart || current - this.#windowStart >= this.#windowMs) {
      this.#windowStart = current;
      this.#used = 0;
      this.#exhausted = null;
    }
  }

  get usedCalls(): number {
    this.#rollWindow();
    return this.#used;
  }

  set usedCalls(value: number) {
    this.#rollWindow();
    this.#used = Math.max(0, value);
  }

  resetAt(): UnixMs {
    this.#rollWindow();
    return this.#windowStart + this.#windowMs;
  }

  remaining(): number {
    this.#rollWindow();
    return Math.max(0, this.maxCalls - this.#used);
  }

  lastExhausted(): ExhaustedBudgetInfo | null {
    this.#rollWindow();
    return this.#exhausted;
  }

  tryConsume(calls = 1): boolean {
    if (!Number.isSafeInteger(calls) || calls < 0) return false;
    this.#rollWindow();
    if (calls === 0) return true;
    if (this.#used + calls > this.maxCalls) {
      this.#exhausted = {
        scope: "window",
        maxCalls: this.maxCalls,
        usedCalls: this.#used,
        nextWindowAt: this.#windowStart + this.#windowMs,
      };
      return false;
    }
    this.#exhausted = null;
    this.#used += calls;
    return true;
  }
}

/**
 * Fair FIFO concurrency semaphore with a hard per-slot deadline (AG-20, AG-24):
 * when the deadline fires, the slot's `AbortSignal` aborts in-flight RPC calls, `onTimeout` records
 * the timeout, and the concurrency slot is released immediately so hung runs can never stall others.
 */
class ConcurrencyLimiter {
  readonly #max: number;
  readonly #defaultDeadlineMs: number;
  readonly #kind: "run" | "audit";
  #active = 0;
  readonly #waiters: Array<() => void> = [];

  constructor(max: number, defaultDeadlineMs: number, kind: "run" | "audit") {
    this.#max = max;
    this.#defaultDeadlineMs = defaultDeadlineMs;
    this.#kind = kind;
  }

  get activeCount(): number {
    return this.#active;
  }

  get maxCount(): number {
    return this.#max;
  }

  async run<T>(
    fn: (signal: AbortSignal) => Promise<T>,
    options: {
      deadlineMs?: number;
      onTimeout?: (deadlineMs: number) => Promise<T> | T;
    } = {},
  ): Promise<T> {
    if (this.#active >= this.#max) {
      await new Promise<void>((resolve) => {
        this.#waiters.push(resolve);
      });
    }
    this.#active++;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      this.#active--;
      const next = this.#waiters.shift();
      if (next) next();
    };

    const deadlineMs = options.deadlineMs ?? this.#defaultDeadlineMs;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;

    const work = Promise.resolve().then(() => fn(controller.signal));
    const deadlinePromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        const err = new RunTimeoutError(deadlineMs, this.#kind);
        controller.abort(err);
        reject(err);
      }, deadlineMs);
      timer.unref();
    });

    try {
      return await Promise.race([work, deadlinePromise]);
    } catch (error) {
      if (timedOut) {
        // Prevent unhandled rejections if the aborted underlying task rejects asynchronously.
        void work.catch(() => undefined);
        if (options.onTimeout) {
          return await options.onTimeout(deadlineMs);
        }
      }
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      release();
    }
  }
}

interface CoalescedQueuedEntry<T> {
  trigger: string;
  execute: (trigger: string, signal: AbortSignal) => Promise<T | null>;
  onTimeout?: (trigger: string, deadlineMs: number) => Promise<T | null> | T | null;
  force: boolean;
  promise: Promise<T | null>;
  resolve: (value: T | null) => void;
  reject: (reason: unknown) => void;
}

interface SquadronSlot<T> {
  active: Promise<T | null> | null;
  queued: CoalescedQueuedEntry<T> | null;
  lastCompletedAt: UnixMs | null;
}

/**
 * Per-squadron trigger coalescer (AG-20, AG-24):
 * - At most 1 execution in flight and at most 1 queued follow-up per squadron.
 * - Any number of additional triggers arriving while one is queued coalesce into that single queued slot.
 * - Enforces a per-squadron minimum interval between automated executions, a global concurrency cap,
 *   and a hard per-execution deadline that aborts hung work and releases the slot.
 */
class SquadronCoalescer<T> {
  readonly #slots = new Map<Address, SquadronSlot<T>>();
  readonly #limiter: ConcurrencyLimiter;
  readonly #minIntervalMs: number;
  readonly #now: () => UnixMs;

  constructor(limiter: ConcurrencyLimiter, minIntervalMs: number, now: () => UnixMs) {
    this.#limiter = limiter;
    this.#minIntervalMs = minIntervalMs;
    this.#now = now;
  }

  get activeCount(): number {
    return this.#limiter.activeCount;
  }

  get maxConcurrent(): number {
    return this.#limiter.maxCount;
  }

  isBusy(multisig: Address): boolean {
    const slot = this.#slots.get(multisig);
    return Boolean(slot && (slot.active !== null || slot.queued !== null));
  }

  enqueue(
    multisig: Address,
    trigger: string,
    execute: (trigger: string, signal: AbortSignal) => Promise<T | null>,
    options: {
      bypassMinInterval?: boolean;
      onTimeout?: (trigger: string, deadlineMs: number) => Promise<T | null> | T | null;
    } = {},
  ): Promise<T | null> {
    let slot = this.#slots.get(multisig);
    if (!slot) {
      slot = { active: null, queued: null, lastCompletedAt: null };
      this.#slots.set(multisig, slot);
    }
    const force = options.bypassMinInterval === true;
    if (slot.active === null) {
      if (
        !force
        && this.#minIntervalMs > 0
        && slot.lastCompletedAt !== null
        && this.#now() - slot.lastCompletedAt < this.#minIntervalMs
      ) {
        return Promise.resolve(null);
      }
      return this.#start(multisig, slot, trigger, execute, options.onTimeout);
    }
    if (slot.queued !== null) {
      if (force) {
        slot.queued.trigger = trigger;
        slot.queued.execute = execute;
        if (options.onTimeout !== undefined) slot.queued.onTimeout = options.onTimeout;
        else delete slot.queued.onTimeout;
        slot.queued.force = true;
      }
      return slot.queued.promise;
    }
    const { promise, resolve, reject } = Promise.withResolvers<T | null>();
    slot.queued = {
      trigger,
      execute,
      ...(options.onTimeout !== undefined ? { onTimeout: options.onTimeout } : {}),
      force,
      promise,
      resolve,
      reject,
    };
    return promise;
  }

  #start(
    multisig: Address,
    slot: SquadronSlot<T>,
    trigger: string,
    execute: (trigger: string, signal: AbortSignal) => Promise<T | null>,
    onTimeout?: (trigger: string, deadlineMs: number) => Promise<T | null> | T | null,
  ): Promise<T | null> {
    let work: Promise<T | null> | null = null;
    work = (async () => {
      try {
        return await this.#limiter.run(
          (signal) => execute(trigger, signal),
          onTimeout ? { onTimeout: (deadlineMs) => onTimeout(trigger, deadlineMs) } : {},
        );
      } finally {
        slot.lastCompletedAt = this.#now();
        if (slot.active === work) {
          slot.active = null;
        }
        const next = slot.queued;
        if (next !== null) {
          slot.queued = null;
          this.#start(multisig, slot, next.trigger, next.execute, next.onTimeout).then(next.resolve, next.reject);
        }
      }
    })();
    slot.active = work;
    return work;
  }

  async drain(): Promise<void> {
    for (;;) {
      const pending: Promise<unknown>[] = [];
      for (const slot of this.#slots.values()) {
        if (slot.active) pending.push(slot.active.catch(() => undefined));
        if (slot.queued) pending.push(slot.queued.promise.catch(() => undefined));
      }
      if (pending.length === 0) return;
      await Promise.all(pending);
    }
  }
}

export class AgentHost {
  readonly store: AgentHostStore;
  readonly briefingStore: BriefingStore;
  readonly #rpc: RpcClient;
  readonly #secondaryRpc: Rpc | undefined;
  readonly #auditRpc: AuditReadOnlyRpc;
  readonly #keys: AgentKeyServiceLike | null;
  readonly #source: TreasurySource;
  readonly #readVaultIndexes: number[];
  readonly #coingecko: MarketData | undefined;
  readonly #market: AuditMarketSource | CompositeMarket | undefined;
  readonly #auditCoingeckoSource: AuditCoinGeckoSource | undefined;
  #resolvedAuditCoingecko: CoinGeckoTokenSource | undefined;
  #auditCoingeckoResolved = false;
  readonly #coingeckoGate: unknown;
  readonly #cmc: CmcTokenClient | undefined;
  readonly #webOrigin: string;
  readonly #auditNotify: AuditNotifier;
  readonly #auditLoadProposals: ProposalAuditorOptions["loadProposals"] | undefined;
  readonly #auditLoadSquadron: ProposalAuditorOptions["loadSquadron"] | undefined;
  readonly #auditTokenCheckOptions: ProposalAuditorOptions["tokenCheckOptions"] | undefined;
  readonly #auditSimulate: ProposalAuditorOptions["simulate"] | undefined;
  readonly #briefingIntervalMs: number;
  readonly #briefingProposals: AgentHostOptions["briefingProposals"] | undefined;
  readonly #auditSquadrons: (() => Address[]) | undefined;
  readonly #hasAuditSubscriber: ((multisig: Address) => boolean) | undefined;
  readonly #swap: SwapPlanner | undefined;
  readonly #venues: readonly PerpsVenue[];
  readonly #llm: NamedLlmProvider;
  readonly #builders: Pick<SquadsBuilders, "createProposal"> | undefined;
  readonly #proposals: ((snapshot: SquadronSnapshot) => Promise<ProposalChainState[]>) | undefined;
  readonly #executeSignature: AgentHostOptions["executeSignature"] | undefined;
  readonly #toolsConfig: ToolsConfig | undefined;
  readonly #publishNotification: AgentNotificationPublisher | undefined;
  readonly #now: () => UnixMs;
  readonly #generateRunId: ((now: UnixMs) => string) | undefined;
  readonly #confirmTimeoutMs: number | undefined;
  readonly #confirmPollMs: number | undefined;
  readonly #verifyPermissionsOnChain: boolean;
  readonly #hooks: RunnerHooks | undefined;
  readonly #runners = new Map<Address, AgentRunner>();
  readonly #auditors = new Map<Address, { auditor: ProposalAuditor; agentKey: Address | undefined }>();
  readonly #watcherAuditHints = new Map<Address, Set<string>>();
  readonly #briefingQueues = new Map<Address, Promise<unknown>>();
  readonly #policyLocks = new Map<Address, Promise<unknown>>();
  readonly #agentRevisions = new Map<Address, number>();
  readonly #editingAgents = new Set<Address>();
  readonly #provisionalSettings = new Set<Address>();
  readonly #lastBriefingAttempt = new Map<Address, UnixMs>();
  readonly #watchContext = new AsyncLocalStorage<HostExecContext>();
  readonly #auditContext = new AsyncLocalStorage<HostExecContext>();
  readonly #allowedSquadronList: readonly Address[];
  readonly #allowedSquadrons: ReadonlySet<Address>;
  readonly #hostRpcBudgetMax: number;
  readonly #squadronRpcShare: number;
  readonly #squadronRpcBudgets: Map<Address, WindowedRpcBudget>;
  readonly #runDeadlineMs: number;
  readonly #auditDeadlineMs: number;
  readonly #runRpcCallBudget: number;
  readonly #lookupRpcCallBudget: number;
  readonly #lookupMaxSignaturesPerProposal: number;
  readonly #undecidedExecuteMaxRetries: number;
  readonly #watchCoalescer: SquadronCoalescer<AgentRunRecord>;
  readonly #auditCoalescer: SquadronCoalescer<AuditScanResult>;
  readonly #pollSquadronTimeoutMs: number;
  readonly #pollConcurrency: number;
  #pollCursor = 0;
  #schedule: RunnerScheduleHandle | undefined;

  constructor(core: CoreServices, options: AgentHostOptions) {
    this.store = options.store ?? new AgentHostStore(core.store.db, {
      ...(options.maxPolicyWritesPerMemberPerDay !== undefined
        ? { maxPolicyWritesPerMemberPerDay: options.maxPolicyWritesPerMemberPerDay }
        : {}),
      ...(options.maxPolicyWritesPerSessionPerDay !== undefined
        ? { maxPolicyWritesPerSessionPerDay: options.maxPolicyWritesPerSessionPerDay }
        : {}),
      ...(options.maxPolicyWritesPerSquadronPerDay !== undefined
        ? { maxPolicyWritesPerSquadronPerDay: options.maxPolicyWritesPerSquadronPerDay }
        : {}),
      ...(options.maxPolicySignatureWritesPerMemberPerDay !== undefined
        ? { maxPolicySignatureWritesPerMemberPerDay: options.maxPolicySignatureWritesPerMemberPerDay }
        : {}),
      ...(options.maxPolicySignatureWritesPerSessionPerDay !== undefined
        ? { maxPolicySignatureWritesPerSessionPerDay: options.maxPolicySignatureWritesPerSessionPerDay }
        : {}),
      ...(options.maxPolicySignatureWritesPerSquadronPerDay !== undefined
        ? { maxPolicySignatureWritesPerSquadronPerDay: options.maxPolicySignatureWritesPerSquadronPerDay }
        : {}),
      ...(options.pendingPolicyTtlMs !== undefined
        ? { pendingPolicyTtlMs: options.pendingPolicyTtlMs }
        : {}),
    });
    this.briefingStore = resolveBriefingStore(core, options);
    this.#rpc = options.rpc;
    this.#secondaryRpc = options.secondaryRpc;
    this.#auditRpc = options.auditRpc ?? options.rpc;
    this.#keys = options.keys;
    this.#coingecko = options.coingecko;
    this.#market = options.market;
    this.#auditCoingeckoSource = options.auditCoingecko
      ?? (isCoinGeckoTokenSource(options.coingecko) ? options.coingecko : undefined);
    this.#coingeckoGate = options.coingeckoGate;
    this.#cmc = options.cmc;
    this.#webOrigin = options.webOrigin ?? core.config.siwsOrigin;
    this.#auditLoadProposals = options.auditLoadProposals;
    this.#readVaultIndexes = [...new Set(options.readVaultIndexes ?? [])];
    if (this.#readVaultIndexes.some(index => !Number.isInteger(index) || index < 0 || index > 255)) {
      throw new Error("Invalid READ_VAULT_INDEXES");
    }
    this.#auditLoadSquadron = options.auditLoadSquadron ?? (this.#readVaultIndexes.length
      ? (rpc, multisig) => loadSquadron(rpc as Rpc, multisig, { vaultIndexes: this.#readVaultIndexes })
      : undefined);
    this.#auditTokenCheckOptions = options.auditTokenCheckOptions;
    this.#auditSimulate = options.auditSimulate;
    this.#briefingIntervalMs = options.briefingIntervalMs ?? DEFAULT_BRIEFING_INTERVAL_MS;
    if (!Number.isSafeInteger(this.#briefingIntervalMs) || this.#briefingIntervalMs < 100) {
      throw new RangeError("briefingIntervalMs must be a safe integer of at least 100 ms");
    }
    this.#briefingProposals = options.briefingProposals;
    this.#auditSquadrons = options.auditSquadrons;
    this.#hasAuditSubscriber = options.hasAuditSubscriber;
    this.#swap = options.swap;
    this.#venues = options.venues ?? [];
    this.#llm = options.llm ?? createRuleProvider();
    this.#builders = options.builders;
    this.#proposals = options.proposals;
    this.#executeSignature = options.executeSignature;
    this.#toolsConfig = options.toolsConfig;
    this.#publishNotification = options.publishNotification;
    this.#now = options.now ?? Date.now;
    this.#generateRunId = options.generateRunId;
    this.#confirmTimeoutMs = options.confirmTimeoutMs;
    this.#confirmPollMs = options.confirmPollMs;
    this.#verifyPermissionsOnChain = options.verifyPermissionsOnChain ?? true;
    this.#hooks = options.hooks;
    const minRunIntervalMs = validateHostInt(
      "minRunIntervalMs",
      options.minRunIntervalMs ?? DEFAULT_MIN_RUN_INTERVAL_MS,
      0,
      MAX_MIN_INTERVAL_MS,
    );
    const minAuditIntervalMs = validateHostInt(
      "minAuditIntervalMs",
      options.minAuditIntervalMs ?? DEFAULT_MIN_AUDIT_INTERVAL_MS,
      0,
      MAX_MIN_INTERVAL_MS,
    );
    const maxConcurrentRuns = validateHostInt(
      "maxConcurrentRuns",
      options.maxConcurrentRuns ?? DEFAULT_MAX_CONCURRENT_RUNS,
      1,
      MAX_CONCURRENCY_CEILING,
    );
    const maxConcurrentAudits = validateHostInt(
      "maxConcurrentAudits",
      options.maxConcurrentAudits ?? DEFAULT_MAX_CONCURRENT_AUDITS,
      1,
      MAX_CONCURRENCY_CEILING,
    );
    this.#runDeadlineMs = validateHostInt(
      "runDeadlineMs",
      options.runDeadlineMs ?? DEFAULT_RUN_DEADLINE_MS,
      MIN_RUN_DEADLINE_MS,
      MAX_RUN_DEADLINE_MS,
    );
    this.#auditDeadlineMs = validateHostInt(
      "auditDeadlineMs",
      options.auditDeadlineMs ?? DEFAULT_AUDIT_DEADLINE_MS,
      MIN_AUDIT_DEADLINE_MS,
      MAX_AUDIT_DEADLINE_MS,
    );
    this.#runRpcCallBudget = validateHostInt(
      "runRpcCallBudget",
      options.runRpcCallBudget ?? DEFAULT_RUN_RPC_BUDGET,
      MIN_RUN_RPC_BUDGET,
      MAX_RUN_RPC_BUDGET,
    );
    this.#lookupRpcCallBudget = validateHostInt(
      "lookupRpcCallBudget",
      options.lookupRpcCallBudget ?? DEFAULT_LOOKUP_RUN_RPC_BUDGET,
      MIN_LOOKUP_RUN_RPC_BUDGET,
      MAX_LOOKUP_RUN_RPC_BUDGET,
    );
    this.#lookupMaxSignaturesPerProposal = validateHostInt(
      "lookupMaxSignaturesPerProposal",
      options.lookupMaxSignaturesPerProposal ?? DEFAULT_LOOKUP_MAX_SIGNATURES_PER_PROPOSAL,
      MIN_LOOKUP_MAX_SIGNATURES_PER_PROPOSAL,
      MAX_LOOKUP_MAX_SIGNATURES_PER_PROPOSAL,
    );
    this.#undecidedExecuteMaxRetries = validateHostInt(
      "undecidedExecuteMaxRetries",
      options.undecidedExecuteMaxRetries ?? DEFAULT_UNDECIDED_EXECUTE_MAX_RETRIES,
      MIN_UNDECIDED_EXECUTE_MAX_RETRIES,
      MAX_UNDECIDED_EXECUTE_MAX_RETRIES,
    );
    const configuredSquadrons = options.allowedSquadrons ?? core.config.agentSquadrons ?? [];
    this.#allowedSquadronList = validateAgentSquadrons(configuredSquadrons);
    this.#allowedSquadrons = new Set(this.#allowedSquadronList);
    const hostRpcBudgetMax = validateHostInt(
      "hostRpcCallBudgetPerWindow",
      options.hostRpcCallBudgetPerWindow ?? DEFAULT_AGENT_HOST_RPC_BUDGET_PER_WINDOW,
      MIN_HOST_RPC_BUDGET,
      MAX_HOST_RPC_BUDGET,
    );
    const hostRpcWindowMs = validateHostInt(
      "hostRpcBudgetWindowMs",
      options.hostRpcBudgetWindowMs ?? DEFAULT_AGENT_HOST_RPC_WINDOW_MS,
      MIN_HOST_RPC_WINDOW_MS,
      MAX_HOST_RPC_WINDOW_MS,
    );
    const defaultMinShare = Math.min(
      DEFAULT_MIN_SQUADRON_RPC_SHARE_PER_WINDOW,
      this.#runRpcCallBudget,
      hostRpcBudgetMax,
    );
    const minSquadronShare = options.minSquadronRpcSharePerWindow !== undefined
      ? validateHostInt("minSquadronRpcSharePerWindow", options.minSquadronRpcSharePerWindow, MIN_HOST_RPC_BUDGET, MAX_HOST_RPC_BUDGET)
      : defaultMinShare;
    this.#hostRpcBudgetMax = hostRpcBudgetMax;
    const listedCount = Math.max(1, this.#allowedSquadronList.length);
    this.#squadronRpcShare = Math.max(minSquadronShare, Math.floor(hostRpcBudgetMax / listedCount));
    this.#squadronRpcBudgets = new Map<Address, WindowedRpcBudget>();
    for (const ms of this.#allowedSquadronList) {
      this.#squadronRpcBudgets.set(ms, new WindowedRpcBudget(this.#squadronRpcShare, hostRpcWindowMs, this.#now));
    }
    this.#pollSquadronTimeoutMs = validateHostInt(
      "pollSquadronTimeoutMs",
      options.pollSquadronTimeoutMs ?? DEFAULT_POLL_SQUADRON_TIMEOUT_MS,
      MIN_POLL_SQUADRON_TIMEOUT_MS,
      MAX_POLL_SQUADRON_TIMEOUT_MS,
    );
    this.#pollConcurrency = validateHostInt(
      "pollConcurrency",
      options.pollConcurrency ?? DEFAULT_POLL_CONCURRENCY,
      1,
      MAX_CONCURRENCY_CEILING,
    );
    this.#watchCoalescer = new SquadronCoalescer<AgentRunRecord>(
      new ConcurrencyLimiter(maxConcurrentRuns, this.#runDeadlineMs, "run"),
      minRunIntervalMs,
      this.#now,
    );
    this.#auditCoalescer = new SquadronCoalescer<AuditScanResult>(
      new ConcurrencyLimiter(maxConcurrentAudits, this.#auditDeadlineMs, "audit"),
      minAuditIntervalMs,
      this.#now,
    );
    const baseAuditNotify: AuditNotifier = options.auditNotify
      ? options.auditNotify
      : options.auditNotificationStore
        ? createStoreNotificationPublisher(options.auditNotificationStore, this.#now)
        : options.publishNotification
          ? (delivery) => options.publishNotification!({
              type: "audit.verdict",
              multisig: delivery.multisig,
              index: delivery.index,
              eventId: delivery.eventId,
              severity: delivery.severity,
              body: delivery.payload.body,
            })
          : () => false;
    this.#auditNotify = async (delivery) => {
      const policyLine = await this.#formatPolicyAlertLine(delivery.multisig);
      if (!policyLine) return baseAuditNotify(delivery);
      const appendLine = (text: string): string => {
        const combined = `${text}\n${policyLine}`;
        return combined.length <= 2000
          ? combined
          : `${text.slice(0, Math.max(0, 1999 - policyLine.length))}\n${policyLine}`;
      };
      return baseAuditNotify({
        ...delivery,
        payload: { ...delivery.payload, body: appendLine(delivery.payload.body) },
        notification: { ...delivery.notification, body: appendLine(delivery.notification.body) },
      });
    };
    this.#source = options.source ?? createAgentTreasurySource(this.#wrapRpcForContext(this.#rpc, this.#watchContext), {
      vaultIndexes: this.#readVaultIndexes,
      agentKeyFor: (multisig) => this.#keys?.get(multisig)?.address,
      ...(this.#venues.length > 0 ? { venues: this.#venues } : {}),
      now: this.#now,
    });
  }

  /** Whether an `AgentKeyService` is configured for signing proposal-only drafts. */
  get hasKeys(): boolean {
    return this.#keys !== null;
  }

  /** True strictly when `multisig` is in the operator-configured `AGENT_SQUADRONS` allowlist. */
  isOffered(multisig: Address): boolean {
    return this.#allowedSquadrons.has(multisig);
  }

  /** Frozen list of operator-configured squadrons served by this agent host. */
  offeredSquadrons(): readonly Address[] {
    return this.#allowedSquadronList;
  }

  #requireOffered(multisig: Address): void {
    if (!this.#allowedSquadrons.has(multisig)) {
      throw agentNotOfferedError();
    }
  }

  #squadronBudgetFor(multisig: Address): WindowedRpcBudget {
    this.#requireOffered(multisig);
    return this.#squadronRpcBudgets.get(multisig)!;
  }

  /** Per-listed-squadron RPC budget status for the current window (AG-26). */
  squadronBudgetStatus(multisig: Address): {
    used: number;
    max: number;
    remaining: number;
    nextWindowAt: UnixMs;
  } {
    const budget = this.#squadronBudgetFor(multisig);
    return {
      used: budget.usedCalls,
      max: budget.maxCalls,
      remaining: budget.remaining(),
      nextWindowAt: budget.resetAt(),
    };
  }

  /** Diagnostic snapshot of active concurrency slots and per-squadron background agent RPC shares (AG-24, AG-26). */
  budgetStatus(): {
    activeRuns: number;
    maxConcurrentRuns: number;
    activeAudits: number;
    maxConcurrentAudits: number;
    squadronRpcShare: number;
    hostRpcUsed: number;
    hostRpcMax: number;
    hostRpcRemaining: number;
  } {
    let hostRpcUsed = 0;
    let hostRpcMax = 0;
    let hostRpcRemaining = 0;
    for (const budget of this.#squadronRpcBudgets.values()) {
      hostRpcUsed += budget.usedCalls;
      hostRpcMax += budget.maxCalls;
      hostRpcRemaining += budget.remaining();
    }
    if (this.#squadronRpcBudgets.size === 0) {
      hostRpcMax = this.#hostRpcBudgetMax;
    }
    return {
      activeRuns: this.#watchCoalescer.activeCount,
      maxConcurrentRuns: this.#watchCoalescer.maxConcurrent,
      activeAudits: this.#auditCoalescer.activeCount,
      maxConcurrentAudits: this.#auditCoalescer.maxConcurrent,
      squadronRpcShare: this.#squadronRpcShare,
      hostRpcUsed,
      hostRpcMax,
      hostRpcRemaining,
    };
  }

  // ---- Policy routes (AG-2, AG-10, AG-16, AG-17) ----

  /** Returns ONLY the active quorum-approved policy (never an unapproved pending proposal). */
  getActivePolicy(multisig: Address): Policy | null {
    this.#requireOffered(multisig);
    return this.store.getActivePolicy(multisig);
  }

  /** Returns the current unexpired pending policy proposal collecting co-signatures, if any. */
  getPendingPolicy(multisig: Address): Policy | null {
    this.#requireOffered(multisig);
    return this.store.getPendingPolicy(multisig, this.#now())?.policy ?? null;
  }

  /**
   * Returns ONLY the active quorum-approved policy (never falls back to a pending policy, AG-18).
   */
  getPolicy(multisig: Address): Policy | null {
    this.#requireOffered(multisig);
    return this.store.getActivePolicy(multisig);
  }

  /** Serializes policy writes and co-signature promotions per squadron so concurrent co-signs cannot race (AG-18). */
  #withPolicyLock<T>(multisig: Address, fn: () => Promise<T>): Promise<T> {
    const prev = this.#policyLocks.get(multisig) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.then(() => undefined, () => undefined);
    this.#policyLocks.set(multisig, settled);
    settled.finally(() => {
      if (this.#policyLocks.get(multisig) === settled) {
        this.#policyLocks.delete(multisig);
      }
    });
    return next;
  }

  /** Returns the current unexpired pending policy and its verified signature threshold progress. */
  async getPendingPolicyState(multisig: Address): Promise<PendingPolicyStateResponse | null> {
    this.#requireOffered(multisig);
    const now = this.#now();
    const pending = this.store.getPendingPolicy(multisig, now);
    if (!pending) return null;
    const keyInfo = this.#safeGetKey(multisig);
    let snapshot: SquadronSnapshot | null = null;
    try {
      snapshot = await this.#readVerifiedMultisigSnapshot(multisig, keyInfo?.address);
    } catch {
      snapshot = null;
    }
    if (!snapshot) {
      return PendingPolicyStateResponseSchema.parse({
        policy: pending.policy,
        approval: {
          state: "unverified",
          policyHash: pending.policy.hash,
          version: pending.policy.version,
          signedBy: pending.policy.signedBy,
          storedAt: pending.storedAt,
          expiresAt: pending.expiresAt,
          message: "Could not verify pending policy signatures across two RPC endpoints.",
        },
      });
    }
    const coSignatures = this.store.listPendingPolicySignatures(multisig, pending.policy.hash);
    const approval = await checkPolicyThreshold(pending.policy, { multisig, snapshot, coSignatures });
    if (approval.state !== "waitingForSignatures") {
      // AG-18: an on-chain threshold drop never promotes a pending policy automatically.
      const unverifiedMessage = approval.state === "approved"
        ? `Pending policy v${pending.policy.version} has not been explicitly promoted; an on-chain threshold change never promotes a pending policy automatically.`
        : approval.message;
      return PendingPolicyStateResponseSchema.parse({
        policy: pending.policy,
        approval: {
          state: "unverified",
          policyHash: pending.policy.hash,
          version: pending.policy.version,
          signedBy: pending.policy.signedBy,
          storedAt: pending.storedAt,
          expiresAt: pending.expiresAt,
          message: unverifiedMessage,
        },
      });
    }
    return PendingPolicyStateResponseSchema.parse({
      policy: pending.policy,
      approval: {
        state: "waitingForSignatures",
        policyHash: pending.policy.hash,
        version: pending.policy.version,
        signedBy: pending.policy.signedBy,
        threshold: approval.threshold,
        validSignatures: approval.validSignatures,
        remainingSignatures: approval.remainingSignatures,
        signers: approval.signers,
        storedAt: pending.storedAt,
        expiresAt: pending.expiresAt,
        message: approval.message,
      },
    });
  }

  async putPolicy(
    multisig: Address,
    input: unknown,
    options: { principal?: Address; coSignatures?: readonly PolicySignature[] } = {},
  ): Promise<Policy> {
    this.#requireOffered(multisig);
    return this.#withPolicyLock(multisig, async () => {
      let policyInput: unknown = input;
      let coSignatures: readonly PolicySignature[] = options.coSignatures ?? [];
      if (
        options.coSignatures === undefined
        && typeof input === "object"
        && input !== null
        && !Array.isArray(input)
        && "coSignatures" in input
      ) {
        const { coSignatures: rawCoSigs, ...rest } = input as Record<string, unknown>;
        if (rawCoSigs !== undefined) {
          const parsedCoSigs = PolicyCoSignaturesSchema.safeParse(rawCoSigs);
          if (!parsedCoSigs.success) {
            throw new HttpError(400, "MALFORMED", "coSignatures must be an array of { signedBy, sig } entries.");
          }
          coSignatures = parsedCoSigs.data;
        }
        policyInput = rest;
      }

      const keyInfo = this.#safeGetKey(multisig);
      if (
        options.principal !== undefined
        && typeof policyInput === "object"
        && policyInput !== null
        && !Array.isArray(policyInput)
        && typeof (policyInput as Record<string, unknown>).signedBy === "string"
      ) {
        const claimedSigner = (policyInput as Record<string, unknown>).signedBy as string;
        if (claimedSigner !== keyInfo?.address && claimedSigner !== options.principal) {
          throw new HttpError(403, "SIGNER_SESSION_MISMATCH", "The signed-in session must match the policy signer.");
        }
      }

      const snapshot = await this.#readVerifiedMultisigSnapshot(multisig, keyInfo?.address);
      if (coSignatures.length > 0) {
        if (snapshot.threshold <= 1) {
          throw new HttpError(
            409,
            "THRESHOLD_ALREADY_MET",
            "Additional policy signatures are not required when the squadron threshold is 1.",
          );
        }
        if (coSignatures.length >= snapshot.threshold) {
          throw new HttpError(400, "MALFORMED", "Too many co-signatures submitted for this squadron threshold.");
        }
      }
      const active = this.store.getActivePolicy(multisig);
      const check = await checkPolicy(policyInput, {
        multisig,
        snapshot,
        previous: active ?? null,
        ...(coSignatures.length > 0 ? { coSignatures } : {}),
      });
      if (!check.ok) {
        throw new HttpError(check.status, check.code, check.detail);
      }
      if (coSignatures.length > 0) {
        const distinct = new Set<Address>([check.policy.signedBy]);
        for (const extra of coSignatures) {
          if (distinct.has(extra.signedBy)) {
            throw new HttpError(
              400,
              "MALFORMED",
              "Co-signatures must come from distinct voting members other than the primary signer.",
            );
          }
          distinct.add(extra.signedBy);
        }
      }

      const now = this.#now();
      const incomingValidSignatures = 1 + coSignatures.length;
      const reachesThreshold = incomingValidSignatures >= snapshot.threshold;
      const existingPending = this.store.getPendingPolicy(multisig);
      let isAuthorRevision = false;

      if (existingPending !== null) {
        let existingValidSignatures = 0;
        if (existingPending.expiresAt > now && existingPending.policy.version === check.policy.version) {
          const existingCoSigs = this.store.listPendingPolicySignatures(multisig, existingPending.policy.hash);
          const existingApproval = await checkPolicyThreshold(existingPending.policy, {
            multisig,
            snapshot,
            coSignatures: existingCoSigs,
          });
          existingValidSignatures = existingApproval.state === "invalid" ? 0 : existingApproval.validSignatures;
        }
        const replacement = canReplacePendingPolicy({
          existing: {
            version: existingPending.policy.version,
            hash: existingPending.policy.hash,
            signedBy: existingPending.policy.signedBy,
            validSignatures: existingValidSignatures,
            storedAt: existingPending.storedAt,
            expiresAt: existingPending.expiresAt,
            lockExpiresAt: existingPending.lockExpiresAt,
            revisionCount: existingPending.revisionCount,
          },
          incoming: {
            version: check.policy.version,
            hash: check.policy.hash,
            signedBy: check.policy.signedBy,
            validSignatures: incomingValidSignatures,
          },
          now,
        });
        if (!replacement.allowed) {
          throw new HttpError(409, replacement.code, replacement.detail);
        }
        isAuthorRevision = replacement.reason === "author-revision";
      }

      try {
        if (reachesThreshold) {
          return this.store.putPolicy(multisig, check.policy, now, {
            ...(options.principal !== undefined ? { principal: options.principal } : {}),
            ...(coSignatures.length > 0 ? { coSignatures } : {}),
            thresholdAtPromotion: snapshot.threshold,
          });
        }
        const pending = this.store.putPendingPolicy(multisig, check.policy, now, {
          ...(options.principal !== undefined ? { principal: options.principal } : {}),
          ...(coSignatures.length > 0 ? { coSignatures } : {}),
          expectedExistingHash: existingPending && existingPending.expiresAt > now ? existingPending.policy.hash : null,
          expectedExistingStoredAt: existingPending && existingPending.expiresAt > now ? existingPending.storedAt : null,
          isAuthorRevision,
        });
        return pending.policy;
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("VERSION_NOT_RISING:")) {
          throw new HttpError(409, "VERSION_NOT_RISING", "Policy version must be above the active policy version.");
        }
        if (error instanceof Error && error.message.startsWith("VERSION_NOT_CONSECUTIVE:")) {
          throw new HttpError(409, "VERSION_NOT_CONSECUTIVE", "Policy version must advance by one from the active policy version.");
        }
        if (error instanceof Error && error.message.startsWith("VERSION_OUT_OF_RANGE:")) {
          throw new HttpError(400, "MALFORMED", "Policy version exceeds the maximum supported version.");
        }
        if (error instanceof Error && error.message.startsWith("PENDING_POLICY_REVISION_LIMIT:")) {
          throw new HttpError(
            409,
            "PENDING_POLICY_REVISION_LIMIT",
            "This pending policy has reached the maximum author revisions; wait for co-signatures or let another voting member submit a proposal.",
          );
        }
        if (error instanceof Error && error.message === "PENDING_POLICY_LOCKED") {
          throw new HttpError(409, "PENDING_POLICY_LOCKED", "A pending policy proposal is still collecting signatures.");
        }
        if (error instanceof Error && error.message.startsWith("POLICY_DAILY_WRITE_LIMIT:")) {
          throw new HttpError(429, "POLICY_DAILY_WRITE_LIMIT", "Daily policy write limit reached. Try again on the next UTC day.");
        }
        throw error;
      }
    });
  }

  async addPolicySignature(
    multisig: Address,
    input: unknown,
    options: { principal?: Address } = {},
  ): Promise<PolicyApprovalResponse> {
    this.#requireOffered(multisig);
    return this.#withPolicyLock(multisig, async () => {
      const parsed = PolicySignatureSubmissionSchema.safeParse(input);
      if (!parsed.success) {
        throw new HttpError(400, "MALFORMED", "Provide a valid policy hash, signer address and base58 signature.");
      }
      const keyInfo = this.#safeGetKey(multisig);
      const snapshot = await this.#readVerifiedMultisigSnapshot(multisig, keyInfo?.address);
      const member = snapshot.members.find((m) => m.key === parsed.data.signedBy);
      if (member && member.kind !== "human") {
        throw new HttpError(403, "SIGNER_IS_AGENT", `${parsed.data.signedBy} is an agent key; only a human member signs a policy`);
      }
      if (options.principal !== undefined && parsed.data.signedBy !== options.principal) {
        throw new HttpError(403, "SIGNER_SESSION_MISMATCH", "The signed-in session must match the co-signature signer.");
      }
      if (snapshot.threshold <= 1) {
        throw new HttpError(
          409,
          "THRESHOLD_ALREADY_MET",
          "Additional policy signatures are not required when the squadron threshold is 1.",
        );
      }

      const now = this.#now();
      const pending = this.store.getPendingPolicy(multisig, now);
      const active = this.store.getActivePolicy(multisig);
      const rejectActiveHash = async (activePolicy: Policy): Promise<never> => {
        const activeCoSigs = this.store.listActivePolicySignatures(multisig, activePolicy.hash);
        const alreadySigned = activePolicy.signedBy === parsed.data.signedBy
          || activeCoSigs.some((s) => s.signedBy === parsed.data.signedBy);
        if (alreadySigned) {
          throw new HttpError(409, "SIGNATURE_ALREADY_STORED", "This member has already signed the active policy version.");
        }
        const activeApproval = await checkPolicyThreshold(activePolicy, {
          multisig,
          snapshot,
          coSignatures: activeCoSigs,
        });
        if (activeApproval.state !== "approved") {
          throw new HttpError(
            409,
            "POLICY_SUSPENDED",
            "This active policy no longer meets the current on-chain threshold or membership; sign and promote a new policy version.",
          );
        }
        throw new HttpError(409, "THRESHOLD_ALREADY_MET", "This policy version has already reached the required signatures.");
      };

      if (!pending) {
        if (active && active.hash === parsed.data.hash) {
          await rejectActiveHash(active);
        }
        if (!active) {
          throw new HttpError(404, "POLICY_NOT_FOUND", "No pending policy is waiting for signatures for this squadron.");
        }
        throw new HttpError(409, "POLICY_HASH_MISMATCH", "The submitted signature does not match any pending policy.");
      }
      if (parsed.data.hash !== pending.policy.hash) {
        if (active && active.hash === parsed.data.hash) {
          await rejectActiveHash(active);
        }
        throw new HttpError(409, "POLICY_HASH_MISMATCH", "The submitted signature does not match the pending policy hash.");
      }

      const check = await checkPolicy(pending.policy, {
        multisig,
        snapshot,
        coSignatures: [{ signedBy: parsed.data.signedBy, sig: parsed.data.sig }],
      });
      if (!check.ok) {
        throw new HttpError(check.status, check.code, check.detail);
      }
      const existingCoSignatures = this.store.listPendingPolicySignatures(multisig, pending.policy.hash);
      if (
        pending.policy.signedBy === parsed.data.signedBy
        || existingCoSignatures.some((s) => s.signedBy === parsed.data.signedBy)
      ) {
        throw new HttpError(409, "SIGNATURE_ALREADY_STORED", "This member has already signed the pending policy version.");
      }

      // Cryptographically re-verify all currently stored pending co-signatures against the verified snapshot
      // before passing eligible voters + threshold into BEGIN IMMEDIATE for atomic promotion (AG-18).
      const verifiedPrior = await checkPolicyThreshold(pending.policy, {
        multisig,
        snapshot,
        coSignatures: [
          ...existingCoSignatures,
          { signedBy: parsed.data.signedBy, sig: parsed.data.sig },
        ],
      });
      if (verifiedPrior.state === "invalid") {
        throw new HttpError(verifiedPrior.status, verifiedPrior.code, verifiedPrior.detail);
      }
      const eligibleVoters = snapshot.members
        .filter((m) => m.kind === "human" && m.vote)
        .map((m) => m.key);

      let stored;
      try {
        stored = this.store.addPolicySignature(
          multisig,
          pending.policy.hash,
          pending.policy.version,
          { signedBy: parsed.data.signedBy, sig: parsed.data.sig },
          now,
          {
            ...(options.principal !== undefined ? { principal: options.principal } : {}),
            threshold: snapshot.threshold,
            eligibleVoters,
          },
        );
      } catch (error) {
        if (error instanceof Error && error.message === "SIGNATURE_ALREADY_STORED") {
          throw new HttpError(409, "SIGNATURE_ALREADY_STORED", "This member has already signed this policy version.");
        }
        if (error instanceof Error && error.message === "THRESHOLD_ALREADY_MET") {
          throw new HttpError(409, "THRESHOLD_ALREADY_MET", "This policy version has already reached the required signatures.");
        }
        if (error instanceof Error && error.message === "POLICY_HASH_MISMATCH") {
          throw new HttpError(409, "POLICY_HASH_MISMATCH", "The submitted signature does not match the pending policy hash.");
        }
        if (error instanceof Error && error.message === "POLICY_NOT_FOUND") {
          throw new HttpError(404, "POLICY_NOT_FOUND", "No pending policy is waiting for signatures for this squadron.");
        }
        if (error instanceof Error && error.message.startsWith("VERSION_NOT_CONSECUTIVE:")) {
          throw new HttpError(409, "VERSION_NOT_CONSECUTIVE", "Pending policy version no longer follows the active policy version.");
        }
        if (error instanceof Error && error.message.startsWith("POLICY_SIGNATURE_DAILY_LIMIT:")) {
          throw new HttpError(429, "POLICY_SIGNATURE_DAILY_LIMIT", "Daily policy signature limit reached. Try again on the next UTC day.");
        }
        throw error;
      }

      if (stored.promoted) {
        return PolicyApprovalResponseSchema.parse({
          state: "approved",
          policyHash: pending.policy.hash,
          version: pending.policy.version,
          threshold: snapshot.threshold,
          validSignatures: stored.validSignatures,
          remainingSignatures: 0,
          signers: stored.signers,
          message: `policy approved (${stored.validSignatures} of ${snapshot.threshold} ${snapshot.threshold === 1 ? "signature" : "signatures"})`,
        });
      }
      const remainingSignatures = Math.max(1, snapshot.threshold - stored.validSignatures);
      const waitingMessage = remainingSignatures === 1
        ? "waiting for 1 more signature"
        : `waiting for ${remainingSignatures} more signatures`;
      return PolicyApprovalResponseSchema.parse({
        state: "waitingForSignatures",
        policyHash: pending.policy.hash,
        version: pending.policy.version,
        threshold: snapshot.threshold,
        validSignatures: stored.validSignatures,
        remainingSignatures,
        signers: stored.signers,
        message: waitingMessage,
      });
    });
  }

  // ---- Agent lifecycle routes ----

  async getAgent(multisig: Address): Promise<AgentStateView | null> {
    this.#requireOffered(multisig);
    const key = this.#safeGetKey(multisig);
    if (!key) return null;
    return this.#buildView(multisig, key);
  }

  async createAgent(multisig: Address, req: AgentCreateRequest = {}): Promise<AgentCreated> {
    this.#requireOffered(multisig);
    if (!this.#keys) {
      throw new HttpError(503, "AGENT_UNAVAILABLE", "The agent key service is not configured.");
    }
    let issued: AgentKeyIssued;
    try {
      issued = this.#keys.create(multisig);
    } catch (error) {
      keyErrorToHttp(error);
    }
    this.store.saveProfile(multisig, {
      label: req.label ?? DEFAULT_AGENT_LABEL,
      duties: req.duties ?? DEFAULT_AGENT_DUTIES,
      updatedAt: this.#now(),
    });
    const agent = await this.#buildView(multisig, issued.key, { assumeNotMember: true });
    return AgentCreatedSchema.parse({ agent, addMember: issued.addMember });
  }

  /** Captured before route membership checks, even for an already-paused key. */
  agentRevision(multisig: Address): number {
    return this.#agentRevisions.get(multisig) ?? 0;
  }

  async patchAgent(
    multisig: Address,
    patch: AgentPatch,
    options: { principal?: Address; revision?: number; assertSession?: () => void } = {},
  ): Promise<AgentStateView> {
    this.#requireOffered(multisig);
    if (!this.#keys) throw new HttpError(503, "AGENT_UNAVAILABLE", "The agent key service is not configured.");
    const key = this.#safeGetKey(multisig);
    if (!key) throw new HttpError(404, "AGENT_NOT_FOUND", "This squadron has no agent key.");
    if (patch.paused === true && patch.runNow === true) {
      throw new HttpError(400, "INVALID_REQUEST", "Cannot pause and run the agent in the same request.");
    }
    if (patch.paused === true && patch.duties === undefined && patch.runNow === undefined) {
      // The route has verified the member. Never queue an emergency pause behind a status read or run.
      // A repeated pause also supersedes earlier requests still checking membership or readiness.
      this.#agentRevisions.set(multisig, this.agentRevision(multisig) + 1);
      try {
        const stopped = key.paused ? key : this.#keys.setPaused(multisig, true);
        return this.#buildView(multisig, stopped, { skipChainReads: true });
      } catch (error) {
        keyErrorToHttp(error);
      }
    }

    const revision = options.revision ?? this.agentRevision(multisig);
    const checkCurrent = () => {
      if (revision !== this.agentRevision(multisig)) {
        throw new HttpError(409, "AGENT_CHANGED", "Agent settings changed. Review the current settings first.");
      }
    };
    checkCurrent();
    const priorProfile = this.store.getProfile(multisig);
    const previous = priorProfile?.duties ?? DEFAULT_AGENT_DUTIES;
    const duties = [...new Set(patch.duties ?? previous)];
    const added = duties.some(d => !previous.includes(d));
    const changeDuties = added || duties.length !== previous.length;
    const paused = patch.paused ?? key.paused;
    const resume = key.paused && !paused;
    const run = patch.runNow === true;
    if (run && paused) throw new HttpError(409, "AGENT_PAUSED", "Resume the agent before starting a run.");
    if (this.#editingAgents.has(multisig)) throw new HttpError(409, "AGENT_BUSY", "Another member request is in progress.");
    this.#editingAgents.add(multisig);
    try {
      // This is also the full acknowledgement for a settings-only write. No
      // fallible network work follows that write, even on a repeated request.
      const before = await this.#buildView(multisig, key, {
        ...(options.principal ? { principal: options.principal } : {}),
        requireProposer: resume || added || run,
      });
      checkCurrent();
      options.assertSession?.();
      const current = this.#safeGetKey(multisig);
      if (!current || current.address !== key.address || current.paused !== key.paused ||
          current.updatedAt !== key.updatedAt || JSON.stringify(this.store.getProfile(multisig)) !== JSON.stringify(priorProfile)) {
        throw new HttpError(409, "AGENT_CHANGED", "Agent settings changed. Review the current settings first.");
      }
      if ((resume || added) && duties.includes("watch") && (before.policyApproval?.state !== "approved" ||
          before.policyApproval.policyHash !== this.store.getActivePolicy(multisig)?.hash)) {
        throw new HttpError(409, "POLICY_REQUIRED", "Verify an approved policy before enabling automatic watch runs.");
      }
      // A manual run with a pending policy can produce advice only. The runner
      // verifies the policy again and enforces the signed proposal limits.
      if (run && !this.store.getActivePolicy(multisig) && !this.getPendingPolicy(multisig)) {
        throw new HttpError(409, "POLICY_REQUIRED", "A member-signed policy is required before running the agent.");
      }
      if (run && this.#watchCoalescer.isBusy(multisig)) {
        throw new HttpError(409, "AGENT_BUSY", "A run is already in progress. Check the run history.");
      }
      const next = AgentStateViewSchema.parse({
        ...before, duties: changeDuties ? duties : before.duties,
        state: paused ? "paused" : resume ? "active" : before.state,
      });
      if (!run && !changeDuties && paused === key.paused) return next;
      this.#agentRevisions.set(multisig, revision + 1);
      if (run && (resume || changeDuties)) this.#provisionalSettings.add(multisig);
      // The key and profile have separate stores. Write the profile first so
      // a failed profile save cannot accidentally resume a paused key.
      if (changeDuties) this.store.saveProfile(multisig, { duties, updatedAt: this.#now() });
      const restoreSettings = () => {
        // A key write can fail while syncing the directory after replacement.
        // Never resume here. A pause that arrived during the run always wins.
        try {
          if (resume) {
            const latest = this.#safeGetKey(multisig);
            if (latest?.address === key.address && !latest.paused) this.#keys!.setPaused(multisig, true);
          }
        } finally {
          if (changeDuties) this.store.restoreProfile(multisig, priorProfile);
        }
      };
      if (key.paused !== paused) {
        try {
          this.#keys.setPaused(multisig, paused);
        } catch (error) {
          restoreSettings();
          keyErrorToHttp(error);
        }
      }
      if (!run) return next;

      try {
        const record = await this.runNow(multisig);
        return await this.#acknowledgeRun(key, next, record);
      } catch (error) {
        try {
          restoreSettings();
        } catch {
          throw runUncertain();
        }
        if (error instanceof HttpError && error.status < 500) throw error;
        throw runUncertain();
      }
    } finally {
      this.#provisionalSettings.delete(multisig);
      this.#editingAgents.delete(multisig);
    }
  }

  async #acknowledgeRun(key: AgentKeyInfo, before: AgentStateView, record: AgentRunRecord): Promise<AgentStateView> {
    const { multisig } = key;
    // A concurrent audit can share this run's timestamp or finish more recently.
    // Never infer the requested run from the most recent row.
    const { runId, at } = record;
    let stored: AgentRunRecord | null;
    try { stored = this.store.getRun(multisig, runId); } catch { throw runUncertain(); }
    if (!stored || stored.trigger !== "runNow" || stored.at !== at || record.multisig !== multisig ||
        stored.multisig !== multisig || stored.runId !== runId || record.trigger !== stored.trigger) throw runUncertain();
    const receipt = { state: "recorded" as const, runId, at };
    try {
      const after = await this.#buildView(multisig, key);
      return { ...after, lastRunId: runId, lastRunAt: at, runReceipt: { ...receipt, statusRead: "after" } };
    } catch {
      // The run is durable. A later balance or policy outage must not suggest
      // that it failed. Keep the preflight snapshot explicitly marked as such
      // and omit policy evidence, which cannot authorize a later action.
      const { policyApproval, pendingPolicyApproval, policySummary, ...snapshot } = before;
      try {
        if (this.#safeGetKey(multisig)?.paused) snapshot.state = "paused";
        snapshot.proposalsCreated = this.store.stats(multisig).proposalsCreated;
      } catch { /* The expressly marked preflight snapshot is still available. */ }
      return {
        ...snapshot,
        lastRunId: runId, lastRunAt: at, runReceipt: { ...receipt, statusRead: "before" },
      };
    }
  }

  // ---- Run & briefing reads ----

  listRuns(multisig: Address, options: ListRunsOptions = {}): AgentRunRecord[] {
    this.#requireOffered(multisig);
    return this.store.listRuns(multisig, options);
  }

  getRun(multisig: Address, runId: string): AgentRunRecord | null {
    this.#requireOffered(multisig);
    return this.store.getRun(multisig, runId);
  }

  getRunForProposal(multisig: Address, index: U64): AgentRunRecord | null {
    this.#requireOffered(multisig);
    return this.store.getRunForProposal(multisig, index);
  }

  async listBriefings(multisig: Address, options: ListBriefingsOptions = {}): Promise<Briefing[]> {
    this.#requireOffered(multisig);
    const stored = await this.briefingStore.list(multisig, options);
    return stored.map((entry) => entry.briefing);
  }

  async latestBriefing(multisig: Address): Promise<Briefing | null> {
    this.#requireOffered(multisig);
    const stored = await this.briefingStore.latest(multisig);
    return stored ? stored.briefing : null;
  }

  async getBriefing(multisig: Address, id: string): Promise<Briefing | null> {
    this.#requireOffered(multisig);
    const stored = await this.briefingStore.get(multisig, id);
    return stored ? stored.briefing : null;
  }

  // ---- Execution, auditor, briefing, watcher triggers and schedule ----

  async runNow(multisig: Address): Promise<AgentRunRecord> {
    this.#requireOffered(multisig);
    if (!this.#keys) {
      throw new HttpError(503, "AGENT_UNAVAILABLE", "The agent key service is not configured.");
    }
    const key = this.#safeGetKey(multisig);
    if (!key) throw new HttpError(404, "AGENT_NOT_FOUND", "This squadron has no agent key.");
    if (key.paused) throw new HttpError(409, "AGENT_PAUSED", "Resume the agent before starting a run.");
    if (!this.store.getActivePolicy(multisig) && !this.getPendingPolicy(multisig)) {
      throw new HttpError(409, "POLICY_REQUIRED", "No active policy has been promoted for this squadron. Store and promote a member-signed policy before running the agent.");
    }
    try {
      const record = await this.#scheduleWatch(multisig, key.address, "runNow", { bypassMinInterval: true });
      if (!record) throw new HttpError(409, "AGENT_PAUSED", "The agent did not start a run.");
      return record;
    } catch (error) {
      if (isAgentPermissionError(error)) {
        throw new HttpError(409, error.code, error.message);
      }
      if (isAgentKeyError(error)) {
        keyErrorToHttp(error);
      }
      throw error;
    }
  }

  /**
   * Runs one proposal-auditor scan for `multisig` when its duties include `audit` and the squadron
   * is not paused. Needs no policy and no signing key. Coalesced per squadron and bounded by the
   * per-squadron minimum interval and global audit concurrency cap (AG-20).
   */
  async auditSquadron(multisig: Address, trigger = "schedule"): Promise<AuditScanResult | null> {
    this.#requireOffered(multisig);
    const key = this.#safeGetKey(multisig);
    if (key?.paused) return null;
    const duties = this.#dutiesFor(multisig, { allowImplicitAudit: true });
    if (!duties.includes("audit")) return null;
    return this.#scheduleAudit(multisig, trigger, { bypassMinInterval: true });
  }

  /**
   * Runs one briefing pass for `multisig`, serialised per squadron. Model summary stays off
   * (`useModelSummary: false`), and complete briefings are persisted to `briefingStore`.
   */
  async runBriefing(multisig: Address): Promise<RenderedBriefing> {
    this.#requireOffered(multisig);
    return this.#queueBriefing(multisig);
  }

  #queueBriefing(multisig: Address, signal?: AbortSignal): Promise<RenderedBriefing> {
    const execute = () => this.#executeBriefing(multisig, signal ?? AbortSignal.timeout(this.#pollSquadronTimeoutMs));
    const prev = this.#briefingQueues.get(multisig) ?? Promise.resolve();
    const next = prev.then(execute, execute);
    const settled = next.then(() => undefined, () => undefined);
    this.#briefingQueues.set(multisig, settled);
    settled.finally(() => {
      if (this.#briefingQueues.get(multisig) === settled) {
        this.#briefingQueues.delete(multisig);
      }
    });
    return next;
  }

  #recordTimeoutEvent(
    multisig: Address,
    trigger: string,
    deadlineMs: number,
    kind: "run" | "audit",
  ): AgentRunRecord {
    const at = this.#now();
    const runId = this.#generateRunId ? this.#generateRunId(at) : makeRunId(at);
    const activePolicy = this.store.getActivePolicy(multisig);
    const record = AgentRunRecordSchema.parse({
      runId,
      multisig,
      trigger: trigger.slice(0, 128),
      at,
      policyHash: activePolicy?.hash ?? NO_ACTIVE_POLICY_HASH,
      inputsHash: computeInputsHash([]),
      inputs: [],
      evaluations: [],
      options: [],
      status: "error",
      error: new RunTimeoutError(deadlineMs, kind).message,
    });
    this.store.appendRun({ kind: "run", record, resolution: "error" });
    return record;
  }

  #withExecContext<T>(
    ctxStore: AsyncLocalStorage<HostExecContext>,
    fn: () => Promise<T>,
    rpcCost = 0,
  ): Promise<T> {
    const ctx = ctxStore.getStore();
    if (!ctx) return fn();
    if (ctx.signal.aborted) {
      return Promise.reject(abortSignalError(ctx.signal, ctx.deadlineMs, ctx.kind));
    }
    if (rpcCost > 0 && ctx.budget && !ctx.budget.tryConsume(rpcCost)) {
      const exhausted = ctx.budget.lastExhausted?.();
      if (exhausted) {
        return Promise.reject(new RunRpcBudgetError(exhausted.maxCalls, exhausted.usedCalls, undefined, {
          scope: exhausted.scope,
          ...(exhausted.nextWindowAt !== undefined ? { nextWindowAt: exhausted.nextWindowAt } : {}),
        }));
      }
      return Promise.reject(new RunRpcBudgetError(ctx.budget.maxCalls, ctx.budget.usedCalls, undefined, {
        ...(ctx.budget.scope !== undefined ? { scope: ctx.budget.scope } : {}),
        ...(ctx.budget.resetAt ? { nextWindowAt: ctx.budget.resetAt() } : {}),
      }));
    }
    return raceWithSignal(fn(), ctx.signal, ctx.deadlineMs, ctx.kind);
  }

  #wrapRpcForContext<T extends object>(rpc: T, ctxStore: AsyncLocalStorage<HostExecContext>): T {
    return new Proxy(rpc, {
      get: (target, prop) => {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        const cost = prop === "readVerified" ? 2 : 1;
        return (...args: unknown[]) => {
          const active = this.#auditContext.getStore() ? this.#auditContext : ctxStore;
          return this.#withExecContext(active, () => Promise.resolve(value.apply(target, args)), cost);
        };
      },
    });
  }

  #wrapAuditRpc(rpc: AuditReadOnlyRpc): AuditReadOnlyRpc {
    const wrap = <T>(fn: () => Promise<T>, cost: number) => this.#withExecContext(this.#auditContext, fn, cost);
    return {
      getAccount: (address, o) => wrap(() => rpc.getAccount(address, o), 1),
      getAccounts: (addresses, o) => wrap(() => rpc.getAccounts(addresses, o), 1),
      readVerified: (addresses, o) => wrap(() => rpc.readVerified(addresses, o), 2),
      getProgramAccounts: (programId, filters, o) => wrap(() => rpc.getProgramAccounts(programId, filters, o), 1),
      ...(rpc.getLatestBlockhash ? { getLatestBlockhash: (o) => wrap(() => rpc.getLatestBlockhash!(o), 1) } : {}),
      ...(rpc.simulate ? { simulate: (txB64, o) => wrap(() => rpc.simulate!(txB64, o), 1) } : {}),
    };
  }

  #scheduleWatch(
    multisig: Address,
    agentKey: Address,
    trigger: string,
    options: { bypassMinInterval?: boolean } = {},
  ): Promise<AgentRunRecord | null> {
    const squadronBudget = this.#squadronBudgetFor(multisig);
    const timeoutState = { recorded: false };
    return this.#watchCoalescer.enqueue(
      multisig,
      trigger,
      (activeTrigger, signal) =>
        this.#watchContext.run(
          { signal, deadlineMs: this.#runDeadlineMs, kind: "run", budget: squadronBudget },
          () => this.#runnerFor(multisig, agentKey).run(
            activeTrigger as Parameters<AgentRunner["run"]>[0],
            { signal, deadlineMs: this.#runDeadlineMs, timeoutState },
          ),
        ),
      {
        ...options,
        onTimeout: (activeTrigger, deadlineMs) => {
          if (timeoutState.recorded) return null;
          timeoutState.recorded = true;
          return this.#recordTimeoutEvent(multisig, activeTrigger, deadlineMs, "run");
        },
      },
    );
  }

  #scheduleAudit(
    multisig: Address,
    trigger: string,
    options: { bypassMinInterval?: boolean; detail?: string } = {},
  ): Promise<AuditScanResult | null> {
    const index = watcherProposalIndex(options.detail);
    if (index) {
      // Retain the oldest exact hints across a burst. The ordinary scan already covers recent rows.
      const hints = this.#watcherAuditHints.get(multisig) ?? new Set<string>();
      hints.add(index);
      if (hints.size > MAX_WATCHER_AUDIT_HINTS) {
        hints.delete([...hints].reduce((a, b) => BigInt(a) > BigInt(b) ? a : b));
      }
      this.#watcherAuditHints.set(multisig, hints);
    }
    const squadronBudget = this.#squadronBudgetFor(multisig);
    return this.#auditCoalescer.enqueue(
      multisig,
      trigger,
      (activeTrigger, signal) =>
        this.#auditContext.run(
          { signal, deadlineMs: this.#auditDeadlineMs, kind: "audit", budget: squadronBudget },
          async () => {
            const key = this.#safeGetKey(multisig);
            if (key?.paused || !this.#dutiesFor(multisig, { allowImplicitAudit: true }).includes("audit")) return null;
            const auditor = await this.#auditorFor(multisig);
            if (!auditor) return null;
            const hints = this.#watcherAuditHints.get(multisig);
            this.#watcherAuditHints.delete(multisig);
            return auditor.scan(activeTrigger, hints ? [...hints] : []);
          },
        ),
      {
        ...options,
        onTimeout: (activeTrigger, deadlineMs) => {
          this.#recordTimeoutEvent(multisig, `audit.timeout:${activeTrigger}`, deadlineMs, "audit");
          return null;
        },
      },
    );
  }

  /**
   * Enqueues a watcher trigger event without blocking the caller (so a slow run never blocks the
   * watcher loop). Checks `AGENT_SQUADRONS` first so unlisted squadrons consume nothing.
   */
  enqueueWatcherEvent(event: WatcherTriggerEvent): void {
    if (!this.#allowedSquadrons.has(event.multisig)) return;
    const key = this.#safeGetKey(event.multisig);
    if (key?.paused) return;
    const duties = this.#dutiesFor(event.multisig, { allowImplicitAudit: event.kind === "watcher.proposal" });
    if (event.kind === "watcher.proposal" && duties.includes("audit")) {
      void this.#scheduleAudit(event.multisig, "watcher.proposal", { detail: event.detail }).catch(() => undefined);
    }
    if (this.#keys && key && duties.includes("watch") && (this.store.getActivePolicy(event.multisig) || this.getPendingPolicy(event.multisig))) {
      const trigger = event.detail ? `${event.kind}:${event.detail}` : event.kind;
      void this.#scheduleWatch(event.multisig, key.address, trigger).catch(() => undefined);
    }
  }

  /**
   * Handles a watcher event for a squadron: checks `AGENT_SQUADRONS` first so unlisted squadrons
   * consume nothing.
   */
  async handleWatcherEvent(event: WatcherTriggerEvent): Promise<AgentRunRecord | null> {
    if (!this.#allowedSquadrons.has(event.multisig)) return null;
    const key = this.#safeGetKey(event.multisig);
    if (key?.paused) return null;
    const duties = this.#dutiesFor(event.multisig, { allowImplicitAudit: event.kind === "watcher.proposal" });

    let auditRecord: AgentRunRecord | null = null;
    if (event.kind === "watcher.proposal" && duties.includes("audit")) {
      try {
        const auditRes = await this.#scheduleAudit(event.multisig, "watcher.proposal", { detail: event.detail });
        auditRecord = auditRes?.audited.at(-1)?.record ?? null;
      } catch {
        // Isolate audit errors so watch-duty triggers still proceed cleanly.
      }
    }

    if (this.#keys && key && duties.includes("watch") && (this.store.getActivePolicy(event.multisig) || this.getPendingPolicy(event.multisig))) {
      const trigger = event.detail ? `${event.kind}:${event.detail}` : event.kind;
      const watchRecord = await this.#scheduleWatch(event.multisig, key.address, trigger);
      return watchRecord ?? auditRecord;
    }

    return auditRecord;
  }

  /**
   * Runs one fair, bounded scheduled pass over every known unpaused squadron (AG-20):
   * - Rotates the starting squadron round-robin across polls.
   * - Runs up to `pollConcurrency` squadrons in parallel and skips squadrons whose watch or audit
   *   slot is already busy, so a busy squadron never delays the rest.
   * - Bounds each squadron's poll turn by `pollSquadronTimeoutMs` (default 15 s) so one slow
   *   squadron cannot stall other squadrons beyond that bound.
   */
  async pollAll(): Promise<AgentHostPollResult> {
    const result: AgentHostPollResult = { squadrons: 0, proposed: 0, advised: 0, errors: [] };
    if (this.#allowedSquadronList.length === 0) return result;
    const known = this.#knownSquadrons();
    if (known.length === 0) return result;
    const offset = this.#pollCursor % known.length;
    this.#pollCursor = (offset + 1) % known.length;
    const ordered = offset === 0 ? known : [...known.slice(offset), ...known.slice(0, offset)];

    const pollOne = async (multisig: Address): Promise<void> => {
      const key = this.#safeGetKey(multisig);
      if (key?.paused) return;
      const duties = this.#dutiesFor(multisig);
      let timedOut = false;
      let watchAttempted = false;
      const briefing = new AbortController();

      const work = (async () => {
        if (
          this.#keys
          && key
          && duties.includes("watch")
          && (this.store.getActivePolicy(multisig) || this.getPendingPolicy(multisig))
          && !this.#watchCoalescer.isBusy(multisig)
        ) {
          watchAttempted = true;
          try {
            const record = await this.#scheduleWatch(multisig, key.address, "schedule");
            if (timedOut) return;
            if (record !== null) {
              result.squadrons++;
              if (record.status === "proposed") result.proposed++;
              else if (record.status === "advised") result.advised++;
              else if (record.status === "error" || record.status === "refused-by-guard") result.errors.push(multisig);
            }
          } catch {
            if (!timedOut) {
              result.squadrons++;
              result.errors.push(multisig);
            }
          }
        }

        if (timedOut || this.#safeGetKey(multisig)?.paused) return;
        if (duties.includes("audit") && !this.#auditCoalescer.isBusy(multisig)) {
          try {
            await this.#scheduleAudit(multisig, "schedule");
          } catch {
            // Audit failures are isolated per squadron and must not halt the schedule loop.
          }
        }

        if (timedOut || this.#safeGetKey(multisig)?.paused) return;
        if (duties.includes("briefing") && this.#dutiesFor(multisig).includes("briefing")) {
          try {
            await this.#maybeRunScheduledBriefing(multisig, briefing.signal);
          } catch {
            // Briefing failures are isolated per squadron and must not halt the schedule loop.
          }
        }
      })();

      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), this.#pollSquadronTimeoutMs);
        timer.unref();
      });
      try {
        const outcome = await Promise.race([work.then(() => "done" as const), timeoutPromise]);
        if (outcome === "timeout") {
          timedOut = true;
          briefing.abort();
          if (watchAttempted) {
            result.squadrons++;
            result.errors.push(multisig);
          }
          // Detach safely: the underlying slot remains tracked in coalescers for `drain()` / `isBusy()`.
          void work.catch(() => undefined);
        }
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };

    let nextIndex = 0;
    const workerCount = Math.min(this.#pollConcurrency, ordered.length);
    const workers = Array.from({ length: workerCount }, async () => {
      for (;;) {
        const i = nextIndex++;
        if (i >= ordered.length) return;
        await pollOne(ordered[i]!);
      }
    });
    await Promise.all(workers);
    return result;
  }

  /**
   * Verifies on-chain Initiate-only permissions for a squadron before starting; throws `AgentPermissionError`
   * if the key holds Vote or Execute or is not a member.
   */
  async verifySquadron(multisig: Address): Promise<SquadronSnapshot> {
    this.#requireOffered(multisig);
    if (!this.#keys) throw new HttpError(503, "AGENT_UNAVAILABLE", "The agent key service is not configured.");
    const key = this.#safeGetKey(multisig);
    if (!key) throw new HttpError(404, "AGENT_NOT_FOUND", "This squadron has no agent key.");
    return this.#runnerFor(multisig, key.address).verifyStart();
  }

  /**
   * Starts the background schedule for all active squadrons. Refuses to start if any explicitly listed
   * target squadron has an overprivileged agent key on chain.
   */
  async start(options: {
    intervalMs?: number;
    squadrons?: readonly Address[];
    onPoll?: (result: AgentHostPollResult) => void;
    onError?: (error: unknown) => void;
  } = {}): Promise<RunnerScheduleHandle> {
    const intervalMs = options.intervalMs ?? DEFAULT_SCHEDULE_INTERVAL_MS;
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 100) {
      throw new RangeError("intervalMs must be a safe integer of at least 100 ms");
    }
    if (this.#schedule) throw new Error("Agent host schedule is already running.");
    if (options.squadrons) {
      for (const multisig of options.squadrons) {
        await this.verifySquadron(multisig);
      }
    }

    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let active: Promise<void> | undefined;

    const tick = () => {
      active = this.pollAll()
        .then((res) => {
          try { options.onPoll?.(res); } catch { /* Diagnostics must not stop scheduling. */ }
        }, (err) => {
          try { options.onError?.(err); } catch { /* Diagnostics must not stop scheduling. */ }
        })
        .then(() => {
          if (!stopped) {
            timer = setTimeout(tick, intervalMs);
            timer.unref();
          }
        });
    };
    tick();

    const handle: RunnerScheduleHandle = {
      close: async () => {
        stopped = true;
        if (timer !== undefined) clearTimeout(timer);
        await active;
        await this.drain();
        this.#schedule = undefined;
      },
    };
    this.#schedule = handle;
    return handle;
  }

  async drain(): Promise<void> {
    await Promise.all([
      this.#watchCoalescer.drain(),
      this.#auditCoalescer.drain(),
      ...[...this.#runners.values()].map((r) => r.drain()),
      ...[...this.#auditors.values()].map((entry) => entry.auditor.drain()),
      ...[...this.#briefingQueues.values()].map((q) => q.catch(() => undefined)),
    ]);
  }

  async close(): Promise<void> {
    await this.#schedule?.close();
    await this.drain();
  }

  // ---- Internal helpers ----

  #knownSquadrons(): Address[] {
    if (this.#allowedSquadrons.size === 0) return [];
    const set = new Set<Address>();
    const addIfOffered = (ms: Address): void => {
      if (this.#allowedSquadrons.has(ms)) set.add(ms);
    };
    if (this.#keys) {
      for (const key of this.#keys.list()) addIfOffered(key.multisig);
    }
    for (const ms of this.store.listProfileMultisigs()) addIfOffered(ms);
    for (const ms of this.store.listPolicyMultisigs()) addIfOffered(ms);
    if (this.#auditSquadrons) {
      for (const ms of this.#auditSquadrons()) addIfOffered(ms);
    }
    return [...set].sort();
  }

  #dutiesFor(multisig: Address, options: { allowImplicitAudit?: boolean } = {}): readonly AgentDuty[] {
    // A combined resume/settings + run must not start scheduled work until the run succeeds.
    if (this.#provisionalSettings.has(multisig)) return [];
    const profile = this.store.getProfile(multisig);
    if (profile) return profile.duties;
    if (this.#safeGetKey(multisig) || this.store.getActivePolicy(multisig) || this.getPendingPolicy(multisig)) return DEFAULT_AGENT_DUTIES;
    if (this.#hasAuditSubscriber) {
      return this.#hasAuditSubscriber(multisig) ? ["audit"] : [];
    }
    return options.allowImplicitAudit ? ["audit"] : [];
  }

  async #resolveAuditCoingecko(): Promise<CoinGeckoTokenSource | undefined> {
    if (this.#auditCoingeckoResolved) return this.#resolvedAuditCoingecko;
    const src = this.#auditCoingeckoSource;
    if (!src) {
      this.#auditCoingeckoResolved = true;
      return undefined;
    }
    if (typeof src === "function") {
      try {
        this.#resolvedAuditCoingecko = await src();
        this.#auditCoingeckoResolved = true;
      } catch {
        return undefined;
      }
      return this.#resolvedAuditCoingecko;
    }
    this.#resolvedAuditCoingecko = src;
    this.#auditCoingeckoResolved = true;
    return this.#resolvedAuditCoingecko;
  }

  async #auditorFor(multisig: Address): Promise<ProposalAuditor | null> {
    if (!isValidHttpsOrigin(this.#webOrigin)) return null;
    const agentKey = this.#safeGetKey(multisig)?.address;
    const existing = this.#auditors.get(multisig);
    if (existing && existing.agentKey === agentKey) return existing.auditor;

    const cgTokens = await this.#resolveAuditCoingecko();
    const rawAuditMarket: AuditMarketSource | undefined = this.#market ?? this.#coingecko;
    const auditMarket: AuditMarketSource | undefined = rawAuditMarket
      ? {
          prices: (mints) => this.#withExecContext(this.#auditContext, () => rawAuditMarket.prices(mints)),
          pools: (mint) => this.#withExecContext(this.#auditContext, () => rawAuditMarket.pools(mint)),
        }
      : undefined;
    const auditor = createProposalAuditor({
      multisig,
      rpc: this.#wrapAuditRpc(this.#auditRpc),
      store: this.store,
      notify: this.#auditNotify,
      webOrigin: this.#webOrigin,
      ...(agentKey ? { agentKeys: [agentKey] } : {}),
      treasury: async (snapshot) => {
        const source = this.#source;
        const read = await this.#withExecContext(this.#auditContext, () => readTreasury({
          snapshot: async () => snapshot,
          balances: s => source.balances(s),
          positions: s => source.positions(s),
          ...(source.balancesWithEvidence ? { balancesWithEvidence: source.balancesWithEvidence.bind(source) } : {}),
          ...(source.positionsWithEvidence ? { positionsWithEvidence: source.positionsWithEvidence.bind(source) } : {}),
        }, multisig, this.#now));
        const raw = read.balances.filter(b => b.amount !== "0");
        const held = [...new Set(raw.filter(b => !b.price).map(b => b.asset.mint))];
        const prices = held.length && auditMarket ? await auditMarket.prices(held) : {};
        const balances = raw.map(b => {
          const price = b.price ?? prices[b.asset.mint];
          return price ? { ...b, price } : b;
        });
        return { balances, positions: read.positions, observedAt: read.observedAt,
          ...(read.idleEquity !== undefined ? { idleEquity: read.idleEquity } : {}) };
      },
      policy: () => this.store.getActivePolicy(multisig),
      ...(auditMarket ? { market: auditMarket } : {}),
      ...(this.#venues.length > 0 ? { venues: this.#venues } : {}),
      ...(cgTokens ? { coingecko: cgTokens } : {}),
      ...(this.#coingeckoGate !== undefined ? { coingeckoGate: this.#coingeckoGate } : {}),
      ...(this.#cmc ? { cmc: this.#cmc } : {}),
      ...(this.#auditLoadProposals
        ? { loadProposals: (rpc, m, o) => this.#withExecContext(this.#auditContext, () => this.#auditLoadProposals!(rpc, m, o)) }
        : {}),
      ...(this.#auditLoadSquadron
        ? { loadSquadron: (rpc, m) => this.#withExecContext(this.#auditContext, () => this.#auditLoadSquadron!(rpc, m)) }
        : {}),
      ...(this.#auditTokenCheckOptions ? { tokenCheckOptions: this.#auditTokenCheckOptions } : {}),
      ...(this.#auditSimulate !== undefined ? { simulate: this.#auditSimulate } : {}),
      isPaused: () => this.#safeGetKey(multisig)?.paused === true ||
        !this.#dutiesFor(multisig, { allowImplicitAudit: true }).includes("audit"),
      now: this.#now,
    });
    this.#auditors.set(multisig, { auditor, agentKey });
    return auditor;
  }

  #briefingMarket(): MarketData | null {
    if (this.#coingecko) return this.#coingecko;
    if (isCompositeMarket(this.#market)) {
      const composite = this.#market;
      const cgAttr = composite.attributions().find((a) => a.provider === "coingecko");
      const cmcAttr = composite.attributions().find((a) => a.provider === "cmc");
      const id = cgAttr ? "coingecko" : cmcAttr ? "cmc" : "keyless";
      return {
        id,
        ...(cgAttr ? { attribution: { text: cgAttr.text, url: cgAttr.url } } : {}),
        prices: (mints) => composite.prices(mints),
        pools: (mint) => composite.pools(mint),
        history: (mint, range) => composite.history(mint, range),
        tokenInfo: (mint) => composite.tokenInfo(mint),
      };
    }
    const source = this.#market;
    if (source && "id" in source && "history" in source && "tokenInfo" in source &&
        (source.id === "keyless" || source.id === "coingecko" || source.id === "cmc") &&
        typeof source.history === "function" && typeof source.tokenInfo === "function") return source as MarketData;
    return null;
  }

  #extractAuditChecks(multisig: Address, since: UnixMs | null, at: UnixMs): BriefingAuditCheck[] {
    const checks: BriefingAuditCheck[] = [];
    for (const event of this.store.readEvents(multisig)) {
      if (event.kind !== "run" || event.resolution !== "advised") continue;
      const txIndex = parseAuditProposalKey(event.breachKey) ?? parseAuditRunId(event.record.runId);
      if (txIndex === null) continue;
      if (event.record.at > at) continue;
      if (since !== null && event.record.at <= since) continue;
      const rawVerdict = event.record.inputs.find((i) => i.name === "audit.verdict")?.value;
      const verdict: FindingVerdict | undefined =
        rawVerdict === "pass" || rawVerdict === "review" || rawVerdict === "stop" ? rawVerdict : undefined;
      checks.push({
        runId: event.record.runId,
        multisig,
        at: event.record.at,
        transactionIndex: txIndex,
        ...(verdict ? { verdict } : {}),
      });
    }
    return checks;
  }

  async #maybeRunScheduledBriefing(multisig: Address, signal: AbortSignal): Promise<RenderedBriefing | null> {
    const now = this.#now();
    const latest = await this.briefingStore.latest(multisig);
    if (signal.aborted) return null;
    if (latest && now - latest.briefing.at < this.#briefingIntervalMs) return null;
    const lastAttempt = this.#lastBriefingAttempt.get(multisig);
    if (lastAttempt !== undefined && now - lastAttempt < Math.min(60_000, this.#briefingIntervalMs)) return null;
    this.#lastBriefingAttempt.set(multisig, now);
    this.#requireOffered(multisig);
    return this.#queueBriefing(multisig, signal);
  }

  async #executeBriefing(multisig: Address, signal: AbortSignal): Promise<RenderedBriefing> {
    signal.throwIfAborted();
    return runBriefingDuty({
      multisig,
      source: this.#source,
      market: this.#briefingMarket(),
      isPaused: () => signal.aborted || this.#safeGetKey(multisig)?.paused === true ||
        (this.store.getProfile(multisig)?.duties.includes("briefing") === false),
      policy: () => this.store.getActivePolicy(multisig),
      proposals: async (snapshot) => {
        signal.throwIfAborted();
        if (this.#briefingProposals) return this.#briefingProposals(multisig, snapshot);
        if (!snapshot) return null;
        // Keep recent activity small while counting every decision, even a surviving old approval.
        return loadProposalHistory(this.#rpc, multisig, {
          mode: { recent: 50 }, signal,
          minContextSlot: snapshot.slot, expectedTransactionIndex: snapshot.transactionIndex,
        });
      },
      auditStore: this.store,
      audits: (since, at) => this.#extractAuditChecks(multisig, since, at),
      briefingStore: this.briefingStore,
      useModelSummary: false,
      now: this.#now,
    });
  }

  async #readVerifiedMultisigSnapshot(multisig: Address, agentKey?: Address): Promise<SquadronSnapshot> {
    let verified: Awaited<ReturnType<RpcClient["readVerified"]>>;
    try {
      verified = await this.#rpc.readVerified([multisig]);
    } catch {
      throw new HttpError(503, "SQUADRON_UNAVAILABLE", "The squadron snapshot could not be read from chain.");
    }
    const { accounts, read } = verified;
    const [first, second] = read.endpoints;
    if (
      !read.match
      || read.endpoints.length !== 2
      || !first
      || !second
      || first.replace(/\/$/, "") === second.replace(/\/$/, "")
    ) {
      throw new HttpError(503, "ENDPOINT_MISMATCH", "The two RPC endpoints disagree on the multisig account.");
    }
    const info = accounts[0];
    if (!info || info.address !== multisig) {
      throw new HttpError(503, "SQUADRON_UNAVAILABLE", "The squadron snapshot could not be read from chain.");
    }
    const dataHash = createHash("sha256")
      .update(Buffer.from([1]))
      .update(Buffer.from(info.dataB64, "base64"))
      .digest("hex");
    if (!read.accounts.some((a) => a.address === info.address && a.slot === info.slot && a.dataHash === dataHash)) {
      throw new HttpError(503, "ENDPOINT_MISMATCH", "The two RPC endpoints did not return a valid multisig receipt.");
    }
    try {
      return squadronSnapshot(info, [], [], agentKey ? [agentKey] : []);
    } catch {
      throw new HttpError(503, "SQUADRON_UNAVAILABLE", "The squadron snapshot could not be decoded from chain.");
    }
  }

  #safeGetKey(multisig: Address): AgentKeyInfo | null {
    if (!this.#keys) return null;
    try {
      return this.#keys.get(multisig);
    } catch (error) {
      keyErrorToHttp(error);
    }
  }

  #runnerFor(multisig: Address, agentKey: Address): AgentRunner {
    const existing = this.#runners.get(multisig);
    if (existing && existing.agentKey === agentKey) return existing;

    const signStep: DraftStepSigner = async (step, transactionBuffer) => {
      if (!this.#keys) throw new HttpError(503, "AGENT_UNAVAILABLE", "The agent key service is not configured.");
      const verifyOptions: VerifyOptions = transactionBuffer === undefined
        ? step.options
        : { ...step.options, transactionBuffer };
      return this.#keys.signProposal(multisig, step.prepared, step.intent, verifyOptions);
    };

    const runner = createAgentRunner({
      multisig,
      agentKey,
      rpc: this.#rpc,
      ...(this.#secondaryRpc ? { secondaryRpc: this.#secondaryRpc } : {}),
      source: this.#source,
      readVaultIndexes: this.#readVaultIndexes,
      policy: () => this.store.getActivePolicy(multisig),
      noActivePolicyReason: async (snapshot) => {
        const pending = this.store.getPendingPolicy(multisig, this.#now());
        if (!pending) return null;
        const pendingCoSigs = this.store.listPendingPolicySignatures(multisig, pending.policy.hash);
        const pendingApproval = await checkPolicyThreshold(pending.policy, {
          multisig,
          snapshot,
          coSignatures: pendingCoSigs,
        });
        if (pendingApproval.state === "waitingForSignatures") {
          return `No active policy: proposing is disabled until a policy is explicitly promoted (pending v${pending.policy.version}: ${pendingApproval.message}).`;
        }
        if (pendingApproval.state === "approved") {
          return `No active policy: proposing is disabled because pending v${pending.policy.version} has not been explicitly promoted (an on-chain threshold change never promotes a pending policy).`;
        }
        return `No active policy: proposing is disabled until human voting members sign and promote a policy (pending v${pending.policy.version}: ${pendingApproval.message}).`;
      },
      policySignatures: (policy) => this.store.listActivePolicySignatures(multisig, policy.hash),
      coingecko: this.#coingecko,
      ...(this.#swap ? { swap: this.#swap } : {}),
      ...(this.#venues.length > 0 ? { hedge: (now) => ({ venues: this.#venues, ctx: { rpc: this.#rpc, now } }) } : {}),
      llm: this.#llm,
      store: this.store,
      signStep,
      ...(this.#builders ? { builders: this.#builders } : {}),
      ...(this.#proposals ? { proposals: this.#proposals } : {}),
      ...(this.#executeSignature
        ? {
            executeSignature: (index, hint) => {
              const fn = this.#executeSignature!;
              if (typeof (fn as VerifiedExecuteSignatureLookup).inspect === "function") {
                return (fn as VerifiedExecuteSignatureLookup).inspect(multisig, index, hint);
              }
              return fn(multisig, index, hint);
            },
          }
        : {}),
      runDeadlineMs: this.#runDeadlineMs,
      runRpcCallBudget: this.#runRpcCallBudget,
      lookupRpcCallBudget: this.#lookupRpcCallBudget,
      lookupMaxSignaturesPerProposal: this.#lookupMaxSignaturesPerProposal,
      undecidedExecuteMaxRetries: this.#undecidedExecuteMaxRetries,
      hostRpcBudget: this.#squadronBudgetFor(multisig),
      isPaused: trigger => {
        const key = this.#safeGetKey(multisig);
        return !key || key.address !== agentKey || key.paused ||
          (trigger !== "runNow" && !this.#dutiesFor(multisig).includes("watch"));
      },
      // AgentHost's SquadronCoalescer enforces minRunIntervalMs and global concurrency caps (AG-20).
      minRunIntervalMs: 0,
      ...(this.#toolsConfig ? { toolsConfig: this.#toolsConfig } : {}),
      onNotify: async (event: AgentRunnerNotification) => {
        if (!this.#publishNotification) return;
        const baseBody = describePush(event.type, {
          ...(event.index !== undefined ? { index: event.index } : {}),
        }).lines.join("\n");
        const skipChainReads = event.eventId.startsWith("agent-budget-spent:");
        const policyLine = await this.#formatPolicyAlertLine(event.multisig, { skipChainReads });
        const parts = [baseBody];
        if (event.type === "policy.breach" && event.reason.trim().length > 0) {
          parts.push(event.reason.trim());
        }
        if (policyLine) parts.push(policyLine);
        const body = parts.join("\n").slice(0, 2000);
        await this.#publishNotification({
          type: event.type,
          multisig: event.multisig,
          ...(event.index !== undefined ? { index: event.index } : {}),
          eventId: event.eventId,
          severity: event.severity,
          body,
        });
      },
      now: this.#now,
      ...(this.#generateRunId ? { generateRunId: this.#generateRunId } : {}),
      ...(this.#confirmTimeoutMs !== undefined ? { confirmTimeoutMs: this.#confirmTimeoutMs } : {}),
      ...(this.#confirmPollMs !== undefined ? { confirmPollMs: this.#confirmPollMs } : {}),
      verifyPermissionsOnChain: this.#verifyPermissionsOnChain,
      ...(this.#hooks ? { hooks: this.#hooks } : {}),
    });
    this.#runners.set(multisig, runner);
    return runner;
  }

  async #formatPolicyAlertLine(multisig: Address, options: { skipChainReads?: boolean } = {}): Promise<string | null> {
    const now = this.#now();
    const active = this.store.getActivePolicy(multisig);
    const pending = this.store.getPendingPolicy(multisig, now);
    if (!active && !pending) return null;
    const activePart = active ? `Active policy: v${active.version}.` : "Active policy: none.";
    if (!pending) {
      return `${activePart} Pending policy: none.`;
    }
    if (options.skipChainReads) {
      return `${activePart} Pending policy: v${pending.policy.version}.`;
    }
    const keyInfo = this.#safeGetKey(multisig);
    let pendingDetail = "signatures unverified";
    try {
      const snapshot = await this.#readVerifiedMultisigSnapshot(multisig, keyInfo?.address);
      const coSignatures = this.store.listPendingPolicySignatures(multisig, pending.policy.hash);
      const approval = await checkPolicyThreshold(pending.policy, { multisig, snapshot, coSignatures });
      pendingDetail = approval.message;
    } catch {
      pendingDetail = "signatures unverified";
    }
    return `${activePart} Pending policy: v${pending.policy.version} (${pendingDetail}).`;
  }

  async #buildView(
    multisig: Address,
    key: AgentKeyInfo,
    options: { assumeNotMember?: boolean; skipChainReads?: boolean; principal?: Address; requireProposer?: boolean } = {},
  ): Promise<AgentStateView> {
    const providerInfo = viewProvider(this.#llm);

    let rentLamports: U64 = "0";
    let isInitiateOnlyMember = false;
    let verifiedSnapshot: SquadronSnapshot | null = null;
    const skipChain = options.assumeNotMember === true || options.skipChainReads === true;
    if (!skipChain) {
      try {
        verifiedSnapshot = await this.#readVerifiedMultisigSnapshot(multisig, key.address);
        const account = await this.#rpc.getAccount(key.address, { minContextSlot: verifiedSnapshot.slot });
        if (account !== null) {
          if (!account || account.address !== key.address || !Number.isSafeInteger(account.slot)
              || account.slot < verifiedSnapshot.slot) throw new Error("Invalid rent account");
          rentLamports = U64Schema.parse(account.lamports);
        }
        isInitiateOnlyMember = verifiedSnapshot.members.some(member =>
          member.key === key.address && member.initiate && !member.vote && !member.execute);
      } catch {
        throw new HttpError(503, "SQUADRON_UNAVAILABLE", "Agent membership and balance could not be verified.");
      }
    }

    if (options.principal !== undefined && !verifiedSnapshot?.members.some(m =>
      m.key === options.principal && m.kind === "human")) {
      throw new HttpError(403, "NOT_A_MEMBER", "A current squadron member is required.");
    }
    if (options.requireProposer && !isInitiateOnlyMember) {
      const member = verifiedSnapshot?.members.find(m => m.key === key.address);
      const elevated = member && (member.vote || member.execute);
      throw new HttpError(409, elevated ? "AGENT_OVERPRIVILEGED" : "AGENT_NOT_MEMBER",
        "The agent needs Propose permission only. Check the current squadron membership.");
    }

    let policyApproval: AgentPolicyApproval | undefined;
    let pendingPolicyApproval: PendingPolicyApproval | null | undefined;
    let policySummary: AgentPolicySummary | undefined;
    if (!skipChain) {
      const activePolicy = this.store.getActivePolicy(multisig);
      const pendingRecord = this.store.getPendingPolicy(multisig, this.#now());
      let pendingRemaining: number | null = null;
      let pendingValid: number | null = null;
      let pendingThreshold: number | null = null;
      let pendingMessage: string | null = null;
      pendingPolicyApproval = null;

      if (pendingRecord) {
        if (!verifiedSnapshot) {
          pendingMessage = "Could not verify pending policy signatures across two RPC endpoints.";
        } else {
          const pendingCoSigs = this.store.listPendingPolicySignatures(multisig, pendingRecord.policy.hash);
          const pApproval = await checkPolicyThreshold(pendingRecord.policy, {
            multisig,
            snapshot: verifiedSnapshot,
            coSignatures: pendingCoSigs,
          });
          if (pApproval.state === "waitingForSignatures") {
            pendingRemaining = pApproval.remainingSignatures;
            pendingValid = pApproval.validSignatures;
            pendingThreshold = pApproval.threshold;
            pendingMessage = pApproval.message;
            pendingPolicyApproval = {
              state: "waitingForSignatures",
              policyHash: pendingRecord.policy.hash,
              version: pendingRecord.policy.version,
              signedBy: pendingRecord.policy.signedBy,
              threshold: pApproval.threshold,
              validSignatures: pApproval.validSignatures,
              remainingSignatures: pApproval.remainingSignatures,
              signers: pApproval.signers,
              storedAt: pendingRecord.storedAt,
              expiresAt: pendingRecord.expiresAt,
              message: pApproval.message,
            };
          } else {
            pendingRemaining = pApproval.remainingSignatures;
            pendingValid = pApproval.validSignatures;
            pendingThreshold = pApproval.threshold;
            pendingMessage = pApproval.message;
          }
        }
      }

      if (!activePolicy && !pendingRecord) {
        policyApproval = { state: "noPolicy" };
      } else if (activePolicy) {
        if (!verifiedSnapshot) {
          policyApproval = {
            state: "unverified",
            policyHash: activePolicy.hash,
            version: activePolicy.version,
            message: "Could not verify policy signatures across two RPC endpoints.",
          };
        } else {
          const coSignatures = this.store.listActivePolicySignatures(multisig, activePolicy.hash);
          const approval = await checkPolicyThreshold(activePolicy, {
            multisig,
            snapshot: verifiedSnapshot,
            coSignatures,
          });
          if (approval.state === "approved") {
            policyApproval = {
              state: "approved",
              policyHash: activePolicy.hash,
              version: activePolicy.version,
              threshold: approval.threshold,
              validSignatures: approval.validSignatures,
              remainingSignatures: 0,
              signers: approval.signers,
              message: approval.message,
            };
          } else if (approval.state === "waitingForSignatures") {
            policyApproval = {
              state: "waitingForSignatures",
              policyHash: activePolicy.hash,
              version: activePolicy.version,
              threshold: approval.threshold,
              validSignatures: approval.validSignatures,
              remainingSignatures: approval.remainingSignatures,
              signers: approval.signers,
              message: `Active policy v${activePolicy.version} suspended (${approval.message}); sign and promote a new policy version.`,
            };
          } else {
            policyApproval = {
              state: "invalid",
              policyHash: activePolicy.hash,
              version: activePolicy.version,
              code: approval.code,
              message: `Active policy v${activePolicy.version} suspended (${approval.code}): sign and promote a new policy version (${approval.message}).`,
            };
          }
        }
      } else if (pendingRecord) {
        if (!verifiedSnapshot) {
          policyApproval = {
            state: "unverified",
            policyHash: pendingRecord.policy.hash,
            version: pendingRecord.policy.version,
            message: "Could not verify policy signatures across two RPC endpoints.",
          };
        } else if (pendingPolicyApproval) {
          policyApproval = {
            state: "waitingForSignatures",
            policyHash: pendingPolicyApproval.policyHash,
            version: pendingPolicyApproval.version,
            threshold: pendingPolicyApproval.threshold,
            validSignatures: pendingPolicyApproval.validSignatures,
            remainingSignatures: pendingPolicyApproval.remainingSignatures,
            signers: pendingPolicyApproval.signers,
            message: pendingPolicyApproval.message,
          };
        } else {
          const pendingCoSigs = this.store.listPendingPolicySignatures(multisig, pendingRecord.policy.hash);
          const approval = await checkPolicyThreshold(pendingRecord.policy, {
            multisig,
            snapshot: verifiedSnapshot,
            coSignatures: pendingCoSigs,
          });
          if (approval.state === "approved") {
            // AG-18: never report a never-promoted pending policy as approved.
            policyApproval = {
              state: "unverified",
              policyHash: pendingRecord.policy.hash,
              version: pendingRecord.policy.version,
              message: `Pending policy v${pendingRecord.policy.version} has not been explicitly promoted; an on-chain threshold change never promotes a pending policy automatically.`,
            };
          } else if (approval.state === "waitingForSignatures") {
            policyApproval = {
              state: "waitingForSignatures",
              policyHash: pendingRecord.policy.hash,
              version: pendingRecord.policy.version,
              threshold: approval.threshold,
              validSignatures: approval.validSignatures,
              remainingSignatures: approval.remainingSignatures,
              signers: approval.signers,
              message: approval.message,
            };
          } else {
            policyApproval = {
              state: "invalid",
              policyHash: pendingRecord.policy.hash,
              version: pendingRecord.policy.version,
              code: approval.code,
              message: approval.message,
            };
          }
        }
      }

      policySummary = {
        activeVersion: activePolicy?.version ?? null,
        activePolicyHash: activePolicy?.hash ?? null,
        pendingVersion: pendingRecord?.policy.version ?? null,
        pendingPolicyHash: pendingRecord?.policy.hash ?? null,
        pendingRemainingSignatures: pendingRemaining,
        pendingValidSignatures: pendingValid,
        pendingThreshold: pendingThreshold,
        pendingMessage,
      };
    }

    const current = skipChain ? key : this.#safeGetKey(multisig);
    if (!current || current.address !== key.address) {
      throw new HttpError(503, "AGENT_UNAVAILABLE", "The agent key changed during the status check.");
    }
    // A pause or duty edit can be acknowledged while the chain read is in flight.
    const profile = this.store.getProfile(multisig);
    const stats = this.store.stats(multisig);
    const state = current.paused ? "paused" : isInitiateOnlyMember ? "active" : "notMember";
    return AgentStateViewSchema.parse({
      multisig,
      key: key.address,
      label: profile?.label ?? DEFAULT_AGENT_LABEL,
      state,
      duties: profile?.duties ?? [...DEFAULT_AGENT_DUTIES],
      mode: providerInfo.mode,
      provider: providerInfo.provider,
      ...(providerInfo.model ? { model: providerInfo.model } : {}),
      ...(stats.lastRunId !== undefined ? { lastRunId: stats.lastRunId } : {}),
      ...(stats.lastRunAt !== undefined ? { lastRunAt: stats.lastRunAt } : {}),
      proposalsCreated: stats.proposalsCreated,
      rentLamports,
      createdAt: key.createdAt,
      ...(policyApproval !== undefined ? { policyApproval } : {}),
      ...(pendingPolicyApproval !== undefined ? { pendingPolicyApproval } : {}),
      ...(policySummary !== undefined ? { policySummary } : {}),
    });
  }
}

export function createAgentHost(core: CoreServices, options: AgentHostOptions): AgentHost {
  return new AgentHost(core, options);
}

export {
  createConfiguredPerpsVenues,
  createConfiguredSwapPlanner,
  verifyOnChainAgentPermissions,
};
