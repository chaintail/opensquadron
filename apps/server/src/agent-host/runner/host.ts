/**
 * Server agent host (PLAN section 3.4 `agent-host` and section 3.7):
 *
 * Composes `AgentKeyService`, `AgentHostStore` (append-only SQLite audit log + versioned policies +
 * profiles), `AgentRunner` per squadron, schedule loop, watcher event triggers and signer notifications.
 * Construction starts no timers and makes no network calls.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { AddressSchema, SHA256_HEX_PATTERN, SigSchema } from "@opensquadron/contracts";
import type {
  Address, MarketData, PerpsVenue, PreparedTx, PushType, Rpc, RpcClient, Severity, Sig, SignIntent,
  SquadsBuilders, SquadronSnapshot, U64, UnixMs, VerifyOptions,
} from "@opensquadron/contracts";
import {
  AgentCreatedSchema, AgentViewSchema,
} from "@opensquadron/contracts/agentic";
import type {
  AgentCreateRequest, AgentCreated, AgentPatch, AgentRunRecord, LlmProviderId, Policy,
} from "@opensquadron/contracts/agentic";
import {
  createRuleProvider,
} from "@opensquadron/agent";
import type {
  AgentRunnerNotification, ListRunsOptions, NamedLlmProvider, ProposalChainState,
  RunnerHooks, RunnerScheduleHandle, SwapPlanner, ToolsConfig, TreasurySource, WatcherTriggerEvent,
} from "@opensquadron/agent";
import {
  AgentRunner,
  DEFAULT_SCHEDULE_INTERVAL_MS,
  createAgentRunner,
  isAgentPermissionError,
  verifyOnChainAgentPermissions,
} from "@opensquadron/agent/server";
import type { DraftStepSigner, GuardedSignature } from "@opensquadron/agent/server";
import { checkPolicy, checkPolicyThreshold } from "@opensquadron/policy";
import { decodeMultisig, squadronSnapshot } from "@opensquadron/squads";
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
}) => boolean | void | Promise<boolean | void>;

export interface AgentHostPollResult {
  squadrons: number;
  proposed: number;
  advised: number;
  errors: Address[];
}

export interface AgentHostOptions {
  rpc: RpcClient;
  /** Optional secondary RPC used to cross-check spending-limit discovery across both endpoints. */
  secondaryRpc?: Rpc;
  keys: AgentKeyServiceLike | null;
  store?: AgentHostStore;
  source?: TreasurySource;
  coingecko?: MarketData;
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

export class AgentHost {
  readonly store: AgentHostStore;
  readonly #rpc: RpcClient;
  readonly #secondaryRpc: Rpc | undefined;
  readonly #keys: AgentKeyServiceLike | null;
  readonly #source: TreasurySource;
  readonly #coingecko: MarketData | undefined;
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
  #schedule: RunnerScheduleHandle | undefined;

  constructor(core: CoreServices, options: AgentHostOptions) {
    this.store = options.store ?? new AgentHostStore(
      core.store.db,
      options.maxPolicyWritesPerMemberPerDay !== undefined
        ? { maxPolicyWritesPerMemberPerDay: options.maxPolicyWritesPerMemberPerDay }
        : {},
    );
    this.#rpc = options.rpc;
    this.#secondaryRpc = options.secondaryRpc;
    this.#keys = options.keys;
    this.#coingecko = options.coingecko;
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
    this.#source = options.source ?? createAgentTreasurySource(this.#rpc, {
      agentKeyFor: (multisig) => this.#keys?.get(multisig)?.address,
      ...(this.#venues.length > 0 ? { venues: this.#venues } : {}),
      now: this.#now,
    });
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

  // ---- Run reads ----

  listRuns(multisig: Address, options: ListRunsOptions = {}): AgentRunRecord[] {
    return this.store.listRuns(multisig, options);
  }

  getRun(multisig: Address, runId: string): AgentRunRecord | null {
    return this.store.getRun(multisig, runId);
  }

  // ---- Execution, watcher triggers and schedule ----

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
   * Handles a watcher event for a squadron. Skips squadrons without an active, unpaused watch-duty agent
   * or without a stored policy. Refuses any overprivileged agent key.
   */
  async handleWatcherEvent(event: WatcherTriggerEvent): Promise<AgentRunRecord | null> {
    if (!this.#keys) return null;
    const key = this.#safeGetKey(event.multisig);
    if (!key || key.paused) return null;
    const profile = this.store.getProfile(event.multisig);
    const duties = profile?.duties ?? DEFAULT_AGENT_DUTIES;
    if (!duties.includes("watch")) return null;
    if (!this.store.getPolicy(event.multisig)) return null;
    return this.#runnerFor(event.multisig, key.address).handleWatcherEvent(event);
  }

  /** Runs one scheduled pass over every unpaused squadron that has an agent key, watch duty and policy. */
  async pollAll(): Promise<AgentHostPollResult> {
    const result: AgentHostPollResult = { squadrons: 0, proposed: 0, advised: 0, errors: [] };
    if (!this.#keys) return result;
    for (const key of this.#keys.list()) {
      if (key.paused) continue;
      const profile = this.store.getProfile(key.multisig);
      const duties = profile?.duties ?? DEFAULT_AGENT_DUTIES;
      if (!duties.includes("watch")) continue;
      if (!this.store.getPolicy(key.multisig)) continue;
      result.squadrons++;
      try {
        const record = await this.#runnerFor(key.multisig, key.address).run("schedule");
        if (record?.status === "proposed") result.proposed++;
        else if (record?.status === "advised") result.advised++;
        else if (record?.status === "error" || record?.status === "refused-by-guard") result.errors.push(key.multisig);
      } catch {
        result.errors.push(key.multisig);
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
    await Promise.all([...this.#runners.values()].map((r) => r.drain()));
  }

  async close(): Promise<void> {
    await this.#schedule?.close();
    await this.drain();
  }

  // ---- Internal helpers ----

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
