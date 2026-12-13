/**
 * The agent runner (PLAN section 3.7): schedule, watcher triggers, Initiate-only startup and per-run
 * permission gate, breach-key deduplication across restarts, per-day proposal cap, crash-safe attempt
 * journaling, proposal-only guard signing, index-collision retry and append-only `AgentRunRecord` logging.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  SigSchema,
} from "@opensquadron/contracts";
import type {
  AccountInfo, Address, ReadOptions, Rpc, Sig, SignatureStatus, SpendingLimitView, SquadronSnapshot, U64, UnixMs, VerifiedRead,
} from "@opensquadron/contracts";
import {
  AgentRunRecordSchema, agentMemo, canonicalJson,
} from "@opensquadron/contracts/agentic";
import type {
  AgentRunOption, AgentRunRecord, NamedReading, Policy, PolicyEvaluation,
} from "@opensquadron/contracts/agentic";
import { breaches, checkPolicyThreshold } from "@opensquadron/policy";
import { checkedTreasuryTime, compare } from "@opensquadron/risk";
import {
  SQUADS_PROGRAM_ID, accountFilters, decodeMultisig, decodeSquadsAccount, loadProposals, proposalPda, proposalStatus,
  spendingLimitView, squadronSnapshot, vaultPda,
} from "@opensquadron/squads";
import { isTxRefusedError, transactionPda } from "@opensquadron/txcheck";
import { guardRefusal } from "../guard/index.ts";
import type { AgentSigner, GuardedSignature } from "../guard/server.ts";
import { chooseOption, createRuleProvider } from "../llm/index.ts";
import type { NamedLlmProvider } from "../llm/index.ts";
import {
  DEFAULT_MAX_AGE_MS, USDC, evaluateOptionPolicy, namedInputs, readCoinGecko, readTreasury, sizeOptions,
} from "../tools/index.ts";
import { draftProposal, readTransactionBuffer, signDraftStep } from "../tools/server.ts";
import type { DraftStep } from "../tools/server.ts";
import {
  AgentPermissionError,
  DEFAULT_LOOKUP_MAX_SIGNATURES_PER_PROPOSAL,
  DEFAULT_LOOKUP_RUN_RPC_BUDGET,
  DEFAULT_MAX_UNRESOLVED_ATTEMPT_AGE_MS,
  DEFAULT_RUN_DEADLINE_MS,
  DEFAULT_RUN_RPC_BUDGET,
  DEFAULT_UNDECIDED_EXECUTE_MAX_RETRIES,
  MAX_LOOKUP_MAX_SIGNATURES_PER_PROPOSAL,
  MAX_LOOKUP_RUN_RPC_BUDGET,
  MAX_RUN_DEADLINE_MS,
  MAX_RUN_RPC_BUDGET,
  MAX_UNDECIDED_EXECUTE_MAX_RETRIES,
  MAX_UNRESOLVED_ATTEMPT_AGE_MS,
  MAX_VERIFIED_READ_ACCOUNTS,
  MIN_LOOKUP_MAX_SIGNATURES_PER_PROPOSAL,
  MIN_LOOKUP_RUN_RPC_BUDGET,
  MIN_RUN_DEADLINE_MS,
  MIN_RUN_RPC_BUDGET,
  MIN_UNDECIDED_EXECUTE_MAX_RETRIES,
  MIN_UNRESOLVED_ATTEMPT_AGE_MS,
  RESERVED_POST_LOOKUP_RPC_CALLS,
  RunRpcBudgetError,
  RunTimeoutError,
  SOLANA_BLOCKHASH_VALIDITY_BLOCKS,
  assertInitiateOnlyMember,
  breachKeyForOption,
  checkBlockHeightExpiry,
  closedAwaitingExecuteSignature,
  closedProposalIndexes,
  computeBlockedBreaches,
  countProposalsOnUtcDay,
  createLookupRunBudget,
  executeLookupCursorMap,
  isRunRpcBudgetError,
  isRunTimeoutError,
  isTerminalObservedState,
  listUnresolvedAttempts,
  observedProposalMap,
  proposalCreationHints,
  trackedProposalIndexes,
  withAgentMemberKind,
} from "./rules.ts";
import type {
  AgentRunnerCommonOptions, AgentTrigger, AttemptResolution, BlockHeightReading, ExecuteLookupCursor,
  ExecuteLookupRunBudget, ExecuteSignatureLookupHint, ExecuteSignatureLookupOutcome, ObservedProposalState,
  ProposalAttempt, ProposalChainState, RefusedOptionSummary, RunnerScheduleHandle, RunnerStartOptions,
  RunResolution, UnresolvedAttemptEntry, WatcherTriggerEvent,
} from "./types.ts";

/** Signs one drafted transaction step through the proposal-only guard. */
export type DraftStepSigner = (step: DraftStep, transactionBuffer?: Uint8Array) => Promise<GuardedSignature>;

export interface AgentRunnerOptions extends AgentRunnerCommonOptions {
  /** Signs drafted proposal-create or buffer-write steps; always passes through the proposal-only guard. */
  signStep: DraftStepSigner;
  /** Maximum retries when another creator wins the target transaction index first. Default 2. */
  maxCollisionRetries?: number;
}

/** Optional per-invocation execution controls passed by `AgentHost` (AG-24). */
export interface AgentRunnerRunOptions {
  signal?: AbortSignal;
  deadlineMs?: number;
  timeoutState?: { recorded: boolean };
}

export const DEFAULT_SCHEDULE_INTERVAL_MS = 60_000;
/** Default minimum interval (5 s) between automated watcher-triggered runs per squadron (AG-20). */
export const DEFAULT_MIN_WATCHER_RUN_INTERVAL_MS = 5_000;
const MAX_MIN_WATCHER_RUN_INTERVAL_MS = 3_600_000;
const DEFAULT_CONFIRM_TIMEOUT_MS = 30_000;
const DEFAULT_CONFIRM_POLL_MS = 250;
const NO_ACTIVE_POLICY_HASH = "0".repeat(64);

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

class TreasuryReadError extends Error {}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return "Run step failed.";
}

function abortReason(signal: AbortSignal, deadlineMs: number): Error {
  if (signal.reason instanceof Error) return signal.reason;
  return new RunTimeoutError(deadlineMs, "run");
}

function withAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined, deadlineMs = DEFAULT_RUN_DEADLINE_MS): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(abortReason(signal, deadlineMs));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(abortReason(signal, deadlineMs));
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

function sleepAbortable(ms: number, signal: AbortSignal | undefined, deadlineMs = DEFAULT_RUN_DEADLINE_MS): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortReason(signal, deadlineMs));
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortReason(signal!, deadlineMs));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function wrapBudgetedAbortableRpc(
  rpc: Rpc,
  budget: ExecuteLookupRunBudget,
  signal: AbortSignal,
  deadlineMs: number,
): Rpc {
  const charge = (calls: number): void => {
    if (signal.aborted) throw abortReason(signal, deadlineMs);
    if (!budget.tryConsume(calls)) {
      const exhausted = budget.lastExhausted?.();
      if (exhausted) {
        throw new RunRpcBudgetError(exhausted.maxCalls, exhausted.usedCalls, undefined, {
          scope: exhausted.scope,
          ...(exhausted.nextWindowAt !== undefined ? { nextWindowAt: exhausted.nextWindowAt } : {}),
        });
      }
      throw new RunRpcBudgetError(budget.maxCalls, budget.usedCalls);
    }
  };
  return {
    get endpoint() {
      return rpc.endpoint;
    },
    getAccount(address, o) {
      charge(1);
      return withAbort(rpc.getAccount(address, o), signal, deadlineMs);
    },
    getAccounts(addresses, o) {
      charge(1);
      return withAbort(rpc.getAccounts(addresses, o), signal, deadlineMs);
    },
    readVerified(addresses, o) {
      charge(2);
      return withAbort(rpc.readVerified(addresses, o), signal, deadlineMs);
    },
    getProgramAccounts(programId, filters, o) {
      charge(1);
      return withAbort(rpc.getProgramAccounts(programId, filters, o), signal, deadlineMs);
    },
    getLatestBlockhash(o) {
      charge(1);
      return withAbort(rpc.getLatestBlockhash(o), signal, deadlineMs);
    },
    simulate(txB64, o) {
      charge(1);
      return withAbort(rpc.simulate(txB64, o), signal, deadlineMs);
    },
    send(txB64, o) {
      charge(1);
      return withAbort(rpc.send(txB64, o), signal, deadlineMs);
    },
    getSignatureStatuses(signatures) {
      charge(1);
      return withAbort(rpc.getSignatureStatuses(signatures), signal, deadlineMs);
    },
  };
}

function isLookupOutcome(value: unknown): value is ExecuteSignatureLookupOutcome {
  return typeof value === "object"
    && value !== null
    && "status" in value
    && typeof (value as { status?: unknown }).status === "string";
}

function emptyLookupCursor(index: U64): ExecuteLookupCursor {
  return {
    index,
    proposal: { primaryDone: false, secondaryDone: false },
    transaction: { primaryDone: false, secondaryDone: false },
  };
}

function validateRunnerInt(name: string, value: number, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be a safe integer between ${min} and ${max}`);
  }
  return value;
}

function normalizeEndpoint(endpoint: string): string {
  return endpoint.trim().replace(/\/+$/, "").toLowerCase();
}

function hasDistinctSecondaryRpc(rpc: Rpc, secondaryRpc?: Rpc): secondaryRpc is Rpc {
  return Boolean(
    secondaryRpc
    && rpc.endpoint
    && secondaryRpc.endpoint
    && normalizeEndpoint(rpc.endpoint) !== normalizeEndpoint(secondaryRpc.endpoint),
  );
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
    || normalizeEndpoint(first) === normalizeEndpoint(second)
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

/**
 * Reads `addresses` via two-endpoint `rpc.readVerified` in chunks of at most
 * `MAX_VERIFIED_READ_ACCOUNTS` (100) accounts per request so `SolanaRpc`'s per-snapshot limit is
 * never exceeded (AG-15). Verifies receipts and endpoint agreement on every chunk.
 */
export async function readVerifiedChunked(
  rpc: Rpc,
  addresses: readonly Address[],
  options: ReadOptions = {},
  subject = "accounts",
): Promise<(AccountInfo | null)[]> {
  if (addresses.length === 0) return [];
  const out: (AccountInfo | null)[] = [];
  for (let offset = 0; offset < addresses.length; offset += MAX_VERIFIED_READ_ACCOUNTS) {
    const chunk = addresses.slice(offset, offset + MAX_VERIFIED_READ_ACCOUNTS);
    const verified = await rpc.readVerified(chunk, options);
    assertTwoEndpointRead(chunk, verified, subject);
    out.push(...verified.accounts);
  }
  return out;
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
    const perChunk = MAX_VERIFIED_READ_ACCOUNTS - 1;
    for (let offset = 0; offset < limitAddresses.length; offset += perChunk) {
      const limitChunk = limitAddresses.slice(offset, offset + perChunk);
      const batch = [multisig, ...limitChunk];
      const verified = await rpc.readVerified(batch, readOpts);
      assertTwoEndpointRead(batch, verified, "multisig and spending limit accounts");
      const refreshedMultisig = verified.accounts[0];
      if (!refreshedMultisig || refreshedMultisig.address !== multisig) {
        throw new AgentPermissionError("AGENT_NOT_MEMBER", `Multisig account ${multisig} was not found on chain.`);
      }
      verifiedMultisig = refreshedMultisig;
      for (let i = 0; i < limitChunk.length; i++) {
        const limitInfo = verified.accounts[i + 1];
        if (!limitInfo) continue; // Both endpoints agreed this limit closed between discovery and verification.
        verifiedLimits.push(spendingLimitView(limitInfo, multisig));
      }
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
  options: { timeoutMs?: number; pollMs?: number; signal?: AbortSignal } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS;
  const pollMs = options.pollMs ?? DEFAULT_CONFIRM_POLL_MS;
  const signal = options.signal;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (signal?.aborted) throw abortReason(signal, timeoutMs);
    const statuses = await withAbort(rpc.getSignatureStatuses([signature]), signal, timeoutMs);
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
    await sleepAbortable(pollMs, signal, timeoutMs);
  }
}

function isConfirmedSuccess(status: SignatureStatus | null | undefined): boolean {
  return Boolean(
    status
    && status.err === null
    && (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized"),
  );
}

function isConfirmedFailure(status: SignatureStatus | null | undefined): boolean {
  return Boolean(
    status
    && status.err !== null
    && (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized"),
  );
}

async function isExecuteSignatureConfirmed(rpc: Rpc, sig: Sig, secondaryRpc?: Rpc): Promise<boolean> {
  if (!SigSchema.safeParse(sig).success) return false;
  try {
    const [primary] = await rpc.getSignatureStatuses([sig]);
    if (!isConfirmedSuccess(primary)) return false;
    if (secondaryRpc) {
      if (!hasDistinctSecondaryRpc(rpc, secondaryRpc)) return false;
      const [secondary] = await secondaryRpc.getSignatureStatuses([sig]);
      if (!isConfirmedSuccess(secondary) || primary!.slot !== secondary!.slot) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function readBlockHeightFromEndpoint(
  endpointRpc: Rpc,
  getBlockHeight?: (rpc: Rpc) => Promise<BlockHeightReading>,
): Promise<BlockHeightReading> {
  if (getBlockHeight) return getBlockHeight(endpointRpc);
  const latest = await endpointRpc.getLatestBlockhash({ commitment: "confirmed" });
  if (
    !Number.isSafeInteger(latest.lastValidBlockHeight)
    || !Number.isSafeInteger(latest.slot)
    || latest.lastValidBlockHeight < SOLANA_BLOCKHASH_VALIDITY_BLOCKS
  ) {
    return { blockHeight: -1, slot: latest.slot };
  }
  return {
    blockHeight: latest.lastValidBlockHeight - SOLANA_BLOCKHASH_VALIDITY_BLOCKS,
    slot: latest.slot,
  };
}

async function resolveUnresolvedAttempt(args: {
  entry: UnresolvedAttemptEntry;
  rpc: Rpc;
  secondaryRpc?: Rpc;
  multisig: Address;
  agentKey: Address;
  effectiveSnapshot: SquadronSnapshot;
  onChainProposals: readonly ProposalChainState[] | undefined;
  observedByIndex: ReadonlyMap<U64, ObservedProposalState>;
  at: UnixMs;
  maxUnresolvedAttemptAgeMs: number;
  getBlockHeight?: (rpc: Rpc) => Promise<BlockHeightReading>;
}): Promise<{ resolution?: AttemptResolution; note?: string; flagged?: boolean }> {
  const {
    entry, rpc, secondaryRpc, multisig, agentKey, effectiveSnapshot, onChainProposals,
    observedByIndex, at, maxUnresolvedAttemptAgeMs, getBlockHeight,
  } = args;

  // 1. If the proposal is already visible on chain, adopt it (if ours) or release it (if lost collision).
  if (onChainProposals !== undefined && entry.index !== "0") {
    const chain = onChainProposals.find((p) => p.index === entry.index);
    if (chain !== undefined) {
      if (chain.creator !== agentKey) {
        return {
          resolution: {
            runId: entry.runId,
            index: entry.index,
            breachKey: entry.breachKey,
            outcome: "released-collision",
            reason: "Another member created the proposal at this transaction index.",
            at,
          },
        };
      }
      return {
        resolution: {
          runId: entry.runId,
          index: entry.index,
          breachKey: entry.breachKey,
          outcome: "adopted",
          ...(entry.createSig !== undefined ? { createSig: entry.createSig } : {}),
          reason: "Proposal found on chain created by the agent key.",
          at,
        },
      };
    }
  }

  let unknownReason: string | undefined;

  // 2. When a create transaction signature is recorded, resolve from signature statuses on both endpoints.
  if (entry.createSig !== undefined) {
    if (!hasDistinctSecondaryRpc(rpc, secondaryRpc)) {
      unknownReason = "cannot verify create transaction status across two independent RPC endpoints";
    } else {
      try {
        const [primary] = await rpc.getSignatureStatuses([entry.createSig]);
        const [secondary] = await secondaryRpc.getSignatureStatuses([entry.createSig]);
        if (isConfirmedSuccess(primary) && isConfirmedSuccess(secondary) && primary!.slot === secondary!.slot) {
          return {
            resolution: {
              runId: entry.runId,
              index: entry.index,
              breachKey: entry.breachKey,
              outcome: "adopted",
              createSig: entry.createSig,
              reason: "Create transaction confirmed on both RPC endpoints.",
              at,
            },
          };
        }
        if (isConfirmedFailure(primary) && isConfirmedFailure(secondary) && primary!.slot === secondary!.slot) {
          return {
            resolution: {
              runId: entry.runId,
              index: entry.index,
              breachKey: entry.breachKey,
              outcome: "released-failed",
              createSig: entry.createSig,
              reason: "Create transaction confirmed failed on both RPC endpoints.",
              at,
            },
          };
        }
        if (primary !== null && primary !== undefined || secondary !== null && secondary !== undefined) {
          unknownReason = "create transaction signature status is pending or disagrees across RPC endpoints";
        } else if (entry.lastValidBlockHeight === undefined) {
          unknownReason = "create transaction signature is unknown on both endpoints and no lastValidBlockHeight was recorded";
        } else {
          const [primaryBh, secondaryBh] = await Promise.all([
            readBlockHeightFromEndpoint(rpc, getBlockHeight),
            readBlockHeightFromEndpoint(secondaryRpc, getBlockHeight),
          ]);
          const expiry = checkBlockHeightExpiry({
            primary: primaryBh,
            secondary: secondaryBh,
            verifiedSlot: effectiveSnapshot.slot,
            lastValidBlockHeight: entry.lastValidBlockHeight,
            ...(entry.attemptSlot !== undefined ? { attemptSlot: entry.attemptSlot } : {}),
          });
          if (expiry.state === "expired") {
            // Re-check signature status on both endpoints after observing expiry to avoid a TOCTOU race.
            const [rePrimary] = await rpc.getSignatureStatuses([entry.createSig]);
            const [reSecondary] = await secondaryRpc.getSignatureStatuses([entry.createSig]);
            if (isConfirmedSuccess(rePrimary) && isConfirmedSuccess(reSecondary) && rePrimary!.slot === reSecondary!.slot) {
              return {
                resolution: {
                  runId: entry.runId,
                  index: entry.index,
                  breachKey: entry.breachKey,
                  outcome: "adopted",
                  createSig: entry.createSig,
                  reason: "Create transaction confirmed on both RPC endpoints during expiry re-check.",
                  at,
                },
              };
            }
            if (isConfirmedFailure(rePrimary) && isConfirmedFailure(reSecondary) && rePrimary!.slot === reSecondary!.slot) {
              return {
                resolution: {
                  runId: entry.runId,
                  index: entry.index,
                  breachKey: entry.breachKey,
                  outcome: "released-failed",
                  createSig: entry.createSig,
                  reason: "Create transaction confirmed failed on both RPC endpoints during expiry re-check.",
                  at,
                },
              };
            }
            if ((rePrimary === null || rePrimary === undefined) && (reSecondary === null || reSecondary === undefined)) {
              return {
                resolution: {
                  runId: entry.runId,
                  index: entry.index,
                  breachKey: entry.breachKey,
                  outcome: "released-expired",
                  createSig: entry.createSig,
                  reason: `Create transaction unknown on both endpoints past lastValidBlockHeight (${entry.lastValidBlockHeight}) at block height ${expiry.minBlockHeight} (slot ${expiry.minSlot}).`,
                  at,
                },
              };
            }
            unknownReason = "create transaction status changed or disagreed across endpoints on expiry re-check";
          } else if (expiry.state === "implausible") {
            unknownReason = `block-height expiry check failed slot plausibility (${expiry.reason})`;
          } else {
            unknownReason = `create transaction signature is unknown and block height ${expiry.minBlockHeight} has not passed lastValidBlockHeight ${entry.lastValidBlockHeight}`;
          }
        }
      } catch {
        unknownReason = "failed reading create transaction status from both RPC endpoints";
      }
    }
  } else if (entry.index !== "0" && BigInt(entry.index) <= BigInt(effectiveSnapshot.transactionIndex)) {
    // 3a. Bare attempt without createSig where multisig transactionIndex already reached entry.index.
    const creator = await checkIndexCreator(rpc, multisig, entry.index);
    if (creator !== null && creator !== agentKey) {
      return {
        resolution: {
          runId: entry.runId,
          index: entry.index,
          breachKey: entry.breachKey,
          outcome: "released-collision",
          reason: "Another member created the transaction at this index.",
          at,
        },
      };
    }
    if (creator === agentKey) {
      return {
        resolution: {
          runId: entry.runId,
          index: entry.index,
          breachKey: entry.breachKey,
          outcome: "adopted",
          reason: "Transaction account at attempt index belongs to the agent key.",
          at,
        },
      };
    }
    unknownReason = "multisig transaction index already advanced without a recorded create signature";
  } else if (entry.index !== "0" && entry.lastValidBlockHeight !== undefined && hasDistinctSecondaryRpc(rpc, secondaryRpc)) {
    // 3b. Bare attempt where two-endpoint multisig proves no transaction at entry.index ever landed.
    try {
      const [primaryBh, secondaryBh] = await Promise.all([
        readBlockHeightFromEndpoint(rpc, getBlockHeight),
        readBlockHeightFromEndpoint(secondaryRpc, getBlockHeight),
      ]);
      const expiry = checkBlockHeightExpiry({
        primary: primaryBh,
        secondary: secondaryBh,
        verifiedSlot: effectiveSnapshot.slot,
        lastValidBlockHeight: entry.lastValidBlockHeight,
        ...(entry.attemptSlot !== undefined ? { attemptSlot: entry.attemptSlot } : {}),
      });
      if (expiry.state === "expired") {
        // Re-verify multisig transactionIndex after observing expiry to prevent TOCTOU.
        const [refreshed] = await readVerifiedChunked(
          rpc,
          [multisig],
          { minContextSlot: effectiveSnapshot.slot },
          "multisig account",
        );
        if (refreshed && BigInt(decodeMultisig(refreshed).transactionIndex.toString()) < BigInt(entry.index)) {
          return {
            resolution: {
              runId: entry.runId,
              index: entry.index,
              breachKey: entry.breachKey,
              outcome: "released-expired",
              reason: `Attempt never landed on chain and expired past lastValidBlockHeight (${entry.lastValidBlockHeight}) at block height ${expiry.minBlockHeight} (slot ${expiry.minSlot}).`,
              at,
            },
          };
        }
        unknownReason = "multisig transaction index advanced during expiry re-check";
      } else if (expiry.state === "implausible") {
        unknownReason = `block-height expiry check failed slot plausibility (${expiry.reason})`;
      } else {
        unknownReason = `attempt has not landed and block height ${expiry.minBlockHeight} has not passed lastValidBlockHeight ${entry.lastValidBlockHeight}`;
      }
    } catch {
      unknownReason = "failed checking block-height expiry across both RPC endpoints";
    }
  } else {
    unknownReason = "attempt has no recorded create signature and cannot verify expiry across two independent RPC endpoints";
  }

  // Never age-out a proposal already observed as terminal rejected/cancelled (preserves AG-13 episode block).
  const observed = observedByIndex.get(entry.index);
  if (observed?.status === "rejected" || observed?.status === "cancelled") {
    return {
      resolution: {
        runId: entry.runId,
        index: entry.index,
        breachKey: entry.breachKey,
        outcome: "adopted",
        ...(entry.createSig !== undefined ? { createSig: entry.createSig } : {}),
        reason: `Adopted attempt whose proposal was already observed ${observed.status}.`,
        at,
      },
    };
  }

  // 4. Bounded age release with explicit flag when status remains unknown past maxUnresolvedAttemptAgeMs.
  const ageMs = at - entry.at;
  if (ageMs >= maxUnresolvedAttemptAgeMs && onChainProposals !== undefined) {
    const reason = `Released aged-out unresolved attempt ${entry.runId} (index ${entry.index}, breach ${entry.breachKey}) after ${ageMs} ms without confirmed status (${unknownReason ?? "status unknown"}).`;
    return {
      resolution: {
        runId: entry.runId,
        index: entry.index,
        breachKey: entry.breachKey,
        outcome: "released-aged-out",
        ...(entry.createSig !== undefined ? { createSig: entry.createSig } : {}),
        flagged: true,
        reason,
        at,
      },
      note: `Flagged: ${reason}`,
      flagged: true,
    };
  }

  // Still unknown within bounded age: keep blocked and report clearly in the run record.
  return {
    note: `Unresolved attempt ${entry.runId} (index ${entry.index}, breach ${entry.breachKey}): ${unknownReason ?? "create transaction status unknown"}; keeping breach blocked.`,
  };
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
    const [acc] = await readVerifiedChunked(rpc, [txAddr], {}, "transaction account");
    if (!acc) return null;
    for (const kind of ["VaultTransaction", "ConfigTransaction", "Batch"] as const) {
      try {
        return decodeSquadsAccount(acc, kind).creator.toBase58();
      } catch {
        // Try the next Squads transaction account type.
      }
    }
    return null;
  } catch {
    return null;
  }
}

interface QueuedRunnerSlot {
  trigger: AgentTrigger;
  isWatcher: boolean;
  force: boolean;
  runOptions?: AgentRunnerRunOptions;
  promise: Promise<AgentRunRecord | null>;
  resolve: (value: AgentRunRecord | null) => void;
  reject: (reason: unknown) => void;
}

interface ActiveRunExecution {
  signal: AbortSignal;
  deadlineMs: number;
  budget: ExecuteLookupRunBudget;
  timeoutState: { recorded: boolean };
}

export class AgentRunner {
  readonly #options: AgentRunnerOptions;
  readonly #llm: NamedLlmProvider | ReturnType<typeof createRuleProvider>;
  readonly #now: () => UnixMs;
  readonly #generateRunId: (now: UnixMs) => string;
  readonly #maxCollisionRetries: number;
  readonly #maxUnresolvedAttemptAgeMs: number;
  readonly #minRunIntervalMs: number;
  readonly #runDeadlineMs: number;
  readonly #runRpcCallBudget: number;
  readonly #lookupRpcCallBudget: number;
  readonly #lookupMaxSignaturesPerProposal: number;
  readonly #undecidedExecuteMaxRetries: number;
  #activeRun: Promise<AgentRunRecord | null> | null = null;
  #queuedRun: QueuedRunnerSlot | null = null;
  #lastWatcherRunAt: UnixMs | null = null;
  #scheduled = false;

  constructor(options: AgentRunnerOptions) {
    const maxAge = options.maxUnresolvedAttemptAgeMs ?? DEFAULT_MAX_UNRESOLVED_ATTEMPT_AGE_MS;
    if (!Number.isSafeInteger(maxAge) || maxAge < MIN_UNRESOLVED_ATTEMPT_AGE_MS || maxAge > MAX_UNRESOLVED_ATTEMPT_AGE_MS) {
      throw new RangeError(
        `maxUnresolvedAttemptAgeMs must be a safe integer between ${MIN_UNRESOLVED_ATTEMPT_AGE_MS} and ${MAX_UNRESOLVED_ATTEMPT_AGE_MS}`,
      );
    }
    const minRunInterval = options.minRunIntervalMs ?? DEFAULT_MIN_WATCHER_RUN_INTERVAL_MS;
    if (!Number.isSafeInteger(minRunInterval) || minRunInterval < 0 || minRunInterval > MAX_MIN_WATCHER_RUN_INTERVAL_MS) {
      throw new RangeError(
        `minRunIntervalMs must be a safe integer between 0 and ${MAX_MIN_WATCHER_RUN_INTERVAL_MS}`,
      );
    }
    const runDeadlineMs = validateRunnerInt(
      "runDeadlineMs",
      options.runDeadlineMs ?? DEFAULT_RUN_DEADLINE_MS,
      MIN_RUN_DEADLINE_MS,
      MAX_RUN_DEADLINE_MS,
    );
    const runRpcCallBudget = validateRunnerInt(
      "runRpcCallBudget",
      options.runRpcCallBudget ?? DEFAULT_RUN_RPC_BUDGET,
      MIN_RUN_RPC_BUDGET,
      MAX_RUN_RPC_BUDGET,
    );
    const lookupRpcCallBudget = validateRunnerInt(
      "lookupRpcCallBudget",
      options.lookupRpcCallBudget ?? DEFAULT_LOOKUP_RUN_RPC_BUDGET,
      MIN_LOOKUP_RUN_RPC_BUDGET,
      MAX_LOOKUP_RUN_RPC_BUDGET,
    );
    const lookupMaxSignaturesPerProposal = validateRunnerInt(
      "lookupMaxSignaturesPerProposal",
      options.lookupMaxSignaturesPerProposal ?? DEFAULT_LOOKUP_MAX_SIGNATURES_PER_PROPOSAL,
      MIN_LOOKUP_MAX_SIGNATURES_PER_PROPOSAL,
      MAX_LOOKUP_MAX_SIGNATURES_PER_PROPOSAL,
    );
    const undecidedExecuteMaxRetries = validateRunnerInt(
      "undecidedExecuteMaxRetries",
      options.undecidedExecuteMaxRetries ?? DEFAULT_UNDECIDED_EXECUTE_MAX_RETRIES,
      MIN_UNDECIDED_EXECUTE_MAX_RETRIES,
      MAX_UNDECIDED_EXECUTE_MAX_RETRIES,
    );
    this.#options = options;
    this.#llm = (options.llm as NamedLlmProvider | undefined) ?? createRuleProvider();
    this.#now = options.now ?? Date.now;
    this.#generateRunId = options.generateRunId ?? makeRunId;
    this.#maxCollisionRetries = options.maxCollisionRetries ?? 2;
    this.#maxUnresolvedAttemptAgeMs = maxAge;
    this.#minRunIntervalMs = minRunInterval;
    this.#runDeadlineMs = runDeadlineMs;
    this.#runRpcCallBudget = runRpcCallBudget;
    this.#lookupRpcCallBudget = lookupRpcCallBudget;
    this.#lookupMaxSignaturesPerProposal = lookupMaxSignaturesPerProposal;
    this.#undecidedExecuteMaxRetries = undecidedExecuteMaxRetries;
  }

  get multisig(): Address {
    return this.#options.multisig;
  }

  get agentKey(): Address {
    return this.#options.agentKey;
  }

  /** True while a run is in flight or a coalesced follow-up run is queued for this squadron (AG-20). */
  get isBusy(): boolean {
    return this.#activeRun !== null || this.#queuedRun !== null;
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

  /** Waits for any in-flight or coalesced queued runs to finish. */
  async drain(): Promise<void> {
    while (this.#activeRun !== null || this.#queuedRun !== null) {
      const pending = this.#activeRun ?? this.#queuedRun?.promise;
      if (pending) await pending.catch(() => undefined);
    }
  }

  /**
   * Executes one serialized run for `trigger` with per-squadron coalescing (AG-20):
   * at most one run is in flight and at most one follow-up run is queued, covering every trigger
   * that arrived while the active run was executing. Sequential watcher triggers within
   * `minRunIntervalMs` (default 5 s) of the previous watcher run are throttled.
   */
  run(trigger: AgentTrigger, runOptions?: AgentRunnerRunOptions): Promise<AgentRunRecord | null> {
    const isWatcher = trigger.startsWith("watcher.");
    const force = trigger === "runNow";
    if (this.#activeRun === null) {
      if (
        isWatcher
        && this.#minRunIntervalMs > 0
        && this.#lastWatcherRunAt !== null
        && this.#now() - this.#lastWatcherRunAt < this.#minRunIntervalMs
      ) {
        return Promise.resolve(null);
      }
      return this.#startRunSlot(trigger, isWatcher, runOptions);
    }
    if (this.#queuedRun !== null) {
      if (force) this.#queuedRun.force = true;
      return this.#queuedRun.promise;
    }
    const { promise, resolve, reject } = Promise.withResolvers<AgentRunRecord | null>();
    this.#queuedRun = {
      trigger,
      isWatcher,
      force,
      ...(runOptions !== undefined ? { runOptions } : {}),
      promise,
      resolve,
      reject,
    };
    return promise;
  }

  #startRunSlot(
    trigger: AgentTrigger,
    isWatcher: boolean,
    runOptions?: AgentRunnerRunOptions,
  ): Promise<AgentRunRecord | null> {
    let work: Promise<AgentRunRecord | null> | null = null;
    work = (async () => {
      const deadlineMs = runOptions?.deadlineMs !== undefined
        ? validateRunnerInt("deadlineMs", runOptions.deadlineMs, MIN_RUN_DEADLINE_MS, MAX_RUN_DEADLINE_MS)
        : this.#runDeadlineMs;
      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort(new RunTimeoutError(deadlineMs, "run"));
      }, deadlineMs);
      timer.unref();
      const signal = runOptions?.signal
        ? AbortSignal.any([controller.signal, runOptions.signal])
        : controller.signal;
      const exec: ActiveRunExecution = {
        signal,
        deadlineMs,
        budget: createLookupRunBudget(this.#runRpcCallBudget, this.#options.hostRpcBudget),
        timeoutState: runOptions?.timeoutState ?? { recorded: false },
      };
      try {
        return await this.#runWithRetries(trigger, 0, exec);
      } finally {
        clearTimeout(timer);
        if (isWatcher) this.#lastWatcherRunAt = this.#now();
        if (this.#activeRun === work) {
          this.#activeRun = null;
        }
        const next = this.#queuedRun;
        if (next !== null) {
          this.#queuedRun = null;
          this.#startRunSlot(next.trigger, next.isWatcher, next.runOptions).then(next.resolve, next.reject);
        }
      }
    })();
    this.#activeRun = work;
    return work;
  }

  async #runWithRetries(
    trigger: AgentTrigger,
    retry: number,
    exec: ActiveRunExecution,
  ): Promise<AgentRunRecord | null> {
    const opts = this.#options;
    const { multisig, agentKey, source, store } = opts;
    const { signal, deadlineMs, budget: runBudget, timeoutState } = exec;
    const rpc = wrapBudgetedAbortableRpc(opts.rpc, runBudget, signal, deadlineMs);
    const secondaryRpc = opts.secondaryRpc
      ? wrapBudgetedAbortableRpc(opts.secondaryRpc, runBudget, signal, deadlineMs)
      : undefined;
    const abortableSource: typeof source = {
      snapshot: (m) => withAbort(source.snapshot(m), signal, deadlineMs),
      balances: (s) => withAbort(source.balances(s), signal, deadlineMs),
      positions: (s) => withAbort(source.positions(s), signal, deadlineMs),
      ...(source.balancesWithEvidence ? {
        balancesWithEvidence: s => withAbort(source.balancesWithEvidence!(s), signal, deadlineMs),
      } : {}),
      ...(source.positionsWithEvidence ? {
        positionsWithEvidence: s => withAbort(source.positionsWithEvidence!(s), signal, deadlineMs),
      } : {}),
    };

    let currentPolicyHash: string | undefined;
    const partialObserved: ObservedProposalState[] = [];
    const partialClosed: U64[] = [];
    const partialCursors: ExecuteLookupCursor[] = [];
    const partialUnfinished: U64[] = [];

    try {
      if (await withAbort(Promise.resolve(opts.isPaused?.(trigger)), signal, deadlineMs)) return null;

      // AG-26: fail fast with zero RPC calls when this squadron's per-window share is already spent.
      if (opts.hostRpcBudget !== undefined && opts.hostRpcBudget.remaining() <= 0) {
        try {
          const localPolicy = await withAbort(Promise.resolve(opts.policy()), signal, deadlineMs);
          if (localPolicy) currentPolicyHash = localPolicy.hash;
        } catch {
          // Ignore policy-read errors while reporting spent RPC budget.
        }
        throw new RunRpcBudgetError(
          opts.hostRpcBudget.maxCalls,
          opts.hostRpcBudget.usedCalls,
          undefined,
          {
            scope: opts.hostRpcBudget.scope ?? "window",
            ...(opts.hostRpcBudget.resetAt ? { nextWindowAt: opts.hostRpcBudget.resetAt() } : {}),
          },
        );
      }

      // 1. Verify on-chain Initiate-only permissions (including spending limits) on every run.
      const verifiedSnapshot = opts.verifyPermissionsOnChain !== false
        ? await verifyOnChainAgentPermissions(rpc, multisig, agentKey, secondaryRpc ? { secondaryRpc } : {})
        : null;
      const rawTreasury = await readTreasury(abortableSource, multisig, this.#now).catch(error => {
        if (isRunTimeoutError(error) || isRunRpcBudgetError(error) || signal.aborted) throw error;
        // Source errors may include endpoints. Persist a safe, actionable explanation instead.
        throw new TreasuryReadError("Current treasury balances and positions could not be verified. No proposal was sent.");
      });
      const snapshot = withAgentMemberKind(rawTreasury.snapshot, agentKey);
      assertInitiateOnlyMember(snapshot, agentKey);
      if (verifiedSnapshot && verifiedSnapshot.multisig !== snapshot.multisig) {
        throw new Error("Treasury snapshot multisig does not match verified on-chain multisig.");
      }
      const effectiveSnapshot = verifiedSnapshot ?? snapshot;
      const observed = opts.readVaultIndexes ?? [];
      if (observed.some(index => !snapshot.vaults.some(vault =>
        vault.index === index && vault.address === vaultPda(multisig, index)))) {
        throw new TreasuryReadError("A configured vault was missing from the treasury read. Monitoring is incomplete. No proposal was sent.");
      }
      const readOnly = observed.filter(index => !verifiedSnapshot?.vaults.some(vault => vault.index === index));
      const coverageNote = readOnly.length
        ? `Monitoring includes read-only vaults (${readOnly.join(", ")}). These vaults are outside the verified proposal scope. No proposal was sent.`
        : undefined;

      // 2. Load and cryptographically verify the ACTIVE member-signed policy against the verified snapshot (AG-18).
      const policy = await withAbort(Promise.resolve(opts.policy()), signal, deadlineMs);
      if (!policy) {
        const reason = (await withAbort(Promise.resolve(opts.noActivePolicyReason?.(effectiveSnapshot)), signal, deadlineMs))?.trim();
        if (!reason) return null;
        const at = this.#now();
        const runId = this.#generateRunId(at);
        const record = AgentRunRecordSchema.parse({
          runId,
          multisig,
          trigger,
          at,
          policyHash: NO_ACTIVE_POLICY_HASH,
          inputsHash: computeInputsHash([]),
          inputs: [],
          evaluations: [],
          options: [],
          status: "advised",
          error: reason,
        });
        await store.appendRun({ kind: "run", record, resolution: "advised" });
        return record;
      }
      currentPolicyHash = policy.hash;

      const at = this.#now();
      const runId = this.#generateRunId(at);
      const coSignatures = (await withAbort(Promise.resolve(opts.policySignatures?.(policy)), signal, deadlineMs)) ?? [];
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
          error: `Active policy v${policy.version} suspended (${policyApproval.code}): proposing is disabled until members sign and promote a new policy version (${policyApproval.detail})`,
        });
        await store.appendRun({ kind: "run", record, resolution: "error" });
        return record;
      }
      const thresholdWaitingReason = policyApproval.state === "waitingForSignatures"
        ? `Active policy v${policy.version} suspended: proposing is disabled until members sign and promote a new policy version (${policyApproval.message}; ${policyApproval.validSignatures} of ${policyApproval.threshold} current voting members signed).`
        : undefined;

      // 3. Read append-only audit store and on-chain proposals to reconstruct cap and dedupe state.
      const events = await store.readEvents(multisig);
      const proposalsToday = countProposalsOnUtcDay(events, at);
      const trackedIndexes = trackedProposalIndexes(events);
      const priorObserved = observedProposalMap(events);
      const priorCursors = executeLookupCursorMap(events);
      const priorClosed = closedProposalIndexes(events);
      const unresolvedEntries = listUnresolvedAttempts(events);
      const unresolvedIndexes = new Set(unresolvedEntries.map((u) => u.index));
      let onChainProposals: ProposalChainState[] | undefined;
      const closedIndexes = new Set<U64>();
      const newlyClosedProposals: U64[] = [];
      try {
        onChainProposals = opts.proposals
          ? await withAbort(opts.proposals(effectiveSnapshot), signal, deadlineMs)
          : await readAllProposals(rpc, multisig, effectiveSnapshot.slot);
      } catch (error) {
        if (isRunTimeoutError(error) || signal.aborted) throw error;
        // Fail closed: leaving onChainProposals undefined treats previously proposed breaches as still open.
        onChainProposals = undefined;
      }
      // Cross-check EVERY tracked proposal omitted from discovery directly via chunked two-endpoint
      // PDA reads (at most 100 accounts per readVerified call, AG-15), including indexes <=
      // staleTransactionIndex (AG-9), so GPA omission never unblocks an open proposal and confirmed
      // closed accounts are recorded and retired from future PDA polls.
      if (!opts.proposals && onChainProposals !== undefined && trackedIndexes.length > 0) {
        const seen = new Set(onChainProposals.map((p) => p.index));
        const missing = trackedIndexes.filter((idx) => !seen.has(idx));
        if (missing.length > 0) {
          try {
            const pdas = missing.map((idx) => proposalPda(multisig, idx));
            const verifiedAccounts = await readVerifiedChunked(
              rpc,
              pdas,
              { minContextSlot: effectiveSnapshot.slot },
              "tracked proposal accounts",
            );
            const multisigTxIndex = BigInt(effectiveSnapshot.transactionIndex);
            for (let i = 0; i < missing.length; i++) {
              const idx = missing[i]!;
              const acc = verifiedAccounts[i];
              if (!acc) {
                // Only mark as closed when the multisig transactionIndex confirms idx was actually created.
                if (BigInt(idx) <= multisigTxIndex) {
                  closedIndexes.add(idx);
                  newlyClosedProposals.push(idx);
                  partialClosed.push(idx);
                }
                continue;
              }
              const decoded = decodeSquadsAccount(acc, "Proposal");
              if (decoded.multisig.toBase58() !== multisig || decoded.transactionIndex.toString() !== idx) {
                throw new Error(`Proposal PDA mismatch for index ${idx}.`);
              }
              const st = proposalStatus(decoded, effectiveSnapshot, "vault");
              let creator = agentKey;
              if (unresolvedIndexes.has(idx)) {
                const verifiedCreator = await checkIndexCreator(rpc, multisig, idx);
                if (verifiedCreator !== null) creator = verifiedCreator;
              }
              onChainProposals.push({ index: idx, status: st.status, stale: st.stale, creator });
            }
          } catch (error) {
            if (isRunTimeoutError(error) || signal.aborted) throw error;
            // Fail closed: leave missing indexes out of closedIndexes so they remain blocked.
          }
        }
      }

      // Reconcile unresolved `attempt` / `send-uncertain` entries from both endpoints (AG-14).
      const attemptResolutions: AttemptResolution[] = [];
      const attemptNotes: string[] = [];
      const flaggedAttemptNotes: string[] = [];
      for (const entry of unresolvedEntries) {
        if (signal.aborted) throw abortReason(signal, deadlineMs);
        const settled = await resolveUnresolvedAttempt({
          entry,
          rpc,
          ...(secondaryRpc ? { secondaryRpc } : {}),
          multisig,
          agentKey,
          effectiveSnapshot,
          onChainProposals,
          observedByIndex: priorObserved,
          at,
          maxUnresolvedAttemptAgeMs: this.#maxUnresolvedAttemptAgeMs,
          ...(opts.getBlockHeight ? { getBlockHeight: opts.getBlockHeight } : {}),
        });
        if (settled.resolution) attemptResolutions.push(settled.resolution);
        if (settled.note) {
          attemptNotes.push(settled.note);
          if (settled.flagged) flaggedAttemptNotes.push(settled.note);
        }
      }

      const executeSignatures = new Map<U64, Sig>();
      const observedProposals: ObservedProposalState[] = [];
      const executeLookupCursors: ExecuteLookupCursor[] = [];
      const unfinishedLookups = new Set<U64>();
      const lookupNotes: string[] = [];
      const unobservedNoted = new Set<U64>();
      const undecidedAlerts: Array<{ index: U64; attempts: number; reason: string }> = [];

      // AG-24: one shared bounded lookup RPC budget per run, reserving post-lookup calls so other
      // breached rules still evaluate and propose even when lookup budget is spent.
      const reservedPostLookup = Math.min(
        RESERVED_POST_LOOKUP_RPC_CALLS,
        Math.max(0, runBudget.maxCalls - this.#lookupRpcCallBudget),
      );
      const maxLookupCalls = Math.min(
        this.#lookupRpcCallBudget,
        Math.max(0, runBudget.remaining() - reservedPostLookup),
      );
      const lookupBudget = createLookupRunBudget(maxLookupCalls, runBudget);

      const creationHints = proposalCreationHints(events);
      const closedCandidates = [...new Set<U64>([
        ...closedIndexes,
        ...closedAwaitingExecuteSignature(events, policy.hash),
      ])].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0));

      const executeSigners = effectiveSnapshot.members.filter((m) => m.execute).map((m) => m.key);
      const voteSigners = effectiveSnapshot.members.filter((m) => m.vote).map((m) => m.key);

      const recordUndecided = (
        idx: U64,
        priorCursor: ExecuteLookupCursor | undefined,
        cursor: ExecuteLookupCursor,
        reason: string,
        options: { unobserved?: boolean } = {},
      ): void => {
        const attempts = (priorCursor?.undecidedAttempts ?? 0) + 1;
        const reachedLimit = attempts >= this.#undecidedExecuteMaxRetries;
        const alreadyReported = priorCursor?.reported === true;
        const nextCursor: ExecuteLookupCursor = {
          ...cursor,
          undecidedAttempts: attempts,
          ...(reachedLimit || alreadyReported ? { reported: true } : {}),
          lastReason: reason.slice(0, 500),
        };
        unfinishedLookups.add(idx);
        partialUnfinished.push(idx);
        executeLookupCursors.push(nextCursor);
        partialCursors.push(nextCursor);
        if (reachedLimit) {
          lookupNotes.push(
            `Closed proposal #${idx}: undecided after ${attempts} attempts (${reason}); keeping breach blocked — review required.`,
          );
          if (!alreadyReported) {
            undecidedAlerts.push({ index: idx, attempts, reason });
          }
        } else if (options.unobserved) {
          unobservedNoted.add(idx);
          lookupNotes.push(
            `Closed proposal #${idx} was unobserved before closure and remains undecided (attempt ${attempts}/${this.#undecidedExecuteMaxRetries}; ${reason}); keeping breach blocked and retrying on next run (treated as rejected for this episode while undecided, fail closed).`,
          );
        } else {
          lookupNotes.push(
            `Closed proposal #${idx}: lookup unfinished — undecided (attempt ${attempts}/${this.#undecidedExecuteMaxRetries}; ${reason}); keeping breach blocked and retrying on next run.`,
          );
        }
      };

      for (const idx of closedCandidates) {
        if (signal.aborted) throw abortReason(signal, deadlineMs);
        const prior = priorObserved.get(idx);
        // AG-24 point 1: once a proposal's final state is positively decided, never look it up again.
        if (isTerminalObservedState(prior)) {
          continue;
        }
        const stale = BigInt(idx) <= BigInt(effectiveSnapshot.staleTransactionIndex);
        const priorCursor = priorCursors.get(idx);
        const priorAttempts = priorCursor?.undecidedAttempts ?? 0;

        if (opts.executeSignature) {
          // AG-27: after the stated retry count, background ticks keep the proposal undecided and fail-closed
          // without burning RPC every tick; an explicit `runNow` still retries within budget.
          if (priorAttempts >= this.#undecidedExecuteMaxRetries && trigger !== "runNow") {
            unfinishedLookups.add(idx);
            partialUnfinished.push(idx);
            lookupNotes.push(
              `Closed proposal #${idx}: undecided after ${priorAttempts} attempts (${priorCursor?.lastReason ?? "no verified outcome"}); keeping breach blocked until resolved or retried via runNow.`,
            );
            continue;
          }
          if (lookupBudget.remaining() <= 0) {
            const carried = priorCursor ?? emptyLookupCursor(idx);
            unfinishedLookups.add(idx);
            partialUnfinished.push(idx);
            executeLookupCursors.push(carried);
            partialCursors.push(carried);
            lookupNotes.push(
              `Closed proposal #${idx}: lookup unfinished (run RPC budget of ${lookupBudget.maxCalls} calls spent); keeping breach blocked until next run.`,
            );
            continue;
          }
          const baseHint = creationHints.get(idx);
          const hint: ExecuteSignatureLookupHint = {
            ...(baseHint ?? {}),
            ...(priorCursor !== undefined ? { cursor: priorCursor } : {}),
            budget: lookupBudget,
            maxSignatures: this.#lookupMaxSignaturesPerProposal,
            signal,
            isStale: stale,
            // When !stale, no Squads config change has modified members since creation.
            ...(!stale ? { executeSigners, voteSigners } : {}),
          };
          try {
            const rawResult = await withAbort(
              Promise.resolve(opts.executeSignature(idx, hint)),
              signal,
              deadlineMs,
            );
            if (isLookupOutcome(rawResult)) {
              if (rawResult.status === "executed") {
                const confirmed = await isExecuteSignatureConfirmed(rpc, rawResult.executeSig, secondaryRpc);
                if (confirmed) {
                  executeSignatures.set(idx, rawResult.executeSig);
                  const decided: ObservedProposalState = {
                    index: idx,
                    status: "executed",
                    stale,
                    executeSig: rawResult.executeSig,
                  };
                  observedProposals.push(decided);
                  partialObserved.push(decided);
                } else {
                  recordUndecided(
                    idx,
                    priorCursor,
                    priorCursor ?? emptyLookupCursor(idx),
                    "execute signature confirmation failed",
                  );
                }
              } else if (rawResult.status === "rejected" || rawResult.status === "cancelled") {
                const decided: ObservedProposalState = { index: idx, status: rawResult.status, stale };
                observedProposals.push(decided);
                partialObserved.push(decided);
              } else if (rawResult.status === "unfinished") {
                if (rawResult.transientError === true) {
                  recordUndecided(idx, priorCursor, rawResult.cursor, rawResult.reason);
                } else {
                  const carried: ExecuteLookupCursor = {
                    ...rawResult.cursor,
                    ...(priorCursor?.undecidedAttempts !== undefined ? { undecidedAttempts: priorCursor.undecidedAttempts } : {}),
                    ...(priorCursor?.reported ? { reported: true } : {}),
                    ...(priorCursor?.lastReason !== undefined ? { lastReason: priorCursor.lastReason } : {}),
                  };
                  unfinishedLookups.add(idx);
                  partialUnfinished.push(idx);
                  executeLookupCursors.push(carried);
                  partialCursors.push(carried);
                  lookupNotes.push(
                    `Closed proposal #${idx}: lookup unfinished (${rawResult.reason}); keeping breach blocked until next run.`,
                  );
                }
              } else {
                // Complete scan reached creation boundary with no positively verified execute, reject, or cancel.
                if (prior !== undefined && stale && (prior.status === "draft" || prior.status === "active")) {
                  // AG-11: last observed draft/active and now stale -> dead-stale, unblocks and never rescanned.
                  const decided: ObservedProposalState = { index: idx, status: prior.status, stale: true };
                  observedProposals.push(decided);
                  partialObserved.push(decided);
                } else {
                  // AG-27: never store an unverified not-found as a permanent `rejected`; keep undecided,
                  // retry within budget on later runs, and report after `undecidedExecuteMaxRetries` attempts.
                  recordUndecided(
                    idx,
                    priorCursor,
                    emptyLookupCursor(idx),
                    "no verified execute, reject, or cancel found",
                    { unobserved: prior === undefined },
                  );
                }
              }
            } else if (typeof rawResult === "string" && rawResult.length > 0) {
              const confirmed = await isExecuteSignatureConfirmed(rpc, rawResult, secondaryRpc);
              if (confirmed) {
                executeSignatures.set(idx, rawResult);
                const decided: ObservedProposalState = {
                  index: idx,
                  status: "executed",
                  stale,
                  executeSig: rawResult,
                };
                observedProposals.push(decided);
                partialObserved.push(decided);
              } else {
                recordUndecided(
                  idx,
                  priorCursor,
                  priorCursor ?? emptyLookupCursor(idx),
                  "execute signature confirmation failed",
                );
              }
            } else {
              // Legacy lookup returned null cleanly.
              if (prior !== undefined && stale && (prior.status === "draft" || prior.status === "active")) {
                const decided: ObservedProposalState = { index: idx, status: prior.status, stale: true };
                observedProposals.push(decided);
                partialObserved.push(decided);
              } else {
                recordUndecided(
                  idx,
                  priorCursor,
                  emptyLookupCursor(idx),
                  "no verified execute signature returned",
                  { unobserved: prior === undefined },
                );
              }
            }
          } catch (error) {
            if (isRunTimeoutError(error) || isRunRpcBudgetError(error) || signal.aborted) throw error;
            // Fail closed on transient lookup error: keep undecided and retry on next run.
            recordUndecided(idx, priorCursor, priorCursor ?? emptyLookupCursor(idx), "lookup error");
          }
        } else if (prior !== undefined && stale && (prior.status === "draft" || prior.status === "active")) {
          // AG-11 without server lookup: last observed draft/active and now stale -> dead-stale.
          const decided: ObservedProposalState = { index: idx, status: prior.status, stale: true };
          observedProposals.push(decided);
          partialObserved.push(decided);
        } else if (prior === undefined && closedIndexes.has(idx)) {
          unobservedNoted.add(idx);
          lookupNotes.push(
            `Closed proposal #${idx} was unobserved before closure; treated as rejected for this episode (fail closed).`,
          );
        }
      }

      if (onChainProposals !== undefined && trackedIndexes.length > 0) {
        const trackedSet = new Set(trackedIndexes);
        for (const p of onChainProposals) {
          if (!trackedSet.has(p.index)) continue;
          const stale = p.stale || BigInt(p.index) <= BigInt(effectiveSnapshot.staleTransactionIndex);
          const prior = priorObserved.get(p.index);
          // AG-11 & AG-24 point 1: record EVERY observed status transition (including draft and active)
          // so a later close knows what the proposal was last observed to be.
          if (!prior || prior.status !== p.status || prior.stale !== stale) {
            const obs: ObservedProposalState = { index: p.index, status: p.status, stale };
            observedProposals.push(obs);
            partialObserved.push(obs);
          }
        }
      }

      const blocked = computeBlockedBreaches(events, {
        policyHash: policy.hash,
        onChainProposals,
        staleTransactionIndex: effectiveSnapshot.staleTransactionIndex,
        agentKey,
        ...(closedIndexes.size > 0 ? { closedIndexes } : {}),
        ...(executeSignatures.size > 0 ? { executeSignatures } : {}),
        ...(attemptResolutions.length > 0 ? { attemptResolutions } : {}),
        ...(observedProposals.length > 0 ? { extraObserved: observedProposals } : {}),
        ...(unfinishedLookups.size > 0 ? { unfinishedLookups } : {}),
      });
      // AG-11: explicitly note unobserved closed proposals blocking active breaches in the run record.
      for (const [breachKey, block] of blocked) {
        if (
          block.reason === "rejected-episode"
          && (closedIndexes.has(block.index) || priorClosed.has(block.index))
          && priorObserved.get(block.index) === undefined
          && !unobservedNoted.has(block.index)
        ) {
          unobservedNoted.add(block.index);
          lookupNotes.push(
            `Closed proposal #${block.index} (breach ${breachKey}) was unobserved before closure; treated as rejected for this episode (fail closed).`,
          );
        }
      }

      // 4. Read CoinGecko prices and pools and run deterministic tools (PLAN section 3.7 steps 2-4).
      const treasury = { ...rawTreasury, snapshot };
      const quote = opts.toolsConfig?.quote ?? USDC;
      const held = treasury.balances.filter((b) => b.holder === "vault" && b.amount !== "0").map((b) => b.asset.mint);
      const market = await withAbort(
        readCoinGecko(opts.coingecko, [...held, quote.mint], held.filter((m) => m !== quote.mint), this.#now),
        signal,
        deadlineMs,
      );
      const hedge = coverageNote ? undefined : typeof opts.hedge === "function" ? opts.hedge(this.#now()) : opts.hedge;
      const tools = await withAbort(
        sizeOptions({
          policy,
          treasury,
          market,
          ...(opts.swap && !coverageNote ? { swap: opts.swap } : {}),
          ...(hedge ? { hedge } : {}),
          ...(opts.toolsConfig ? { config: opts.toolsConfig } : {}),
          extras: { agentProposalsToday: proposalsToday },
          clock: this.#now,
        }),
        signal,
        deadlineMs,
      );
      const inputsHash = computeInputsHash(tools.inputs);
      const refusedOptions: RefusedOptionSummary[] = (tools.refused ?? []).map((r) => ({ id: r.id, reason: r.reason }));
      const uniqueClosed = [...new Set(newlyClosedProposals)];
      const uniqueUnfinished = [...unfinishedLookups];
      const eventMeta = (extraRefused: readonly RefusedOptionSummary[] = []) => {
        const allRefused = [...refusedOptions, ...extraRefused];
        return {
          ...(allRefused.length > 0 ? { refusedOptions: allRefused } : {}),
          ...(observedProposals.length > 0 ? { observedProposals } : {}),
          ...(uniqueClosed.length > 0 ? { closedProposals: uniqueClosed } : {}),
          ...(attemptResolutions.length > 0 ? { attemptResolutions } : {}),
          ...(executeLookupCursors.length > 0 ? { executeLookupCursors } : {}),
          ...(uniqueUnfinished.length > 0 ? { unfinishedLookups: uniqueUnfinished } : {}),
        };
      };

      const emitUndecidedAlerts = async (): Promise<void> => {
        for (const alert of undecidedAlerts) {
          await this.#notify({
            type: "policy.breach",
            multisig,
            runId,
            index: alert.index,
            reason: `Closed proposal #${alert.index} remains undecided after ${alert.attempts} attempts (${alert.reason}); keeping breach blocked pending review.`,
            severity: "warn",
            eventId: `undecided-execute:${multisig}:${alert.index}`,
          });
        }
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
        // An absent valuation must be distinguishable from a completed check with no breaches.
        const valuationNote = tools.evaluations.length === 0 && optionsList.length === 0
          ? market.provider !== "coingecko" ? "No current CoinGecko prices. Proposal sizing was skipped."
            : "A complete, current treasury valuation could not be verified. Proposal sizing was skipped."
          : undefined;
        const advisoryNote = [coverageNote, thresholdWaitingReason, refusedSummary, valuationNote, ...attemptNotes, ...lookupNotes]
          .filter((part): part is string => part !== undefined && part.length > 0)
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
        await emitUndecidedAlerts();
        const openBreaches = breaches(evaluations);
        if (
          alertOnBreach
          && policyApproval.state === "approved"
          && openBreaches.length > 0
          && policy.agent.actions.includes("alert")
        ) {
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

      if (coverageNote || tools.status === "advised" || tools.options.length === 0) {
        return recordAdvised([], policyApproval.state === "approved");
      }

      if (policyApproval.state === "waitingForSignatures") {
        return recordAdvised(tools.options, false);
      }

      if (!policy.agent.mayPropose) {
        return recordAdvised(tools.options, true);
      }

      if (proposalsToday >= policy.agent.maxProposalsPerDay) {
        return recordAdvised(tools.options, false);
      }

      // Filter out any option whose breach key already has an open proposal, unfinished lookup, or rejected episode.
      const eligible = tools.options.filter((option) => !blocked.has(breachKeyForOption(option, tools.evaluations)));
      if (eligible.length === 0) {
        return recordAdvised(tools.options, false);
      }

      // 5. Choice: rule order (default) or configured LlmProvider (unknown option id ignored -> rule order).
      const chosen = await withAbort(
        chooseOption(this.#llm, {
          facts: { multisig, trigger, evaluations: tools.evaluations, reasons: tools.reasons },
          options: eligible.map((o) => ({ id: o.id, summary: o.summary })),
        }),
        signal,
        deadlineMs,
      );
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
        draft = await withAbort(
          draftProposal({
            rpc,
            agent: agentKey,
            multisig,
            runId,
            option: chosenOption,
            transactionIndex: tools.transactionIndex,
            ...(opts.builders ? { builders: opts.builders } : {}),
          }),
          signal,
          deadlineMs,
        );
      } catch (error) {
        if (isRunTimeoutError(error) || signal.aborted) throw error;
        const refusal = guardRefusal(error);
        if (refusal && retry < this.#maxCollisionRetries && (refusal.code === "wrongTransactionIndex" || refusal.code === "wrongPda")) {
          const latest = opts.verifyPermissionsOnChain !== false
            ? await verifyOnChainAgentPermissions(rpc, multisig, agentKey, secondaryRpc ? { secondaryRpc } : {})
            : await abortableSource.snapshot(multisig);
          if (BigInt(latest.transactionIndex) > BigInt(snapshot.transactionIndex)) {
            return this.#runWithRetries(trigger, retry + 1, exec);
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
      // from here on, the next run reads this unresolved attempt from the append-only log and resolves
      // it from both RPC endpoints (or releases and flags it after the bounded age).
      if (signal.aborted) throw abortReason(signal, deadlineMs);
      const createStep = draft.steps.at(-1)!;
      const attemptLastValidBlockHeight = createStep.prepared.lastValidBlockHeight;
      const attemptSlot = effectiveSnapshot.slot;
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
        lastValidBlockHeight: attemptLastValidBlockHeight,
        attemptSlot,
      };
      await store.appendAttempt(attempt);
      await opts.hooks?.afterAttemptPersisted?.(attempt);

      // 7. Sign each step through the proposal-only guard and submit in order.
      const checkRun = async () => {
        const latest = await withAbort(Promise.resolve(opts.policy()), signal, deadlineMs);
        if (!latest || latest.hash !== policy.hash) throw new Error("Active policy changed during the run.");
        if (await withAbort(Promise.resolve(opts.isPaused?.(trigger)), signal, deadlineMs)) {
          throw new Error("Agent paused or duty disabled during the run.");
        }
        const now = this.#now();
        const maxAge = Math.min(opts.toolsConfig?.maxAgeMs ?? DEFAULT_MAX_AGE_MS, DEFAULT_MAX_AGE_MS);
        checkedTreasuryTime(treasury, now, maxAge);
        checkedTreasuryTime(market, now, maxAge);
        const current = namedInputs(treasury, market, now, maxAge);
        if (current.some((row, i) => row.stale && !tools.inputs[i]?.stale)) {
          throw new Error("A treasury price or pool observation expired during the run.");
        }
        if (signal.aborted) throw abortReason(signal, deadlineMs);
      };
      let sentAny = false;
      let finalSig: Sig | undefined;
      let createStepSig: Sig | undefined;
      let createStepLastValidBlockHeight = attemptLastValidBlockHeight;
      try {
        for (let i = 0; i < draft.steps.length; i++) {
          if (signal.aborted) throw abortReason(signal, deadlineMs);
          const step = draft.steps[i]!;
          const isCreateStep = i === draft.steps.length - 1;
          const bufferBytes = step.buffer !== undefined ? await readTransactionBuffer(rpc, step.buffer) : undefined;
          await checkRun();
          const signed = await withAbort(opts.signStep(step, bufferBytes), signal, deadlineMs);
          if (isCreateStep) {
            createStepSig = signed.signature;
            createStepLastValidBlockHeight = step.prepared.lastValidBlockHeight;
          }
          await checkRun();
          sentAny = true;
          const sig = await rpc.send(signed.txB64, { skipPreflight: false });
          if (isCreateStep) {
            createStepSig = sig;
          }
          await confirmSignature(rpc, sig, {
            timeoutMs: opts.confirmTimeoutMs,
            pollMs: opts.confirmPollMs,
            signal,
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
          if (isRunTimeoutError(error) || signal.aborted) timeoutState.recorded = true;
          await store.appendRun({ kind: "run", record, breachKey, resolution, ...eventMeta() });
          return record;
        }

        // Check on chain whether another member won this transaction index (PDA uniqueness proves our tx could not land).
        const msg = errorMessage(error);
        if (!signal.aborted && retry < this.#maxCollisionRetries && draft.steps.length === 1) {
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
            return this.#runWithRetries(trigger, retry + 1, exec);
          }
        }

        // Fail closed: keep `breachKey` blocked and persist create signature + block height for AG-14 resolution.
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
        if (isRunTimeoutError(error) || signal.aborted) timeoutState.recorded = true;
        await store.appendRun({
          kind: "run",
          record,
          breachKey,
          resolution: "send-uncertain",
          ...(createStepSig !== undefined ? { createSig: createStepSig } : {}),
          lastValidBlockHeight: createStepLastValidBlockHeight,
          attemptSlot,
          ...eventMeta(),
        });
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
        await store.appendRun({
          kind: "run",
          record,
          breachKey,
          resolution: "send-uncertain",
          ...(createStepSig !== undefined ? { createSig: createStepSig } : {}),
          lastValidBlockHeight: createStepLastValidBlockHeight,
          attemptSlot,
          ...eventMeta(),
        });
        return record;
      }

      await opts.hooks?.afterProposalSent?.({ index: draft.transactionIndex, sig: finalSig, runId });

      // 8. Append the final `AgentRunRecord` and notify signers.
      const recordedOptions = tools.options.map((option) =>
        option.id === chosenOption.id ? { ...option, plan: { ...option.plan, memo: agentMemo(runId) } } : option,
      );
      const proposedNote = [...flaggedAttemptNotes, ...lookupNotes]
        .filter((part) => part.length > 0)
        .join(" ");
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
        ...(proposedNote.length > 0 ? { error: proposedNote } : {}),
      });
      await store.appendRun({
        kind: "run",
        record,
        breachKey,
        resolution: "proposed",
        attemptSlot,
        ...eventMeta(),
      });
      await emitUndecidedAlerts();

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
    } catch (error) {
      if (isRunTimeoutError(error) || isRunRpcBudgetError(error) || error instanceof TreasuryReadError || signal.aborted) {
        if (!timeoutState.recorded) {
          timeoutState.recorded = true;
          const at = this.#now();
          const runId = this.#generateRunId(at);
          if (currentPolicyHash === undefined && (isRunRpcBudgetError(error) || error instanceof TreasuryReadError)) {
            try {
              const localPolicy = await Promise.resolve(opts.policy());
              if (localPolicy) currentPolicyHash = localPolicy.hash;
            } catch {
              // Fall back to NO_ACTIVE_POLICY_HASH.
            }
          }
          const msg = isRunTimeoutError(error) || isRunRpcBudgetError(error) || error instanceof TreasuryReadError
            ? error.message
            : abortReason(signal, deadlineMs).message;
          const record = AgentRunRecordSchema.parse({
            runId,
            multisig,
            trigger,
            at,
            policyHash: currentPolicyHash ?? NO_ACTIVE_POLICY_HASH,
            inputsHash: computeInputsHash([]),
            inputs: [],
            evaluations: [],
            options: [],
            status: "error",
            error: msg,
          });
          await store.appendRun({
            kind: "run",
            record,
            resolution: "error",
            ...(partialObserved.length > 0 ? { observedProposals: partialObserved } : {}),
            ...(partialClosed.length > 0 ? { closedProposals: [...new Set(partialClosed)] } : {}),
            ...(partialCursors.length > 0 ? { executeLookupCursors: partialCursors } : {}),
            ...(partialUnfinished.length > 0 ? { unfinishedLookups: [...new Set(partialUnfinished)] } : {}),
          });
          if (isRunRpcBudgetError(error) && error.scope === "window") {
            await this.#notify({
              type: "policy.breach",
              multisig,
              runId,
              reason: msg,
              severity: "warn",
              eventId: `agent-budget-spent:${multisig}:${error.nextWindowAt ?? at}`,
            });
          }
          return record;
        }
        return null;
      }
      throw error;
    }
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
