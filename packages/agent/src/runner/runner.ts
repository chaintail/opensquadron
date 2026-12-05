/**
 * The agent runner (PLAN section 3.7): schedule, watcher triggers, Initiate-only startup and per-run
 * permission gate, breach-key deduplication across restarts, per-day proposal cap, crash-safe attempt
 * journaling, proposal-only guard signing, index-collision retry and append-only `AgentRunRecord` logging.
 */
import { createHash, randomBytes } from "node:crypto";
import type {
  AccountInfo, Address, Rpc, Sig, SignatureStatus, SpendingLimitView, SquadronSnapshot, U64, UnixMs, VerifiedRead,
} from "@opensquadron/contracts";
import {
  AgentRunRecordSchema, agentMemo, canonicalJson,
} from "@opensquadron/contracts/agentic";
import type {
  AgentRunOption, AgentRunRecord, NamedReading, Policy, PolicyEvaluation,
} from "@opensquadron/contracts/agentic";
import { breaches, checkPolicyThreshold } from "@opensquadron/policy";
import { compare } from "@opensquadron/risk";
import {
  SQUADS_PROGRAM_ID, accountFilters, decodeSquadsAccount, loadProposals, proposalPda, proposalStatus,
  spendingLimitView, squadronSnapshot,
} from "@opensquadron/squads";
import { isTxRefusedError, transactionPda } from "@opensquadron/txcheck";
import { guardRefusal } from "../guard/index.ts";
import type { AgentSigner, GuardedSignature } from "../guard/server.ts";
import { chooseOption, createRuleProvider } from "../llm/index.ts";
import type { NamedLlmProvider } from "../llm/index.ts";
import {
  DEFAULT_MAX_AGE_MS, USDC, evaluateOptionPolicy, readCoinGecko, readTreasury, sizeOptions,
} from "../tools/index.ts";
import { draftProposal, readTransactionBuffer, signDraftStep } from "../tools/server.ts";
import type { DraftStep } from "../tools/server.ts";
import {
  AgentPermissionError, assertInitiateOnlyMember, breachKeyForOption, computeBlockedBreaches,
  countProposalsOnUtcDay, trackedProposalIndexes, withAgentMemberKind,
} from "./rules.ts";
import type {
  AgentRunnerCommonOptions, AgentTrigger, ObservedProposalState, ProposalAttempt, ProposalChainState,
  RefusedOptionSummary, RunnerScheduleHandle, RunnerStartOptions, RunResolution, WatcherTriggerEvent,
} from "./types.ts";

/** Signs one drafted transaction step through the proposal-only guard. */
export type DraftStepSigner = (step: DraftStep, transactionBuffer?: Uint8Array) => Promise<GuardedSignature>;

export interface AgentRunnerOptions extends AgentRunnerCommonOptions {
  /** Signs drafted proposal-create or buffer-write steps; always passes through the proposal-only guard. */
  signStep: DraftStepSigner;
  /** Maximum retries when another creator wins the target transaction index first. Default 2. */
  maxCollisionRetries?: number;
}

export const DEFAULT_SCHEDULE_INTERVAL_MS = 60_000;
const DEFAULT_CONFIRM_TIMEOUT_MS = 30_000;
const DEFAULT_CONFIRM_POLL_MS = 250;

/** Wraps an `AgentSigner` so every step goes through `signDraftStep` (`signProposalOnly`). */
export function signerFromAgentSigner(signer: AgentSigner): DraftStepSigner {
  return (step, transactionBuffer) => signDraftStep(step, signer, transactionBuffer);
}

/** SHA-256 (lowercase hex) of `canonicalJson(inputs)`, matching `AgentRunRecord.inputsHash`. */
export function computeInputsHash(inputs: readonly NamedReading[]): string {
  return createHash("sha256").update(canonicalJson(inputs)).digest("hex");
}

/** Generates a unique run id matching `RUN_ID_PATTERN` (`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`). */
export function makeRunId(now: UnixMs = Date.now()): string {
  const iso = new Date(now).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  return `run-${iso}-${randomBytes(4).toString("hex")}`;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return "Run step failed.";
}

function assertTwoEndpointRead(
  addresses: readonly Address[],
  result: { accounts: (AccountInfo | null)[]; read: VerifiedRead },
  subject: string,
): void {
  const { accounts, read } = result;
  const [first, second] = read.endpoints;
  if (
    !read.match
    || read.endpoints.length !== 2
    || !first
    || !second
    || first.replace(/\/$/, "") === second.replace(/\/$/, "")
  ) {
    throw new Error(`Refusing to start: the two RPC endpoints disagree on the ${subject}.`);
  }
  if (accounts.length !== addresses.length) {
    throw new Error(`Refusing to start: verified account count mismatch for the ${subject}.`);
  }
  for (let i = 0; i < addresses.length; i++) {
    const info = accounts[i];
    if (!info) continue;
    if (info.address !== addresses[i]) {
      throw new Error(`Refusing to start: verified account address mismatch for ${addresses[i]}.`);
    }
    const dataHash = createHash("sha256")
      .update(Buffer.from([1]))
      .update(Buffer.from(info.dataB64, "base64"))
      .digest("hex");
    if (!read.accounts.some((a) => a.address === info.address && a.slot === info.slot && a.dataHash === dataHash)) {
      throw new Error(`Refusing to start: missing verified receipt for ${info.address}.`);
    }
  }
}

function mergeRefusedEvaluations(
  base: readonly PolicyEvaluation[],
  extra: readonly PolicyEvaluation[],
): PolicyEvaluation[] {
  const out = [...base];
  const byRule = new Map<string, number>();
  out.forEach((e, idx) => byRule.set(e.rule, idx));
  for (const e of extra) {
    const existingIdx = byRule.get(e.rule);
    if (existingIdx === undefined) {
      byRule.set(e.rule, out.length);
      out.push(e);
    } else if (e.state === "breach" && (out[existingIdx]!.state !== "breach" || compare(e.current, out[existingIdx]!.current) > 0)) {
      out[existingIdx] = e;
    }
  }
  return out;
}

/**
 * Reads the multisig account and all discovered spending limits from two independent endpoints
 * (`readVerified`) and asserts that `agentKey` is an Initiate-only member (never Vote, Execute or
 * named on any spending limit). Refuses any endpoint mismatch.
 */
export async function verifyOnChainAgentPermissions(
  rpc: Rpc,
  multisig: Address,
  agentKey: Address,
  options: { secondaryRpc?: Rpc } = {},
): Promise<SquadronSnapshot> {
  const initial = await rpc.readVerified([multisig]);
  assertTwoEndpointRead([multisig], initial, "multisig account");
  const info = initial.accounts[0];
  if (!info || info.address !== multisig) {
    throw new AgentPermissionError("AGENT_NOT_MEMBER", `Multisig account ${multisig} was not found on chain.`);
  }
  const filters = accountFilters("SpendingLimit", multisig);
  const readOpts = { minContextSlot: info.slot };
  const primaryLimits = await rpc.getProgramAccounts(SQUADS_PROGRAM_ID, filters, readOpts);
  const secondaryLimits = options.secondaryRpc
    ? await options.secondaryRpc.getProgramAccounts(SQUADS_PROGRAM_ID, filters, readOpts)
    : [];
  const limitAddresses = [...new Set([...primaryLimits, ...secondaryLimits].map((a) => a.address))].sort();

  let verifiedMultisig = info;
  const verifiedLimits: SpendingLimitView[] = [];
  if (limitAddresses.length > 0) {
    const batch = [multisig, ...limitAddresses];
    const verified = await rpc.readVerified(batch, readOpts);
    assertTwoEndpointRead(batch, verified, "multisig and spending limit accounts");
    const refreshedMultisig = verified.accounts[0];
    if (!refreshedMultisig || refreshedMultisig.address !== multisig) {
      throw new AgentPermissionError("AGENT_NOT_MEMBER", `Multisig account ${multisig} was not found on chain.`);
    }
    verifiedMultisig = refreshedMultisig;
    for (let i = 0; i < limitAddresses.length; i++) {
      const limitInfo = verified.accounts[i + 1];
      if (!limitInfo) continue; // Both endpoints agreed this limit closed between discovery and verification.
      verifiedLimits.push(spendingLimitView(limitInfo, multisig));
    }
  }

  const snapshot = squadronSnapshot(verifiedMultisig, verifiedLimits, [], [agentKey]);
  assertInitiateOnlyMember(snapshot, agentKey);
  return snapshot;
}

/** Polls `getSignatureStatuses` until `signature` is confirmed/finalized or fails. */
export async function confirmSignature(
  rpc: Rpc,
  signature: Sig,
  options: { timeoutMs?: number; pollMs?: number } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS;
  const pollMs = options.pollMs ?? DEFAULT_CONFIRM_POLL_MS;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const statuses = await rpc.getSignatureStatuses([signature]);
    const status = statuses[0];
    if (status) {
      if (status.err !== null) {
        throw new Error(`Transaction ${signature} failed on chain: ${status.err}`);
      }
      if (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized") {
        return;
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out confirming transaction ${signature}`);
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, pollMs);
      timer.unref();
    });
  }
}

function isConfirmedSuccess(status: SignatureStatus | null | undefined): boolean {
  return Boolean(
    status
    && status.err === null
    && (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized"),
  );
}

async function isExecuteSignatureConfirmed(rpc: Rpc, sig: Sig, secondaryRpc?: Rpc): Promise<boolean> {
  try {
    const [primary] = await rpc.getSignatureStatuses([sig]);
    if (!isConfirmedSuccess(primary)) return false;
    if (secondaryRpc) {
      const [secondary] = await secondaryRpc.getSignatureStatuses([sig]);
      if (!isConfirmedSuccess(secondary)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function readAllProposals(rpc: Rpc, multisig: Address, minContextSlot?: number): Promise<ProposalChainState[]> {
  const result: ProposalChainState[] = [];
  let beforeIndex: U64 | undefined;
  for (let page = 0; page < 20; page++) {
    const rows = await loadProposals(rpc, multisig, {
      limit: 50,
      ...(beforeIndex !== undefined ? { beforeIndex } : {}),
      ...(minContextSlot !== undefined ? { minContextSlot } : {}),
    });
    for (const row of rows) {
      result.push({ index: row.index, status: row.status, stale: row.stale, creator: row.creator });
    }
    if (rows.length < 50) return result;
    beforeIndex = rows.at(-1)!.index;
  }
  throw new Error("Proposal scan exceeded 1000 retained proposals.");
}

async function checkIndexCreator(rpc: Rpc, multisig: Address, index: U64): Promise<Address | null> {
  try {
    const txAddr = transactionPda(multisig, BigInt(index));
    const { accounts, read } = await rpc.readVerified([txAddr]);
    if (!read.match || !accounts[0]) return null;
    for (const kind of ["VaultTransaction", "ConfigTransaction", "Batch"] as const) {
      try {
        return decodeSquadsAccount(accounts[0], kind).creator.toBase58();
      } catch {
        // Try the next Squads transaction account type.
      }
    }
    return null;
  } catch {
    return null;
  }
}

export class AgentRunner {
  readonly #options: AgentRunnerOptions;
  readonly #llm: NamedLlmProvider | ReturnType<typeof createRuleProvider>;
  readonly #now: () => UnixMs;
  readonly #generateRunId: (now: UnixMs) => string;
  readonly #maxCollisionRetries: number;
  #queue: Promise<unknown> = Promise.resolve();
  #scheduled = false;

  constructor(options: AgentRunnerOptions) {
    this.#options = options;
    this.#llm = (options.llm as NamedLlmProvider | undefined) ?? createRuleProvider();
    this.#now = options.now ?? Date.now;
    this.#generateRunId = options.generateRunId ?? makeRunId;
    this.#maxCollisionRetries = options.maxCollisionRetries ?? 2;
  }

  get multisig(): Address {
    return this.#options.multisig;
  }

  get agentKey(): Address {
    return this.#options.agentKey;
  }

  /**
   * Checks on-chain permissions before starting the runner. Refuses to start if the agent key is not a
   * member, lacks Initiate, holds Vote or Execute, or appears on any spending limit.
   */
  async verifyStart(): Promise<SquadronSnapshot> {
    const { rpc, secondaryRpc, source, multisig, agentKey, verifyPermissionsOnChain = true } = this.#options;
    if (verifyPermissionsOnChain) {
      await verifyOnChainAgentPermissions(rpc, multisig, agentKey, secondaryRpc ? { secondaryRpc } : {});
    }
    const snapshot = withAgentMemberKind(await source.snapshot(multisig), agentKey);
    assertInitiateOnlyMember(snapshot, agentKey);
    return snapshot;
  }

  /**
   * Starts the scheduled loop after verifying the agent key holds Initiate only on chain.
   * Ticks never overlap; `close()` stops the timer and drains any active run.
   */
  async start(options: RunnerStartOptions = {}): Promise<RunnerScheduleHandle> {
    const intervalMs = options.intervalMs ?? DEFAULT_SCHEDULE_INTERVAL_MS;
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 100) {
      throw new RangeError("intervalMs must be a safe integer of at least 100 ms");
    }
    if (this.#scheduled) throw new Error("Agent runner is already scheduled.");
    await this.verifyStart();
    this.#scheduled = true;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let active: Promise<void> | undefined;

    const tick = () => {
      active = this.run("schedule")
        .then((record) => {
          try { options.onRun?.(record); } catch { /* Diagnostics must not stop the schedule. */ }
        }, (error) => {
          try { options.onError?.(error); } catch { /* Diagnostics must not stop the schedule. */ }
        })
        .then(() => {
          if (!stopped) {
            timer = setTimeout(tick, intervalMs);
            timer.unref();
          }
        });
    };
    tick();

    return {
      close: async () => {
        stopped = true;
        if (timer !== undefined) clearTimeout(timer);
        await active;
        await this.drain();
        this.#scheduled = false;
      },
    };
  }

  /** Handles a watcher event for this squadron; ignores events for other squadrons. */
  async handleWatcherEvent(event: WatcherTriggerEvent): Promise<AgentRunRecord | null> {
    if (event.multisig !== this.#options.multisig) return null;
    const trigger: AgentTrigger = event.detail ? `${event.kind}:${event.detail}` : event.kind;
    return this.run(trigger);
  }

  /** Waits for any queued or in-flight runs to finish. */
  async drain(): Promise<void> {
    await this.#queue.catch(() => undefined);
  }

  /**
   * Executes one serialized run for `trigger`. Overlapping triggers (schedule, watcher, runNow) queue
   * behind the active run so two concurrent runs never race to propose for the same breach.
   */
  run(trigger: AgentTrigger): Promise<AgentRunRecord | null> {
    const execute = async (): Promise<AgentRunRecord | null> => {
      return this.#runWithRetries(trigger, 0);
    };
    const next = this.#queue.then(execute, execute);
    this.#queue = next.then(() => undefined, () => undefined);
    return next;
  }

  async #runWithRetries(trigger: AgentTrigger, retry: number): Promise<AgentRunRecord | null> {
    const opts = this.#options;
    const { multisig, agentKey, rpc, source, store } = opts;

    if (await opts.isPaused?.()) return null;

    // 1. Verify on-chain Initiate-only permissions (including spending limits) on every run.
    const verifiedSnapshot = opts.verifyPermissionsOnChain !== false
      ? await verifyOnChainAgentPermissions(rpc, multisig, agentKey, opts.secondaryRpc ? { secondaryRpc: opts.secondaryRpc } : {})
      : null;
    const rawTreasury = await readTreasury(source, multisig, this.#now);
    const snapshot = withAgentMemberKind(rawTreasury.snapshot, agentKey);
    assertInitiateOnlyMember(snapshot, agentKey);
    if (verifiedSnapshot && verifiedSnapshot.multisig !== snapshot.multisig) {
      throw new Error("Treasury snapshot multisig does not match verified on-chain multisig.");
    }
    const effectiveSnapshot = verifiedSnapshot ?? snapshot;

    // 2. Load and cryptographically verify the member-signed policy against the verified snapshot.
    const policy = await opts.policy();
    if (!policy) return null;

    const at = this.#now();
    const runId = this.#generateRunId(at);
    const coSignatures = (await opts.policySignatures?.(policy)) ?? [];
    const policyApproval = await checkPolicyThreshold(policy, {
      multisig,
      snapshot: effectiveSnapshot,
      coSignatures,
    });
    if (policyApproval.state === "invalid") {
      const record = AgentRunRecordSchema.parse({
        runId,
        multisig,
        trigger,
        at,
        policyHash: policy.hash,
        inputsHash: computeInputsHash([]),
        inputs: [],
        evaluations: [],
        options: [],
        status: "error",
        error: `Policy check failed (${policyApproval.code}): ${policyApproval.detail}`,
      });
      await store.appendRun({ kind: "run", record, resolution: "error" });
      return record;
    }
    const thresholdWaitingReason = policyApproval.state === "waitingForSignatures"
      ? `Policy threshold not met: ${policyApproval.message} (${policyApproval.validSignatures} of ${policyApproval.threshold} voting members signed).`
      : undefined;

    // 3. Read append-only audit store and on-chain proposals to reconstruct cap and dedupe state.
    const events = await store.readEvents(multisig);
    const proposalsToday = countProposalsOnUtcDay(events, at);
    const trackedIndexes = trackedProposalIndexes(events);
    let onChainProposals: ProposalChainState[] | undefined;
    const closedIndexes = new Set<U64>();
    try {
      onChainProposals = opts.proposals
        ? await opts.proposals(effectiveSnapshot)
        : await readAllProposals(rpc, multisig, effectiveSnapshot.slot);
    } catch {
      // Fail closed: leaving onChainProposals undefined treats previously proposed breaches as still open.
      onChainProposals = undefined;
    }
    // Cross-check EVERY tracked proposal omitted from discovery directly via two-endpoint PDA read
    // (including indexes <= staleTransactionIndex, because approved vault proposals stay executable
    // when stale and rejected proposals stay rejected) so GPA omission never unblocks an open proposal
    // and closed accounts are distinguished from missing reads.
    if (!opts.proposals && onChainProposals !== undefined && trackedIndexes.length > 0) {
      const seen = new Set(onChainProposals.map((p) => p.index));
      const missing = trackedIndexes.filter((idx) => !seen.has(idx));
      if (missing.length > 0) {
        try {
          const pdas = missing.map((idx) => proposalPda(multisig, idx));
          const verifiedMissing = await rpc.readVerified(pdas, { minContextSlot: effectiveSnapshot.slot });
          assertTwoEndpointRead(pdas, verifiedMissing, "tracked proposal accounts");
          for (let i = 0; i < missing.length; i++) {
            const idx = missing[i]!;
            const acc = verifiedMissing.accounts[i];
            if (!acc) {
              closedIndexes.add(idx);
              continue;
            }
            const decoded = decodeSquadsAccount(acc, "Proposal");
            if (decoded.multisig.toBase58() !== multisig || decoded.transactionIndex.toString() !== idx) {
              throw new Error(`Proposal PDA mismatch for index ${idx}.`);
            }
            const st = proposalStatus(decoded, effectiveSnapshot, "vault");
            onChainProposals.push({ index: idx, status: st.status, stale: st.stale, creator: agentKey });
          }
        } catch {
          // Fail closed: leave missing indexes out of closedIndexes so they remain blocked.
        }
      }
    }
    const executedIndexes = new Set<U64>();
    const observedProposals: ObservedProposalState[] = [];
    if (closedIndexes.size > 0 && opts.executeSignature) {
      for (const idx of closedIndexes) {
        try {
          const execSig = await opts.executeSignature(idx);
          if (execSig && await isExecuteSignatureConfirmed(rpc, execSig, opts.secondaryRpc)) {
            executedIndexes.add(idx);
            observedProposals.push({
              index: idx,
              status: "executed",
              stale: BigInt(idx) <= BigInt(effectiveSnapshot.staleTransactionIndex),
              executeSig: execSig,
            });
          }
        } catch {
          // Fail closed: an unreadable execute signature never unblocks a closed proposal.
        }
      }
    }
    if (onChainProposals !== undefined && trackedIndexes.length > 0) {
      const trackedSet = new Set(trackedIndexes);
      for (const p of onChainProposals) {
        if (!trackedSet.has(p.index)) continue;
        const stale = p.stale || BigInt(p.index) <= BigInt(effectiveSnapshot.staleTransactionIndex);
        if (
          p.status === "approved"
          || p.status === "executed"
          || p.status === "rejected"
          || p.status === "cancelled"
          || (stale && (p.status === "draft" || p.status === "active"))
        ) {
          observedProposals.push({ index: p.index, status: p.status, stale });
        }
      }
    }
    const blocked = computeBlockedBreaches(events, {
      policyHash: policy.hash,
      onChainProposals,
      staleTransactionIndex: effectiveSnapshot.staleTransactionIndex,
      ...(closedIndexes.size > 0 ? { closedIndexes } : {}),
      ...(executedIndexes.size > 0 ? { executedIndexes } : {}),
    });

    // 4. Read CoinGecko prices and pools and run deterministic tools (PLAN section 3.7 steps 2-4).
    const treasury = { ...rawTreasury, snapshot };
    const quote = opts.toolsConfig?.quote ?? USDC;
    const held = treasury.balances.filter((b) => b.holder === "vault" && b.amount !== "0").map((b) => b.asset.mint);
    const market = await readCoinGecko(opts.coingecko, [...held, quote.mint], held.filter((m) => m !== quote.mint), () => at);
    const hedge = typeof opts.hedge === "function" ? opts.hedge(at) : opts.hedge;
    const tools = await sizeOptions({
      policy,
      treasury,
      market,
      ...(opts.swap ? { swap: opts.swap } : {}),
      ...(hedge ? { hedge } : {}),
      ...(opts.toolsConfig ? { config: opts.toolsConfig } : {}),
      extras: { agentProposalsToday: proposalsToday },
      now: at,
    });
    const inputsHash = computeInputsHash(tools.inputs);
    const refusedOptions: RefusedOptionSummary[] = (tools.refused ?? []).map((r) => ({ id: r.id, reason: r.reason }));
    const eventMeta = (extraRefused: readonly RefusedOptionSummary[] = []) => {
      const allRefused = [...refusedOptions, ...extraRefused];
      return {
        ...(allRefused.length > 0 ? { refusedOptions: allRefused } : {}),
        ...(observedProposals.length > 0 ? { observedProposals } : {}),
      };
    };

    const recordAdvised = async (
      optionsList: AgentRunOption[],
      alertOnBreach: boolean,
      extraRefused: readonly RefusedOptionSummary[] = [],
      extraRefusedEvals: readonly PolicyEvaluation[] = [],
    ): Promise<AgentRunRecord> => {
      const allRefused = [...refusedOptions, ...extraRefused];
      const refusedEvals = [...(tools.refused ?? []).flatMap((r) => r.evaluations), ...extraRefusedEvals];
      const evaluations = optionsList.length === 0 && refusedEvals.length > 0
        ? mergeRefusedEvaluations(tools.evaluations, refusedEvals)
        : tools.evaluations;
      const refusedSummary = optionsList.length === 0 && allRefused.length > 0
        ? `Refused options by policy: ${allRefused.map((r) => `${r.id} (${r.reason})`).join("; ")}`
        : undefined;
      const advisoryNote = [thresholdWaitingReason, refusedSummary]
        .filter((part): part is string => part !== undefined)
        .join(" ");
      const record = AgentRunRecordSchema.parse({
        runId,
        multisig,
        trigger,
        at,
        policyHash: policy.hash,
        inputsHash,
        inputs: tools.inputs,
        evaluations,
        options: optionsList,
        status: "advised",
        ...(advisoryNote.length > 0 ? { error: advisoryNote } : {}),
      });
      await store.appendRun({ kind: "run", record, resolution: "advised", ...eventMeta(extraRefused) });
      const openBreaches = breaches(evaluations);
      if (alertOnBreach && openBreaches.length > 0 && policy.agent.actions.includes("alert")) {
        await this.#notify({
          type: "policy.breach",
          multisig,
          runId,
          reason: tools.reasons.join(" ") || `Policy breach: ${openBreaches.map((b) => b.rule).join(", ")}.`,
          severity: "warn",
          eventId: `policy-breach:${multisig}:${policy.hash}:${openBreaches.map((b) => b.rule).sort().join(",")}`,
        });
      }
      return record;
    };

    if (tools.status === "advised" || tools.options.length === 0) {
      return recordAdvised([], true);
    }

    if (policyApproval.state === "waitingForSignatures") {
      return recordAdvised(tools.options, true);
    }

    if (!policy.agent.mayPropose) {
      return recordAdvised(tools.options, true);
    }

    if (proposalsToday >= policy.agent.maxProposalsPerDay) {
      return recordAdvised(tools.options, false);
    }

    // Filter out any option whose breach key already has an open proposal or interrupted attempt.
    const eligible = tools.options.filter((option) => !blocked.has(breachKeyForOption(option, tools.evaluations)));
    if (eligible.length === 0) {
      return recordAdvised(tools.options, false);
    }

    // 5. Choice: rule order (default) or configured LlmProvider (unknown option id ignored -> rule order).
    const chosen = await chooseOption(this.#llm, {
      facts: { multisig, trigger, evaluations: tools.evaluations, reasons: tools.reasons },
      options: eligible.map((o) => ({ id: o.id, summary: o.summary })),
    });
    if (!chosen) return recordAdvised(tools.options, false);

    const chosenOption = eligible.find((o) => o.id === chosen.id);
    if (!chosenOption) return recordAdvised(tools.options, false);
    const breachKey = breachKeyForOption(chosenOption, tools.evaluations);

    // Defense-in-depth policy gate right before building any proposal transaction.
    const chosenPolicyCheck = evaluateOptionPolicy(policy, chosenOption, {
      snapshot: effectiveSnapshot,
      risk: tools.risk ?? { liquidReservesUsd: "0", exposure: [], concentration: [], leverage: "0" },
      ...(tools.stableAssets ? { stableAssets: tools.stableAssets } : {}),
      executionDiscountBps: chosenOption.effect.executionDiscountBps,
      postLeverage: chosenOption.effect.leverage,
    });
    if (!chosenPolicyCheck.ok) {
      return recordAdvised([], true, [{ id: chosenOption.id, reason: chosenPolicyCheck.reason }], chosenPolicyCheck.evaluations);
    }

    // 6. Draft the proposal with memo `agent:<runId>`, verify via proposal-only guard.
    let draft;
    try {
      draft = await draftProposal({
        rpc,
        agent: agentKey,
        multisig,
        runId,
        option: chosenOption,
        transactionIndex: tools.transactionIndex,
        ...(opts.builders ? { builders: opts.builders } : {}),
      });
    } catch (error) {
      const refusal = guardRefusal(error);
      if (refusal && retry < this.#maxCollisionRetries && (refusal.code === "wrongTransactionIndex" || refusal.code === "wrongPda")) {
        const latest = opts.verifyPermissionsOnChain !== false
          ? await verifyOnChainAgentPermissions(rpc, multisig, agentKey, opts.secondaryRpc ? { secondaryRpc: opts.secondaryRpc } : {})
          : await source.snapshot(multisig);
        if (BigInt(latest.transactionIndex) > BigInt(snapshot.transactionIndex)) {
          return this.#runWithRetries(trigger, retry + 1);
        }
      }
      const status = refusal ? "refused-by-guard" : "error";
      const resolution: RunResolution = refusal ? "refused-by-guard" : "failed-before-send";
      const record = AgentRunRecordSchema.parse({
        runId,
        multisig,
        trigger,
        at,
        policyHash: policy.hash,
        inputsHash,
        inputs: tools.inputs,
        evaluations: tools.evaluations,
        options: tools.options,
        chosen,
        status,
        error: refusal ? `${refusal.code}: ${refusal.message}` : errorMessage(error),
      });
      await store.appendRun({ kind: "run", record, breachKey, resolution, ...eventMeta() });
      return record;
    }

    // Crash-safety barrier: append the attempt BEFORE signing or sending. If the process stops mid-way
    // from here on, the next run reads this unresolved attempt from the append-only log and refuses to
    // emit a second proposal for `breachKey`.
    const attempt: ProposalAttempt = {
      kind: "attempt",
      runId,
      multisig,
      breachKey,
      optionId: chosenOption.id,
      transactionIndex: draft.transactionIndex,
      policyHash: policy.hash,
      inputsHash,
      at,
    };
    await store.appendAttempt(attempt);
    await opts.hooks?.afterAttemptPersisted?.(attempt);

    // 7. Sign each step through the proposal-only guard and submit in order.
    let sentAny = false;
    let finalSig: Sig | undefined;
    try {
      for (const step of draft.steps) {
        const bufferBytes = step.buffer !== undefined ? await readTransactionBuffer(rpc, step.buffer) : undefined;
        const signed = await opts.signStep(step, bufferBytes);
        sentAny = true;
        const sig = await rpc.send(signed.txB64, { skipPreflight: false });
        await confirmSignature(rpc, sig, {
          timeoutMs: opts.confirmTimeoutMs,
          pollMs: opts.confirmPollMs,
        });
        finalSig = sig;
      }
    } catch (error) {
      const refusal = guardRefusal(error);
      if (!sentAny) {
        const status = refusal ? "refused-by-guard" : "error";
        const resolution: RunResolution = refusal ? "refused-by-guard" : "failed-before-send";
        const record = AgentRunRecordSchema.parse({
          runId,
          multisig,
          trigger,
          at,
          policyHash: policy.hash,
          inputsHash,
          inputs: tools.inputs,
          evaluations: tools.evaluations,
          options: tools.options,
          chosen,
          status,
          error: refusal ? `${refusal.code}: ${refusal.message}` : errorMessage(error),
        });
        await store.appendRun({ kind: "run", record, breachKey, resolution, ...eventMeta() });
        return record;
      }

      // Check on chain whether another member won this transaction index (PDA uniqueness proves our tx could not land).
      const msg = errorMessage(error);
      if (retry < this.#maxCollisionRetries && draft.steps.length === 1) {
        const winner = await checkIndexCreator(rpc, multisig, draft.transactionIndex);
        if (winner !== null && winner !== agentKey) {
          const record = AgentRunRecordSchema.parse({
            runId,
            multisig,
            trigger,
            at,
            policyHash: policy.hash,
            inputsHash,
            inputs: tools.inputs,
            evaluations: tools.evaluations,
            options: tools.options,
            chosen,
            status: "error",
            error: `Index collision at ${draft.transactionIndex}; retrying at next index.`,
          });
          await store.appendRun({ kind: "run", record, breachKey, resolution: "failed-before-send", ...eventMeta() });
          return this.#runWithRetries(trigger, retry + 1);
        }
      }

      // Fail closed: keep `breachKey` blocked because a transaction may have landed on chain.
      const record = AgentRunRecordSchema.parse({
        runId,
        multisig,
        trigger,
        at,
        policyHash: policy.hash,
        inputsHash,
        inputs: tools.inputs,
        evaluations: tools.evaluations,
        options: tools.options,
        chosen,
        status: "error",
        error: msg,
      });
      await store.appendRun({ kind: "run", record, breachKey, resolution: "send-uncertain", ...eventMeta() });
      return record;
    }

    if (!finalSig) {
      const record = AgentRunRecordSchema.parse({
        runId,
        multisig,
        trigger,
        at,
        policyHash: policy.hash,
        inputsHash,
        inputs: tools.inputs,
        evaluations: tools.evaluations,
        options: tools.options,
        chosen,
        status: "error",
        error: "Proposal submission produced no transaction signature.",
      });
      await store.appendRun({ kind: "run", record, breachKey, resolution: "send-uncertain", ...eventMeta() });
      return record;
    }

    await opts.hooks?.afterProposalSent?.({ index: draft.transactionIndex, sig: finalSig, runId });

    // 8. Append the final `AgentRunRecord` and notify signers.
    const recordedOptions = tools.options.map((option) =>
      option.id === chosenOption.id ? { ...option, plan: { ...option.plan, memo: agentMemo(runId) } } : option,
    );
    const record = AgentRunRecordSchema.parse({
      runId,
      multisig,
      trigger,
      at,
      policyHash: policy.hash,
      inputsHash,
      inputs: tools.inputs,
      evaluations: tools.evaluations,
      options: recordedOptions,
      chosen,
      proposal: { index: draft.transactionIndex, sig: finalSig },
      status: "proposed",
    });
    await store.appendRun({ kind: "run", record, breachKey, resolution: "proposed", ...eventMeta() });

    await this.#notify({
      type: "agent.proposal",
      multisig,
      runId,
      index: draft.transactionIndex,
      reason: chosen.reason,
      severity: "info",
      eventId: `agent-proposal:${multisig}:${draft.transactionIndex}:${runId}`,
    });

    return record;
  }

  async #notify(event: Parameters<NonNullable<AgentRunnerOptions["onNotify"]>>[0]): Promise<void> {
    if (!this.#options.onNotify) return;
    try {
      await this.#options.onNotify(event);
    } catch {
      // Notification failure never invalidates a landed proposal or its audit record.
    }
  }
}

export function createAgentRunner(options: AgentRunnerOptions): AgentRunner {
  return new AgentRunner(options);
}

export { DEFAULT_MAX_AGE_MS, isTxRefusedError };
