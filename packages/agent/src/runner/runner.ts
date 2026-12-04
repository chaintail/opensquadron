/**
 * The agent runner (PLAN section 3.7): schedule, watcher triggers, Initiate-only startup and per-run
 * permission gate, breach-key deduplication across restarts, per-day proposal cap, crash-safe attempt
 * journaling, proposal-only guard signing, index-collision retry and append-only `AgentRunRecord` logging.
 */
import { createHash, randomBytes } from "node:crypto";
import type { Address, Rpc, Sig, SquadronSnapshot, U64, UnixMs } from "@opensquadron/contracts";
import {
  AgentRunRecordSchema, agentMemo, canonicalJson,
} from "@opensquadron/contracts/agentic";
import type { AgentRunOption, AgentRunRecord, NamedReading, Policy } from "@opensquadron/contracts/agentic";
import { breaches, checkPolicy } from "@opensquadron/policy";
import { decodeSquadsAccount, loadProposals, squadronSnapshot } from "@opensquadron/squads";
import { isTxRefusedError, transactionPda } from "@opensquadron/txcheck";
import { guardRefusal } from "../guard/index.ts";
import type { AgentSigner, GuardedSignature } from "../guard/server.ts";
import { chooseOption, createRuleProvider } from "../llm/index.ts";
import type { NamedLlmProvider } from "../llm/index.ts";
import {
  DEFAULT_MAX_AGE_MS, USDC, readCoinGecko, readTreasury, sizeOptions,
} from "../tools/index.ts";
import { draftProposal, readTransactionBuffer, signDraftStep } from "../tools/server.ts";
import type { DraftStep } from "../tools/server.ts";
import {
  AgentPermissionError, assertInitiateOnlyMember, breachKeyForOption, computeBlockedBreaches,
  countProposalsOnUtcDay, withAgentMemberKind,
} from "./rules.ts";
import type {
  AgentRunnerCommonOptions, AgentTrigger, ProposalAttempt, ProposalChainState,
  RunnerScheduleHandle, RunnerStartOptions, RunResolution, WatcherTriggerEvent,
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

/**
 * Reads the multisig account from two independent endpoints (`readVerified`) and asserts that `agentKey`
 * is an Initiate-only member (never Vote or Execute). Refuses any endpoint mismatch.
 */
export async function verifyOnChainAgentPermissions(
  rpc: Rpc,
  multisig: Address,
  agentKey: Address,
): Promise<SquadronSnapshot> {
  const { accounts, read } = await rpc.readVerified([multisig]);
  const [first, second] = read.endpoints;
  if (!read.match || read.endpoints.length !== 2 || !first || !second || first === second) {
    throw new Error("Refusing to start: the two RPC endpoints disagree on the multisig account.");
  }
  const info = accounts[0];
  if (!info || info.address !== multisig) {
    throw new AgentPermissionError("AGENT_NOT_MEMBER", `Multisig account ${multisig} was not found on chain.`);
  }
  const snapshot = squadronSnapshot(info, [], [], [agentKey]);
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
    const { rpc, source, multisig, agentKey, verifyPermissionsOnChain = true } = this.#options;
    if (verifyPermissionsOnChain) {
      await verifyOnChainAgentPermissions(rpc, multisig, agentKey);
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

    // 1. Verify on-chain Initiate-only permissions on every run (never trust cached permission state).
    const verifiedSnapshot = opts.verifyPermissionsOnChain !== false
      ? await verifyOnChainAgentPermissions(rpc, multisig, agentKey)
      : null;
    const rawTreasury = await readTreasury(source, multisig, this.#now);
    const snapshot = withAgentMemberKind(rawTreasury.snapshot, agentKey);
    assertInitiateOnlyMember(snapshot, agentKey);
    if (verifiedSnapshot && verifiedSnapshot.multisig !== snapshot.multisig) {
      throw new Error("Treasury snapshot multisig does not match verified on-chain multisig.");
    }

    // 2. Load and cryptographically verify the member-signed policy.
    const policy = await opts.policy();
    if (!policy) return null;

    const at = this.#now();
    const runId = this.#generateRunId(at);
    const policyCheck = await checkPolicy(policy, { multisig, snapshot });
    if (!policyCheck.ok) {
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
        error: `Policy check failed (${policyCheck.code}): ${policyCheck.detail}`,
      });
      await store.appendRun({ kind: "run", record, resolution: "error" });
      return record;
    }

    // 3. Read append-only audit store and on-chain proposals to reconstruct cap and dedupe state.
    const events = await store.readEvents(multisig);
    const proposalsToday = countProposalsOnUtcDay(events, at);
    let onChainProposals: ProposalChainState[] | undefined;
    try {
      onChainProposals = opts.proposals
        ? await opts.proposals(snapshot)
        : await readAllProposals(rpc, multisig, snapshot.slot);
    } catch {
      // Fail closed: leaving onChainProposals undefined treats previously proposed breaches as still open.
      onChainProposals = undefined;
    }
    const blocked = computeBlockedBreaches(events, { policyHash: policy.hash, onChainProposals });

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

    const recordAdvised = async (optionsList: AgentRunOption[], alertOnBreach: boolean): Promise<AgentRunRecord> => {
      const record = AgentRunRecordSchema.parse({
        runId,
        multisig,
        trigger,
        at,
        policyHash: policy.hash,
        inputsHash,
        inputs: tools.inputs,
        evaluations: tools.evaluations,
        options: optionsList,
        status: "advised",
      });
      await store.appendRun({ kind: "run", record, resolution: "advised" });
      const openBreaches = breaches(tools.evaluations);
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
          ? await verifyOnChainAgentPermissions(rpc, multisig, agentKey)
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
      await store.appendRun({ kind: "run", record, breachKey, resolution });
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
        await store.appendRun({ kind: "run", record, breachKey, resolution });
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
          await store.appendRun({ kind: "run", record, breachKey, resolution: "failed-before-send" });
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
      await store.appendRun({ kind: "run", record, breachKey, resolution: "send-uncertain" });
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
      await store.appendRun({ kind: "run", record, breachKey, resolution: "send-uncertain" });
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
    await store.appendRun({ kind: "run", record, breachKey, resolution: "proposed" });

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
