/**
 * Server agent host (PLAN section 3.4 `agent-host` and section 3.7):
 *
 * Composes `AgentKeyService`, `AgentHostStore` (append-only SQLite audit log + versioned policies +
 * profiles), `AgentRunner`, `ProposalAuditor` (AGT-05), `runBriefingDuty` + `FileBriefingStore`
 * (AGT-06), schedule loop, watcher event triggers and signer notifications.
 * Construction starts no timers and makes no network calls.
 */
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { z } from "zod";
import { AddressSchema, BriefingSchema, SHA256_HEX_PATTERN, SigSchema } from "@opensquadron/contracts";
import type {
  Address, Briefing, FindingVerdict, MarketData, PerpsVenue, PreparedTx, ProposalView, PushType,
  Rpc, RpcClient, Severity, Sig, SignIntent, SquadsBuilders, SquadronSnapshot, U64, UnixMs,
  ValuedBalance, VerifyOptions,
} from "@opensquadron/contracts";
import {
  AgentCreatedSchema, AgentViewSchema,
} from "@opensquadron/contracts/agentic";
import type {
  AgentCreateRequest, AgentCreated, AgentDuty, AgentPatch, AgentRunRecord, LlmProviderId, Policy,
} from "@opensquadron/contracts/agentic";
import type { CmcTokenClient, CoinGeckoTokenSource } from "@opensquadron/intel";
import type { CompositeMarket } from "@opensquadron/market";
import {
  createRuleProvider,
  parseAuditProposalKey,
  parseAuditRunId,
  validateWebOrigin,
} from "@opensquadron/agent";
import type {
  AgentRunnerNotification, AuditMarketSource, AuditNotificationStoreLike, AuditNotifier,
  AuditReadOnlyRpc, AuditScanResult, BriefingAuditCheck, BriefingStore, ListBriefingsOptions,
  ListRunsOptions, NamedLlmProvider, ProposalAuditorOptions, ProposalChainState, RenderedBriefing,
  RunnerHooks, RunnerScheduleHandle, SwapPlanner, ToolsConfig, TreasurySource, WatcherTriggerEvent,
} from "@opensquadron/agent";
import {
  AgentRunner,
  DEFAULT_SCHEDULE_INTERVAL_MS,
  FileBriefingStore,
  MemoryBriefingStore,
  ProposalAuditor,
  createAgentRunner,
  createProposalAuditor,
  createStoreNotificationPublisher,
  isAgentPermissionError,
  runBriefingDuty,
  verifyOnChainAgentPermissions,
} from "@opensquadron/agent/server";
import type { DraftStepSigner, GuardedSignature } from "@opensquadron/agent/server";
import { checkPolicy, checkPolicyThreshold } from "@opensquadron/policy";
import { decodeMultisig, loadProposals, squadronSnapshot } from "@opensquadron/squads";
import { HttpError } from "../../core/errors.ts";
import type { CoreServices } from "../../core/app.ts";
import { isAgentKeyError } from "../keys/index.ts";
import type { AgentKeyInfo, AgentKeyIssued } from "../keys/index.ts";
import {
  AgentHostStore, DEFAULT_AGENT_DUTIES, DEFAULT_AGENT_LABEL,
} from "./store.ts";
import {
  createAgentTreasurySource, createConfiguredPerpsVenues, createConfiguredSwapPlanner,
} from "./treasury.ts";

const Sha256HexSchema = z.string().regex(new RegExp(SHA256_HEX_PATTERN));

/** Default interval between scheduled briefings (24 hours, daily morning brief). */
export const DEFAULT_BRIEFING_INTERVAL_MS = 86_400_000;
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

/** Local extension of frozen `AgentView` carrying typed policy signature threshold status. */
export const AgentStateViewSchema = AgentViewSchema.extend({
  policyApproval: AgentPolicyApprovalSchema.optional(),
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
  /** Optional proposal loader for briefing runs (defaults to `loadProposals`). */
  briefingProposals?: (multisig: Address, snapshot: SquadronSnapshot | null) => Promise<ProposalView[] | null> | ProposalView[] | null;
  /** Optional discovery callbacks for squadrons subscribed to `audit.verdict` without an agent key. */
  auditSquadrons?: () => Address[];
  hasAuditSubscriber?: (multisig: Address) => boolean;
  swap?: SwapPlanner;
  venues?: readonly PerpsVenue[];
  llm?: NamedLlmProvider;
  builders?: Pick<SquadsBuilders, "createProposal">;
  proposals?: (snapshot: SquadronSnapshot) => Promise<ProposalChainState[]>;
  executeSignature?: (multisig: Address, index: U64) => Promise<Sig | null> | Sig | null;
  maxPolicyWritesPerMemberPerDay?: number;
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

export class AgentHost {
  readonly store: AgentHostStore;
  readonly briefingStore: BriefingStore;
  readonly #rpc: RpcClient;
  readonly #secondaryRpc: Rpc | undefined;
  readonly #auditRpc: AuditReadOnlyRpc;
  readonly #keys: AgentKeyServiceLike | null;
  readonly #source: TreasurySource;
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
  readonly #executeSignature: ((multisig: Address, index: U64) => Promise<Sig | null> | Sig | null) | undefined;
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
  readonly #briefingQueues = new Map<Address, Promise<unknown>>();
  readonly #lastBriefingAttempt = new Map<Address, UnixMs>();
  readonly #inflight = new Set<Promise<unknown>>();
  #schedule: RunnerScheduleHandle | undefined;

  constructor(core: CoreServices, options: AgentHostOptions) {
    this.store = options.store ?? new AgentHostStore(
      core.store.db,
      options.maxPolicyWritesPerMemberPerDay !== undefined
        ? { maxPolicyWritesPerMemberPerDay: options.maxPolicyWritesPerMemberPerDay }
        : {},
    );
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
    this.#auditLoadSquadron = options.auditLoadSquadron;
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
    if (options.auditNotify) {
      this.#auditNotify = options.auditNotify;
    } else if (options.auditNotificationStore) {
      this.#auditNotify = createStoreNotificationPublisher(options.auditNotificationStore, this.#now);
    } else if (options.publishNotification) {
      const pub = options.publishNotification;
      this.#auditNotify = (delivery) => pub({
        type: "audit.verdict",
        multisig: delivery.multisig,
        index: delivery.index,
        eventId: delivery.eventId,
        severity: delivery.severity,
        body: delivery.payload.body,
      });
    } else {
      this.#auditNotify = () => false;
    }
    this.#source = options.source ?? createAgentTreasurySource(this.#rpc, {
      agentKeyFor: (multisig) => this.#keys?.get(multisig)?.address,
      ...(this.#venues.length > 0 ? { venues: this.#venues } : {}),
      now: this.#now,
    });
  }

  /** Whether an `AgentKeyService` is configured for signing proposal-only drafts. */
  get hasKeys(): boolean {
    return this.#keys !== null;
  }

  // ---- Policy routes ----

  getPolicy(multisig: Address): Policy | null {
    return this.store.getPolicy(multisig);
  }

  async putPolicy(multisig: Address, input: unknown): Promise<Policy> {
    const keyInfo = this.#safeGetKey(multisig);
    const snapshot = await this.#readVerifiedMultisigSnapshot(multisig, keyInfo?.address);
    const previous = this.store.getPolicy(multisig);
    const check = await checkPolicy(input, {
      multisig,
      snapshot,
      previous: previous ?? null,
    });
    if (!check.ok) {
      throw new HttpError(check.status, check.code, check.detail);
    }
    try {
      return this.store.putPolicy(multisig, check.policy, this.#now());
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("VERSION_NOT_RISING:")) {
        throw new HttpError(409, "VERSION_NOT_RISING", "Policy version must be above the stored version.");
      }
      if (error instanceof Error && error.message.startsWith("VERSION_NOT_CONSECUTIVE:")) {
        throw new HttpError(409, "VERSION_NOT_CONSECUTIVE", "Policy version must advance by one from the stored version.");
      }
      if (error instanceof Error && error.message.startsWith("VERSION_OUT_OF_RANGE:")) {
        throw new HttpError(400, "MALFORMED", "Policy version exceeds the maximum supported version.");
      }
      if (error instanceof Error && error.message.startsWith("POLICY_DAILY_WRITE_LIMIT:")) {
        throw new HttpError(429, "POLICY_DAILY_WRITE_LIMIT", "Daily policy write limit reached for this member. Try again on the next UTC day.");
      }
      throw error;
    }
  }

  async addPolicySignature(multisig: Address, input: unknown): Promise<PolicyApprovalResponse> {
    const parsed = PolicySignatureSubmissionSchema.safeParse(input);
    if (!parsed.success) {
      throw new HttpError(400, "MALFORMED", "Provide a valid policy hash, signer address and base58 signature.");
    }
    const policy = this.store.getPolicy(multisig);
    if (!policy) {
      throw new HttpError(404, "POLICY_NOT_FOUND", "No policy has been stored for this squadron.");
    }
    if (parsed.data.hash !== policy.hash) {
      throw new HttpError(409, "POLICY_HASH_MISMATCH", "The submitted signature does not match the current policy hash.");
    }
    const keyInfo = this.#safeGetKey(multisig);
    const snapshot = await this.#readVerifiedMultisigSnapshot(multisig, keyInfo?.address);
    const check = await checkPolicy(policy, {
      multisig,
      snapshot,
      coSignatures: [{ signedBy: parsed.data.signedBy, sig: parsed.data.sig }],
    });
    if (!check.ok) {
      throw new HttpError(check.status, check.code, check.detail);
    }
    try {
      this.store.addPolicySignature(
        multisig,
        policy.hash,
        policy.version,
        { signedBy: parsed.data.signedBy, sig: parsed.data.sig },
        this.#now(),
      );
    } catch (error) {
      if (error instanceof Error && error.message === "SIGNATURE_ALREADY_STORED") {
        throw new HttpError(409, "SIGNATURE_ALREADY_STORED", "This member has already signed the current policy version.");
      }
      if (error instanceof Error && error.message === "POLICY_HASH_MISMATCH") {
        throw new HttpError(409, "POLICY_HASH_MISMATCH", "The submitted signature does not match the current policy hash.");
      }
      if (error instanceof Error && error.message === "POLICY_NOT_FOUND") {
        throw new HttpError(404, "POLICY_NOT_FOUND", "No policy has been stored for this squadron.");
      }
      throw error;
    }
    const allCoSignatures = this.store.listPolicySignatures(multisig, policy.hash);
    const approval = await checkPolicyThreshold(policy, { multisig, snapshot, coSignatures: allCoSignatures });
    if (approval.state === "invalid") {
      throw new HttpError(approval.status, approval.code, approval.detail);
    }
    return PolicyApprovalResponseSchema.parse({
      state: approval.state,
      policyHash: policy.hash,
      version: policy.version,
      threshold: approval.threshold,
      validSignatures: approval.validSignatures,
      remainingSignatures: approval.remainingSignatures,
      signers: approval.signers,
      message: approval.message,
    });
  }

  // ---- Agent lifecycle routes ----

  async getAgent(multisig: Address): Promise<AgentStateView | null> {
    const key = this.#safeGetKey(multisig);
    if (!key) return null;
    return this.#buildView(multisig, key);
  }

  async createAgent(multisig: Address, req: AgentCreateRequest = {}): Promise<AgentCreated> {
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

  async patchAgent(multisig: Address, patch: AgentPatch): Promise<AgentStateView> {
    if (!this.#keys) {
      throw new HttpError(503, "AGENT_UNAVAILABLE", "The agent key service is not configured.");
    }
    let key = this.#safeGetKey(multisig);
    if (!key) throw new HttpError(404, "AGENT_NOT_FOUND", "This squadron has no agent key.");
    if (patch.paused !== undefined) {
      try {
        key = this.#keys.setPaused(multisig, patch.paused);
      } catch (error) {
        keyErrorToHttp(error);
      }
    }
    if (patch.duties !== undefined) {
      this.store.saveProfile(multisig, { duties: patch.duties, updatedAt: this.#now() });
    }
    if (patch.runNow === true) {
      await this.runNow(multisig);
    }
    const freshKey = this.#safeGetKey(multisig) ?? key;
    return this.#buildView(multisig, freshKey);
  }

  // ---- Run & briefing reads ----

  listRuns(multisig: Address, options: ListRunsOptions = {}): AgentRunRecord[] {
    return this.store.listRuns(multisig, options);
  }

  getRun(multisig: Address, runId: string): AgentRunRecord | null {
    return this.store.getRun(multisig, runId);
  }

  async listBriefings(multisig: Address, options: ListBriefingsOptions = {}): Promise<Briefing[]> {
    const stored = await this.briefingStore.list(multisig, options);
    return stored.map((entry) => entry.briefing);
  }

  async latestBriefing(multisig: Address): Promise<Briefing | null> {
    const stored = await this.briefingStore.latest(multisig);
    return stored ? stored.briefing : null;
  }

  async getBriefing(multisig: Address, id: string): Promise<Briefing | null> {
    const stored = await this.briefingStore.get(multisig, id);
    return stored ? stored.briefing : null;
  }

  // ---- Execution, auditor, briefing, watcher triggers and schedule ----

  async runNow(multisig: Address): Promise<AgentRunRecord> {
    if (!this.#keys) {
      throw new HttpError(503, "AGENT_UNAVAILABLE", "The agent key service is not configured.");
    }
    const key = this.#safeGetKey(multisig);
    if (!key) throw new HttpError(404, "AGENT_NOT_FOUND", "This squadron has no agent key.");
    if (key.paused) throw new HttpError(409, "AGENT_PAUSED", "Resume the agent before starting a run.");
    if (!this.store.getPolicy(multisig)) {
      throw new HttpError(409, "POLICY_REQUIRED", "Store a member-signed policy before running the agent.");
    }
    const runner = this.#runnerFor(multisig, key.address);
    try {
      const record = await runner.run("runNow");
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
   * is not paused. Needs no policy and no signing key.
   */
  async auditSquadron(multisig: Address, trigger = "schedule"): Promise<AuditScanResult | null> {
    const key = this.#safeGetKey(multisig);
    if (key?.paused) return null;
    const duties = this.#dutiesFor(multisig, { allowImplicitAudit: true });
    if (!duties.includes("audit")) return null;
    const auditor = await this.#auditorFor(multisig);
    if (!auditor) return null;
    return auditor.scan(trigger);
  }

  /**
   * Runs one briefing pass for `multisig`, serialised per squadron. Model summary stays off
   * (`useModelSummary: false`), and complete briefings are persisted to `briefingStore`.
   */
  runBriefing(multisig: Address): Promise<RenderedBriefing> {
    const execute = (): Promise<RenderedBriefing> => this.#executeBriefing(multisig);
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

  /**
   * Enqueues a watcher trigger event without blocking the caller (so a slow run never blocks the
   * watcher loop). Runs remain strictly serialised per squadron and are drained before `close()`.
   */
  enqueueWatcherEvent(event: WatcherTriggerEvent): void {
    const work = Promise.resolve()
      .then(() => this.handleWatcherEvent(event))
      .catch(() => undefined)
      .finally(() => {
        this.#inflight.delete(work);
      });
    this.#inflight.add(work);
  }

  /**
   * Handles a watcher event for a squadron:
   * - Proposal events run the proposal auditor whenever `audit` duty is enabled (needs no policy or key).
   * - Active, unpaused squadrons with `watch` duty, an agent key and a stored policy run the agent runner.
   */
  async handleWatcherEvent(event: WatcherTriggerEvent): Promise<AgentRunRecord | null> {
    const key = this.#safeGetKey(event.multisig);
    if (key?.paused) return null;
    const duties = this.#dutiesFor(event.multisig, { allowImplicitAudit: event.kind === "watcher.proposal" });

    let auditRecord: AgentRunRecord | null = null;
    if (event.kind === "watcher.proposal" && duties.includes("audit")) {
      try {
        const auditor = await this.#auditorFor(event.multisig);
        const auditRes = auditor ? await auditor.handleWatcherEvent(event) : null;
        auditRecord = auditRes?.audited.at(-1)?.record ?? null;
      } catch {
        // Isolate audit errors so watch-duty triggers still proceed cleanly.
      }
    }

    if (this.#keys && key && duties.includes("watch") && this.store.getPolicy(event.multisig)) {
      const watchRecord = await this.#runnerFor(event.multisig, key.address).handleWatcherEvent(event);
      return watchRecord ?? auditRecord;
    }

    return auditRecord;
  }

  /**
   * Runs one scheduled pass over every known unpaused squadron:
   * - `watch` duty runs when an agent key and signed policy are present.
   * - `audit` duty scans for unaudited open proposals (needs no policy and no signing key).
   * - `briefing` duty generates and stores a briefing when due according to the schedule interval.
   */
  async pollAll(): Promise<AgentHostPollResult> {
    const result: AgentHostPollResult = { squadrons: 0, proposed: 0, advised: 0, errors: [] };
    for (const multisig of this.#knownSquadrons()) {
      const key = this.#safeGetKey(multisig);
      if (key?.paused) continue;
      const duties = this.#dutiesFor(multisig);

      if (this.#keys && key && duties.includes("watch") && this.store.getPolicy(multisig)) {
        result.squadrons++;
        try {
          const record = await this.#runnerFor(multisig, key.address).run("schedule");
          if (record?.status === "proposed") result.proposed++;
          else if (record?.status === "advised") result.advised++;
          else if (record?.status === "error" || record?.status === "refused-by-guard") result.errors.push(multisig);
        } catch {
          result.errors.push(multisig);
        }
      }

      if (duties.includes("audit")) {
        try {
          const auditor = await this.#auditorFor(multisig);
          if (auditor) await auditor.scan("schedule");
        } catch {
          // Audit failures are isolated per squadron and must not halt the schedule loop.
        }
      }

      if (duties.includes("briefing")) {
        try {
          await this.#maybeRunScheduledBriefing(multisig);
        } catch {
          // Briefing failures are isolated per squadron and must not halt the schedule loop.
        }
      }
    }
    return result;
  }

  /**
   * Verifies on-chain Initiate-only permissions for a squadron before starting; throws `AgentPermissionError`
   * if the key holds Vote or Execute or is not a member.
   */
  async verifySquadron(multisig: Address): Promise<SquadronSnapshot> {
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
    while (this.#inflight.size > 0) {
      await Promise.all([...this.#inflight]);
    }
    await Promise.all([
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
    const set = new Set<Address>();
    if (this.#keys) {
      for (const key of this.#keys.list()) set.add(key.multisig);
    }
    for (const ms of this.store.listProfileMultisigs()) set.add(ms);
    for (const ms of this.store.listPolicyMultisigs()) set.add(ms);
    if (this.#auditSquadrons) {
      for (const ms of this.#auditSquadrons()) set.add(ms);
    }
    return [...set].sort();
  }

  #dutiesFor(multisig: Address, options: { allowImplicitAudit?: boolean } = {}): readonly AgentDuty[] {
    const profile = this.store.getProfile(multisig);
    if (profile) return profile.duties;
    if (this.#safeGetKey(multisig) || this.store.getPolicy(multisig)) return DEFAULT_AGENT_DUTIES;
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
    const auditMarket: AuditMarketSource | undefined = this.#market ?? this.#coingecko;
    const auditor = createProposalAuditor({
      multisig,
      rpc: this.#auditRpc,
      store: this.store,
      notify: this.#auditNotify,
      webOrigin: this.#webOrigin,
      ...(agentKey ? { agentKeys: [agentKey] } : {}),
      balances: async (snapshot) => {
        const raw = await this.#source.balances(snapshot);
        if (!auditMarket) return raw;
        const held = [...new Set(raw.filter((b) => b.holder === "vault" && b.amount !== "0" && !b.price).map((b) => b.asset.mint))];
        if (held.length === 0) return raw;
        try {
          const prices = await auditMarket.prices(held);
          return raw.map((b) => {
            if (b.price || b.holder !== "vault") return b;
            const reading = prices[b.asset.mint];
            return reading ? { ...b, price: reading } : b;
          });
        } catch {
          return raw;
        }
      },
      policy: () => this.store.getPolicy(multisig),
      ...(auditMarket ? { market: auditMarket } : {}),
      ...(this.#venues.length > 0 ? { venues: this.#venues } : {}),
      ...(cgTokens ? { coingecko: cgTokens } : {}),
      ...(this.#coingeckoGate !== undefined ? { coingeckoGate: this.#coingeckoGate } : {}),
      ...(this.#cmc ? { cmc: this.#cmc } : {}),
      ...(this.#auditLoadProposals ? { loadProposals: this.#auditLoadProposals } : {}),
      ...(this.#auditLoadSquadron ? { loadSquadron: this.#auditLoadSquadron } : {}),
      ...(this.#auditTokenCheckOptions ? { tokenCheckOptions: this.#auditTokenCheckOptions } : {}),
      ...(this.#auditSimulate !== undefined ? { simulate: this.#auditSimulate } : {}),
      isPaused: () => this.#safeGetKey(multisig)?.paused ?? false,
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

  async #maybeRunScheduledBriefing(multisig: Address): Promise<RenderedBriefing | null> {
    const now = this.#now();
    const latest = await this.briefingStore.latest(multisig);
    if (latest && now - latest.briefing.at < this.#briefingIntervalMs) return null;
    const lastAttempt = this.#lastBriefingAttempt.get(multisig);
    if (lastAttempt !== undefined && now - lastAttempt < this.#briefingIntervalMs) return null;
    this.#lastBriefingAttempt.set(multisig, now);
    return this.runBriefing(multisig);
  }

  async #executeBriefing(multisig: Address): Promise<RenderedBriefing> {
    return runBriefingDuty({
      multisig,
      source: this.#source,
      market: this.#briefingMarket(),
      policy: () => this.store.getPolicy(multisig),
      proposals: async (snapshot) => {
        if (this.#briefingProposals) return this.#briefingProposals(multisig, snapshot);
        return loadProposals(this.#rpc, multisig, {
          limit: 50,
          ...(snapshot ? { minContextSlot: snapshot.slot } : {}),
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
      policy: () => this.store.getPolicy(multisig),
      policySignatures: (policy) => this.store.listPolicySignatures(multisig, policy.hash),
      coingecko: this.#coingecko,
      ...(this.#swap ? { swap: this.#swap } : {}),
      ...(this.#venues.length > 0 ? { hedge: (now) => ({ venues: this.#venues, ctx: { rpc: this.#rpc, now } }) } : {}),
      llm: this.#llm,
      store: this.store,
      signStep,
      ...(this.#builders ? { builders: this.#builders } : {}),
      ...(this.#proposals ? { proposals: this.#proposals } : {}),
      ...(this.#executeSignature ? { executeSignature: (index) => this.#executeSignature!(multisig, index) } : {}),
      isPaused: () => this.#keys?.get(multisig)?.paused ?? true,
      ...(this.#toolsConfig ? { toolsConfig: this.#toolsConfig } : {}),
      onNotify: (event: AgentRunnerNotification) => {
        if (!this.#publishNotification) return;
        return Promise.resolve(this.#publishNotification({
          type: event.type,
          multisig: event.multisig,
          ...(event.index !== undefined ? { index: event.index } : {}),
          eventId: event.eventId,
          severity: event.severity,
        })).then(() => undefined);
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

  async #buildView(
    multisig: Address,
    key: AgentKeyInfo,
    options: { assumeNotMember?: boolean } = {},
  ): Promise<AgentStateView> {
    const profile = this.store.getProfile(multisig);
    const stats = this.store.stats(multisig);
    const providerInfo = viewProvider(this.#llm);
    const storedPolicy = this.store.getPolicy(multisig);

    let rentLamports: U64 = "0";
    let isInitiateOnlyMember = false;
    let verifiedSnapshot: SquadronSnapshot | null = null;
    if (!options.assumeNotMember) {
      try {
        const [multisigAcc, agentAcc] = await this.#rpc.getAccounts([multisig, key.address]);
        if (agentAcc) rentLamports = agentAcc.lamports;
        if (multisigAcc) {
          const decoded = decodeMultisig(multisigAcc);
          const member = decoded.members.find((m) => m.key.toBase58() === key.address);
          if (member && member.permissions.mask === 1) {
            isInitiateOnlyMember = true;
          }
        }
      } catch {
        // Degrade safely on read projection: never claim `active` when on-chain permissions cannot be read.
        isInitiateOnlyMember = false;
      }
      if (storedPolicy) {
        try {
          verifiedSnapshot = await this.#readVerifiedMultisigSnapshot(multisig, key.address);
        } catch {
          verifiedSnapshot = null;
        }
      }
    }

    let policyApproval: AgentPolicyApproval | undefined;
    if (!options.assumeNotMember) {
      if (!storedPolicy) {
        policyApproval = { state: "noPolicy" };
      } else if (!verifiedSnapshot) {
        policyApproval = {
          state: "unverified",
          policyHash: storedPolicy.hash,
          version: storedPolicy.version,
          message: "Could not verify policy signatures across two RPC endpoints.",
        };
      } else {
        const coSignatures = this.store.listPolicySignatures(multisig, storedPolicy.hash);
        const approval = await checkPolicyThreshold(storedPolicy, {
          multisig,
          snapshot: verifiedSnapshot,
          coSignatures,
        });
        if (approval.state === "approved") {
          policyApproval = {
            state: "approved",
            policyHash: storedPolicy.hash,
            version: storedPolicy.version,
            threshold: approval.threshold,
            validSignatures: approval.validSignatures,
            remainingSignatures: 0,
            signers: approval.signers,
            message: approval.message,
          };
        } else if (approval.state === "waitingForSignatures") {
          policyApproval = {
            state: "waitingForSignatures",
            policyHash: storedPolicy.hash,
            version: storedPolicy.version,
            threshold: approval.threshold,
            validSignatures: approval.validSignatures,
            remainingSignatures: approval.remainingSignatures,
            signers: approval.signers,
            message: approval.message,
          };
        } else {
          policyApproval = {
            state: "invalid",
            policyHash: storedPolicy.hash,
            version: storedPolicy.version,
            code: approval.code,
            message: approval.message,
          };
        }
      }
    }

    const state = key.paused ? "paused" : isInitiateOnlyMember ? "active" : "notMember";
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
