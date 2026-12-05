/**
 * Pure runner rules: Initiate-only permission checks, breach-key extraction, restart-safe dedupe folding
 * over the append-only audit log, and UTC-day proposal cap accounting. Safe for browser bundles.
 */
import type { Address, Member, Sig, SquadronSnapshot, U64, UnixMs } from "@opensquadron/contracts";
import type { AgentRunOption, AgentRunRecord, PolicyEvaluation } from "@opensquadron/contracts/agentic";
import { PERMISSION_MASK } from "@opensquadron/contracts/agentic";
import { permissionMask } from "@opensquadron/policy";
import type {
  AgentPermissionCheck, AgentPermissionRefusalCode, AttemptResolution, AuditEvent, BlockHeightExpiryResult,
  BlockHeightReading, BreachBlock, ClosedProposalDecisionInput, ClosedProposalOutcome, ExecuteLookupCursor,
  ExecuteLookupRunBudget, ExecuteSignatureLookupHint, ExhaustedBudgetInfo, ObservedProposalState, ProposalAttempt,
  ProposalChainState, UnresolvedAttemptEntry,
} from "./types.ts";

/** Maximum accounts passed in one `rpc.readVerified` snapshot (matches `SolanaRpc`'s 100-account cap, AG-15). */
export const MAX_VERIFIED_READ_ACCOUNTS = 100;
/** Default total RPC calls allowed per agent run across all operations (AG-24). */
export const DEFAULT_RUN_RPC_BUDGET = 120;
/** Minimum configurable total RPC call budget per run (AG-24). */
export const MIN_RUN_RPC_BUDGET = 10;
/** Maximum configurable total RPC call budget per run (AG-24). */
export const MAX_RUN_RPC_BUDGET = 2_000;
/** Default shared RPC call budget per run for all closed-proposal history lookups combined (AG-24). */
export const DEFAULT_LOOKUP_RUN_RPC_BUDGET = 60;
/** Minimum configurable lookup RPC call budget per run (AG-24). */
export const MIN_LOOKUP_RUN_RPC_BUDGET = 2;
/** Maximum configurable lookup RPC call budget per run (AG-24). */
export const MAX_LOOKUP_RUN_RPC_BUDGET = 500;
/** Default maximum signatures scanned per undecided closed proposal per run (25 per PDA, AG-24). */
export const DEFAULT_LOOKUP_MAX_SIGNATURES_PER_PROPOSAL = 50;
/** Minimum configurable per-proposal signature scan cap per run (AG-24). */
export const MIN_LOOKUP_MAX_SIGNATURES_PER_PROPOSAL = 2;
/** Maximum configurable per-proposal signature scan cap per run (AG-24). */
export const MAX_LOOKUP_MAX_SIGNATURES_PER_PROPOSAL = 1_000;
/** Default retry attempts for an undecided closed-proposal execute lookup before reporting to members (AG-27). */
export const DEFAULT_UNDECIDED_EXECUTE_MAX_RETRIES = 5;
/** Minimum configurable retry attempts for an undecided closed-proposal execute lookup (AG-27). */
export const MIN_UNDECIDED_EXECUTE_MAX_RETRIES = 1;
/** Maximum configurable retry attempts for an undecided closed-proposal execute lookup (AG-27). */
export const MAX_UNDECIDED_EXECUTE_MAX_RETRIES = 100;
/** Minimum RPC calls reserved within a run for post-lookup rule evaluation and proposal submission (AG-24). */
export const RESERVED_POST_LOOKUP_RPC_CALLS = 20;
/** Default wall-clock deadline (30 s) per agent run (AG-24). */
export const DEFAULT_RUN_DEADLINE_MS = 30_000;
/** Minimum configurable run deadline (50 ms). */
export const MIN_RUN_DEADLINE_MS = 50;
/** Maximum configurable run deadline (5 minutes). */
export const MAX_RUN_DEADLINE_MS = 300_000;
/** Solana consensus blockhash lifetime in blocks (`MAX_PROCESSING_AGE`, AG-14). */
export const SOLANA_BLOCKHASH_VALIDITY_BLOCKS = 150;
/** Extra blocks required past `lastValidBlockHeight` on both endpoints before releasing an attempt (AG-14). */
export const EXPIRY_BLOCK_HEIGHT_MARGIN = 5;
/** Maximum slot or block-height gap accepted between the two endpoints or against the verified slot (AG-14). */
export const MAX_ENDPOINT_SLOT_GAP = 150;
/** Minimum slots that must elapse after `attemptSlot` before a blockhash can plausibly expire (AG-14). */
export const MIN_EXPIRY_SLOT_ADVANCE = 151;
/** Default bounded age (15 minutes) after which an unknown unresolved attempt is released and flagged (AG-14). */
export const DEFAULT_MAX_UNRESOLVED_ATTEMPT_AGE_MS = 15 * 60 * 1000;
/** Minimum configurable bounded age for unresolved attempts (1 minute). */
export const MIN_UNRESOLVED_ATTEMPT_AGE_MS = 60_000;
/** Maximum configurable bounded age for unresolved attempts (24 hours). */
export const MAX_UNRESOLVED_ATTEMPT_AGE_MS = 24 * 60 * 60 * 1000;

/** Raised when the agent member on chain is absent, lacks Initiate, or holds Vote, Execute or a spending limit. */
export class AgentPermissionError extends Error {
  readonly code: AgentPermissionRefusalCode;
  constructor(code: AgentPermissionRefusalCode, detail: string) {
    super(detail);
    this.name = "AgentPermissionError";
    this.code = code;
  }
}

export function isAgentPermissionError(error: unknown): error is AgentPermissionError {
  return error instanceof AgentPermissionError;
}

/** Raised when an agent run or audit scan exceeds its configured wall-clock deadline (AG-24). */
export class RunTimeoutError extends Error {
  readonly deadlineMs: number;
  readonly kind: "run" | "audit";
  constructor(deadlineMs: number, kind: "run" | "audit" = "run", detail?: string) {
    super(
      detail
        ?? `${kind === "audit" ? "Proposal audit scan" : "Agent run"} timed out after ${deadlineMs} ms (deadline exceeded); in-flight RPC calls aborted.`,
    );
    this.name = "RunTimeoutError";
    this.deadlineMs = deadlineMs;
    this.kind = kind;
  }
}

export function isRunTimeoutError(error: unknown): error is RunTimeoutError {
  return error instanceof RunTimeoutError;
}

/** Raised when a run exceeds its bounded per-run or per-squadron windowed RPC call budget (AG-24, AG-26). */
export class RunRpcBudgetError extends Error {
  readonly maxCalls: number;
  readonly usedCalls: number;
  readonly scope: "run" | "window";
  readonly nextWindowAt?: UnixMs;
  constructor(
    maxCalls: number,
    usedCalls: number,
    detail?: string,
    options: { scope?: "run" | "window"; nextWindowAt?: UnixMs } = {},
  ) {
    const scope = options.scope ?? "run";
    const defaultDetail = scope === "window"
      ? options.nextWindowAt !== undefined
        ? `budget spent, next window at ${new Date(options.nextWindowAt).toISOString()} (${usedCalls}/${maxCalls} RPC calls in window).`
        : `budget spent, next window (${usedCalls}/${maxCalls} RPC calls in window).`
      : `Agent run RPC budget exhausted (${usedCalls}/${maxCalls} calls).`;
    super(detail ?? defaultDetail);
    this.name = "RunRpcBudgetError";
    this.maxCalls = maxCalls;
    this.usedCalls = usedCalls;
    this.scope = scope;
    if (options.nextWindowAt !== undefined) this.nextWindowAt = options.nextWindowAt;
  }
}

export function isRunRpcBudgetError(error: unknown): error is RunRpcBudgetError {
  return error instanceof RunRpcBudgetError;
}

/** Creates a bounded RPC call budget tracker, optionally nested inside a parent/squadron budget (AG-24, AG-26). */
export function createLookupRunBudget(
  maxCalls: number,
  parent?: ExecuteLookupRunBudget,
): ExecuteLookupRunBudget {
  if (!Number.isSafeInteger(maxCalls) || maxCalls < 0) {
    throw new RangeError("maxCalls must be a non-negative safe integer");
  }
  let exhausted: ExhaustedBudgetInfo | null = null;
  const budget: ExecuteLookupRunBudget = {
    maxCalls,
    usedCalls: 0,
    scope: "run",
    remaining(): number {
      const local = Math.max(0, maxCalls - budget.usedCalls);
      return parent ? Math.min(local, parent.remaining()) : local;
    },
    tryConsume(calls = 1): boolean {
      if (!Number.isSafeInteger(calls) || calls < 0) return false;
      if (calls === 0) return true;
      if (budget.usedCalls + calls > maxCalls) {
        exhausted = { scope: "run", maxCalls, usedCalls: budget.usedCalls };
        return false;
      }
      if (parent && !parent.tryConsume(calls)) {
        const parentInfo = parent.lastExhausted?.();
        exhausted = parentInfo ?? {
          scope: parent.scope ?? "window",
          maxCalls: parent.maxCalls,
          usedCalls: parent.usedCalls,
          ...(parent.resetAt ? { nextWindowAt: parent.resetAt() } : {}),
        };
        return false;
      }
      exhausted = null;
      budget.usedCalls += calls;
      return true;
    },
    lastExhausted(): ExhaustedBudgetInfo | null {
      return exhausted;
    },
  };
  return budget;
}

/**
 * Verifies that `agentKey` is an Initiate-only member of `snapshot` (mask 1: Initiate without Vote or
 * Execute) and is not named on any spending limit.
 */
export function checkAgentMemberPermissions(snapshot: SquadronSnapshot, agentKey: Address): AgentPermissionCheck {
  const member = snapshot.members.find((m) => m.key === agentKey);
  if (!member) {
    return { ok: false, code: "AGENT_NOT_MEMBER", detail: `Agent key ${agentKey} is not an on-chain member of ${snapshot.multisig}.` };
  }
  if (member.vote || member.execute || (permissionMask(member) & (PERMISSION_MASK.vote | PERMISSION_MASK.execute)) !== 0) {
    return {
      ok: false,
      code: "AGENT_OVERPRIVILEGED",
      detail: `Refusing to start: agent key ${agentKey} holds Vote or Execute permissions on chain; only Initiate is allowed.`,
    };
  }
  if (!member.initiate || permissionMask(member) !== PERMISSION_MASK.initiate) {
    return {
      ok: false,
      code: "AGENT_MISSING_INITIATE",
      detail: `Refusing to start: agent key ${agentKey} does not hold Initiate permission on chain.`,
    };
  }
  if (snapshot.spendingLimits.some((limit) => limit.members.includes(agentKey))) {
    return {
      ok: false,
      code: "AGENT_SPENDING_LIMIT",
      detail: `Refusing to start: agent key ${agentKey} is authorized on a spending limit.`,
    };
  }
  return { ok: true, member };
}

/** Throws `AgentPermissionError` unless `agentKey` holds Initiate only on chain. */
export function assertInitiateOnlyMember(snapshot: SquadronSnapshot, agentKey: Address): Member {
  const check = checkAgentMemberPermissions(snapshot, agentKey);
  if (!check.ok) throw new AgentPermissionError(check.code, check.detail);
  return check.member;
}

/** Marks `agentKey` with `kind: "agent"` in `snapshot` so policy evaluation checks on-chain agent rules. */
export function withAgentMemberKind(snapshot: SquadronSnapshot, agentKey: Address): SquadronSnapshot {
  return {
    ...snapshot,
    members: snapshot.members.map((member) => (member.key === agentKey ? { ...member, kind: "agent" } : member)),
  };
}

/** UTC calendar day (`YYYY-MM-DD`) used by the per-day proposal cap. */
export function utcDayOf(at: UnixMs): string {
  return new Date(at).toISOString().slice(0, 10);
}

/**
 * Canonical breach key for an offered option: the breached policy rule it addresses (such as
 * `runway`, `singleAsset:SOL`, `singleAsset:<mint>`, or `hedgeBand:SOL`).
 */
export function breachKeyForOption(option: Pick<AgentRunOption, "id" | "effect">, evaluations: readonly PolicyEvaluation[]): string {
  const breachedRules = evaluations.filter((e) => e.state === "breach").map((e) => e.rule);
  for (const rule of breachedRules) {
    if (Object.hasOwn(option.effect, rule)) return rule;
  }
  const id = option.id;
  if (id.startsWith("swap.runway.")) return "runway";
  if (id.startsWith("swap.singleasset.")) {
    const suffix = id.slice("swap.singleasset.".length).toLowerCase();
    const match = breachedRules.find((r) => r.startsWith("singleAsset:") && r.slice("singleAsset:".length).toLowerCase() === suffix);
    return match ?? `singleAsset:${suffix}`;
  }
  if (id.startsWith("hedge.")) {
    const parts = id.split(".");
    const symbol = (parts[1] ?? "").toLowerCase();
    const match = breachedRules.find((r) => r.startsWith("hedgeBand:") && r.slice("hedgeBand:".length).toLowerCase() === symbol);
    return match ?? `hedgeBand:${symbol.toUpperCase()}`;
  }
  return id;
}

function inferBreachKeyFromRecord(record: AgentRunRecord): string | undefined {
  if (!record.chosen) return undefined;
  const chosenOption = record.options.find((o) => o.id === record.chosen!.id);
  if (chosenOption) return breachKeyForOption(chosenOption, record.evaluations);
  return record.chosen.id;
}

/**
 * Counts proposals created (plus unresolved or send-uncertain attempts) on the UTC day of `at`.
 * Interrupted runs count conservatively against the day's cap so a crash cannot bypass it.
 */
export function countProposalsOnUtcDay(events: readonly AuditEvent[], at: UnixMs): number {
  const day = utcDayOf(at);
  const attempts = new Map<string, ProposalAttempt>();
  const counted = new Set<string>();
  const closed = new Set<string>();
  const releasedCollisions = new Set<string>();

  for (const event of events) {
    if (event.kind === "attempt") {
      attempts.set(event.runId, event);
      continue;
    }
    if (event.attemptResolutions) {
      for (const res of event.attemptResolutions) {
        if (res.outcome === "released-collision") {
          releasedCollisions.add(res.runId);
          counted.delete(res.runId);
        }
      }
    }
    closed.add(event.record.runId);
    const attempt = attempts.get(event.record.runId);
    if (event.record.status === "proposed" && utcDayOf(event.record.at) === day) {
      counted.add(event.record.runId);
    } else if (
      event.resolution === "send-uncertain"
      && !releasedCollisions.has(event.record.runId)
      && utcDayOf(attempt?.at ?? event.record.at) === day
    ) {
      counted.add(event.record.runId);
    }
  }
  for (const [runId, attempt] of attempts) {
    if (!closed.has(runId) && !releasedCollisions.has(runId) && utcDayOf(attempt.at) === day) {
      counted.add(runId);
    }
  }
  return counted.size;
}

/**
 * Decides whether a confirmed-closed proposal account counts as `executed`, dead `stale`, or
 * `rejected` (including `cancelled` and unproven closures) for breach-episode deduplication
 * (AG-11, AG-13).
 *
 * Server caller contract (AG-11):
 * - Pass `executeSig` (or wire `AgentRunnerCommonOptions.executeSignature`) ONLY with the signature
 *   of a transaction confirmed on both RPC endpoints (`err === null`, `confirmed` or `finalized`)
 *   that the server verified contains Squads v4 `vault_transaction_execute` for `(multisig, index)`
 *   (matching `multisig`, `proposalPda(multisig, index)`, and `transactionPda(multisig, index)`).
 * - Never pass a `proposal_cancel`, `proposal_reject`, or `vault_transaction_accounts_close`
 *   signature as `executeSig`.
 * - When `executeSig` is omitted or `null`, the rule falls back strictly to `observed`:
 *   - `observed.status === "rejected"` or `"cancelled"` -> `"rejected"` (Squads v4 terminal;
 *     never overridden even if a signature is supplied).
 *   - `observed.status === "executed"` -> `"executed"`.
 *   - `observed.stale && (observed.status === "draft" || observed.status === "active")` -> `"stale"`.
 *   - `observed.status === "approved"`, `"active"`, `"draft"`, or `undefined` -> `"rejected"`,
 *     because Squads v4 permits `Approved -> proposal_cancel -> Cancelled -> vault_transaction_accounts_close`
 *     without ever executing (AG-13). Absence of the account alone never unblocks as executed.
 */
export function classifyClosedProposal(input: ClosedProposalDecisionInput): ClosedProposalOutcome {
  const { observed, executeSig, isStale, lookupUnfinished } = input;
  if (observed?.status === "rejected" || observed?.status === "cancelled") {
    return "rejected";
  }
  if (typeof executeSig === "string" && executeSig.length > 0) {
    return "executed";
  }
  if (observed?.status === "executed") {
    return "executed";
  }
  if (observed !== undefined && observed.stale && (observed.status === "draft" || observed.status === "active")) {
    return "stale";
  }
  if (lookupUnfinished === true) {
    return "rejected";
  }
  // AG-11: a proposal last observed as draft/active that became stale on chain before closure
  // is treated as stale unless verified history showed a reject/cancel; an unobserved close
  // (`observed === undefined`) and an approved close without execute proof still fail closed as rejected.
  if (observed !== undefined && isStale === true && (observed.status === "draft" || observed.status === "active")) {
    return "stale";
  }
  return "rejected";
}

function isNonNegativeSafeInt(n: number | undefined): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
}

/**
 * Checks whether a create transaction's blockhash has expired across two independent endpoints,
 * enforcing slot plausibility invariants (AG-14):
 * - On Solana, `blockHeight <= slot` always holds (skipped slots advance slot without advancing block height).
 * - Both endpoints must agree on slot and block height within `MAX_ENDPOINT_SLOT_GAP` (150), and both
 *   slots must agree with the two-endpoint verified multisig `verifiedSlot` within `MAX_ENDPOINT_SLOT_GAP`.
 * - Expiry requires `min(bh1, bh2) > lastValidBlockHeight + EXPIRY_BLOCK_HEIGHT_MARGIN` (5 blocks).
 * - When `attemptSlot` is recorded, at least `MIN_EXPIRY_SLOT_ADVANCE` (151) slots must have elapsed
 *   since `attemptSlot` so a spoofed low `lastValidBlockHeight` at draft time cannot trigger early release.
 */
export function checkBlockHeightExpiry(args: {
  primary: BlockHeightReading;
  secondary: BlockHeightReading;
  verifiedSlot: number;
  lastValidBlockHeight: number;
  attemptSlot?: number;
}): BlockHeightExpiryResult {
  const { primary, secondary, verifiedSlot, lastValidBlockHeight, attemptSlot } = args;
  if (
    !isNonNegativeSafeInt(primary.blockHeight)
    || !isNonNegativeSafeInt(primary.slot)
    || !isNonNegativeSafeInt(secondary.blockHeight)
    || !isNonNegativeSafeInt(secondary.slot)
    || !isNonNegativeSafeInt(verifiedSlot)
    || !isNonNegativeSafeInt(lastValidBlockHeight)
    || (attemptSlot !== undefined && !isNonNegativeSafeInt(attemptSlot))
  ) {
    return { state: "implausible", reason: "non-integer or negative block height or slot reading" };
  }
  if (primary.blockHeight > primary.slot || secondary.blockHeight > secondary.slot) {
    return { state: "implausible", reason: "reported block height exceeds reported slot" };
  }
  if (
    Math.abs(primary.slot - secondary.slot) > MAX_ENDPOINT_SLOT_GAP
    || Math.abs(primary.blockHeight - secondary.blockHeight) > MAX_ENDPOINT_SLOT_GAP
  ) {
    return {
      state: "implausible",
      reason: `the two RPC endpoints disagree on slot or block height by more than ${MAX_ENDPOINT_SLOT_GAP}`,
    };
  }
  if (
    Math.abs(primary.slot - verifiedSlot) > MAX_ENDPOINT_SLOT_GAP
    || Math.abs(secondary.slot - verifiedSlot) > MAX_ENDPOINT_SLOT_GAP
  ) {
    return {
      state: "implausible",
      reason: "RPC block-height slot disagrees with the two-endpoint verified multisig slot",
    };
  }
  const minBlockHeight = Math.min(primary.blockHeight, secondary.blockHeight);
  const minSlot = Math.min(primary.slot, secondary.slot);
  const pastHeight = minBlockHeight > lastValidBlockHeight + EXPIRY_BLOCK_HEIGHT_MARGIN;
  if (attemptSlot !== undefined) {
    if (minSlot < attemptSlot) {
      return { state: "implausible", reason: "observed slot regressed behind the attempt slot" };
    }
    if (pastHeight && minSlot < attemptSlot + MIN_EXPIRY_SLOT_ADVANCE) {
      return {
        state: "implausible",
        reason: `block height claims expiry before ${MIN_EXPIRY_SLOT_ADVANCE} slots elapsed since the attempt slot`,
      };
    }
  }
  if (pastHeight) {
    return { state: "expired", minBlockHeight, minSlot };
  }
  return { state: "not-expired", minBlockHeight, minSlot };
}

interface FoldedBreach {
  kind: "attempt" | "proposed" | "uncertain";
  runId: string;
  index: U64;
  policyHash: string;
  at: UnixMs;
  createSig?: Sig;
  lastValidBlockHeight?: number;
  attemptSlot?: number;
  passedAfter: boolean;
}

/** True when `observed` records a final Squads v4 outcome that needs no further on-chain lookups (AG-15, AG-24). */
export function isTerminalObservedState(observed: ObservedProposalState | undefined): boolean {
  if (!observed) return false;
  if (
    observed.status === "executed"
    || observed.status === "rejected"
    || observed.status === "cancelled"
  ) {
    return true;
  }
  return observed.stale && (observed.status === "draft" || observed.status === "active");
}

function recordObserved(map: Map<U64, ObservedProposalState>, next: ObservedProposalState): void {
  const prev = map.get(next.index);
  if (prev) {
    // Never downgrade a Squads v4 terminal state (Executed, Rejected, Cancelled).
    if (prev.status === "executed") {
      if (!prev.executeSig && next.status === "executed" && next.executeSig) {
        map.set(next.index, next);
      }
      return;
    }
    if (prev.status === "rejected" || prev.status === "cancelled") {
      return;
    }
    // Never downgrade a dead-stale draft/active proposal back to non-stale draft/active.
    if (
      prev.stale
      && (prev.status === "draft" || prev.status === "active")
      && !next.stale
      && (next.status === "draft" || next.status === "active")
    ) {
      return;
    }
  }
  map.set(next.index, next);
}

function foldEvents(
  events: readonly AuditEvent[],
  extraResolutions?: readonly AttemptResolution[],
  extraObserved?: readonly ObservedProposalState[],
): {
  entriesByBreach: Map<string, FoldedBreach[]>;
  observedByIndex: Map<U64, ObservedProposalState>;
  closedByStore: Set<U64>;
  lookupCursorByIndex: Map<U64, ExecuteLookupCursor>;
} {
  const attempts = new Map<string, ProposalAttempt>();
  const entriesByBreach = new Map<string, FoldedBreach[]>();
  const observedByIndex = new Map<U64, ObservedProposalState>();
  const closedByStore = new Set<U64>();
  const lookupCursorByIndex = new Map<U64, ExecuteLookupCursor>();

  const pushEntry = (breachKey: string, entry: FoldedBreach): void => {
    const list = entriesByBreach.get(breachKey);
    if (list) list.push(entry);
    else entriesByBreach.set(breachKey, [entry]);
  };

  const removeAttemptEntry = (breachKey: string, runId: string): void => {
    const list = entriesByBreach.get(breachKey);
    if (!list) return;
    const idx = list.findIndex((e) => e.kind === "attempt" && e.runId === runId);
    if (idx >= 0) list.splice(idx, 1);
    if (list.length === 0) entriesByBreach.delete(breachKey);
  };

  const applyResolution = (res: AttemptResolution): void => {
    attempts.delete(res.runId);
    for (const [breachKey, list] of entriesByBreach) {
      for (let i = list.length - 1; i >= 0; i--) {
        const entry = list[i]!;
        if (entry.runId !== res.runId) continue;
        if (entry.kind !== "attempt" && entry.kind !== "uncertain") continue;
        if (res.outcome === "adopted") {
          entry.kind = "proposed";
          if (res.index !== "0") entry.index = res.index;
          if (res.createSig) entry.createSig = res.createSig;
        } else {
          list.splice(i, 1);
        }
      }
      if (list.length === 0) entriesByBreach.delete(breachKey);
    }
  };

  for (const event of events) {
    if (event.kind === "attempt") {
      attempts.set(event.runId, event);
      pushEntry(event.breachKey, {
        kind: "attempt",
        runId: event.runId,
        index: event.transactionIndex,
        policyHash: event.policyHash,
        at: event.at,
        ...(event.createSig !== undefined ? { createSig: event.createSig } : {}),
        ...(event.lastValidBlockHeight !== undefined ? { lastValidBlockHeight: event.lastValidBlockHeight } : {}),
        ...(event.attemptSlot !== undefined ? { attemptSlot: event.attemptSlot } : {}),
        passedAfter: false,
      });
      continue;
    }

    if (event.observedProposals) {
      for (const obs of event.observedProposals) {
        recordObserved(observedByIndex, obs);
      }
    }
    if (event.closedProposals) {
      for (const closedIdx of event.closedProposals) {
        closedByStore.add(closedIdx);
      }
    }
    if (event.executeLookupCursors) {
      for (const cursor of event.executeLookupCursors) {
        lookupCursorByIndex.set(cursor.index, cursor);
      }
    }
    if (event.attemptResolutions) {
      for (const res of event.attemptResolutions) {
        applyResolution(res);
      }
    }

    const runId = event.record.runId;
    const attempt = attempts.get(runId);
    attempts.delete(runId);
    if (attempt) {
      removeAttemptEntry(attempt.breachKey, runId);
    }

    for (const evaluation of event.record.evaluations) {
      if (evaluation.state === "pass") {
        const list = entriesByBreach.get(evaluation.rule);
        if (list) {
          for (const existing of list) {
            // Update passedAfter for proposed, attempt, and uncertain entries (AG-14).
            existing.passedAfter = true;
          }
        }
      }
    }

    if (event.record.status === "proposed" && event.record.proposal) {
      const breachKey = event.breachKey ?? attempt?.breachKey ?? inferBreachKeyFromRecord(event.record);
      const attemptSlot = event.attemptSlot ?? attempt?.attemptSlot;
      if (breachKey) {
        pushEntry(breachKey, {
          kind: "proposed",
          runId,
          index: event.record.proposal.index,
          policyHash: event.record.policyHash,
          at: event.record.at,
          createSig: event.record.proposal.sig,
          ...(attemptSlot !== undefined ? { attemptSlot } : {}),
          passedAfter: false,
        });
      }
    } else if (event.resolution === "send-uncertain") {
      const breachKey = event.breachKey ?? attempt?.breachKey ?? inferBreachKeyFromRecord(event.record);
      if (breachKey) {
        const createSig = event.createSig ?? event.record.proposal?.sig ?? attempt?.createSig;
        const lastValidBlockHeight = event.lastValidBlockHeight ?? attempt?.lastValidBlockHeight;
        const attemptSlot = event.attemptSlot ?? attempt?.attemptSlot;
        pushEntry(breachKey, {
          kind: "uncertain",
          runId,
          index: event.record.proposal?.index ?? attempt?.transactionIndex ?? "0",
          policyHash: event.record.policyHash,
          at: attempt?.at ?? event.record.at,
          ...(createSig !== undefined ? { createSig } : {}),
          ...(lastValidBlockHeight !== undefined ? { lastValidBlockHeight } : {}),
          ...(attemptSlot !== undefined ? { attemptSlot } : {}),
          passedAfter: false,
        });
      }
    }
    // For `refused-by-guard` and `failed-before-send`, the transaction provably never reached
    // rpc.send: removing the pending `attempt` entry above restores all prior entries for the breach.
  }

  if (extraResolutions) {
    for (const res of extraResolutions) {
      applyResolution(res);
    }
  }
  if (extraObserved) {
    for (const obs of extraObserved) {
      recordObserved(observedByIndex, obs);
    }
  }

  return { entriesByBreach, observedByIndex, closedByStore, lookupCursorByIndex };
}

/**
 * Distinct non-zero proposal indexes still requiring on-chain PDA verification across folded breach
 * entries. Retires proposals proven terminal (`executed`, `rejected`, `cancelled`, dead-stale
 * `draft`/`active`), proposals confirmed closed in the append-only store (`closedProposals`), and
 * attempts already settled as released (AG-14, AG-15).
 */
export function trackedProposalIndexes(events: readonly AuditEvent[]): U64[] {
  const { entriesByBreach, observedByIndex, closedByStore } = foldEvents(events);
  const indexes = new Set<U64>();
  for (const entries of entriesByBreach.values()) {
    for (const entry of entries) {
      if (entry.index === "0") continue;
      if (isTerminalObservedState(observedByIndex.get(entry.index))) continue;
      if (closedByStore.has(entry.index)) continue;
      indexes.add(entry.index);
    }
  }
  return [...indexes];
}

/** Lists all currently unresolved `attempt` and `send-uncertain` entries from the append-only log (AG-14). */
export function listUnresolvedAttempts(events: readonly AuditEvent[]): UnresolvedAttemptEntry[] {
  const { entriesByBreach } = foldEvents(events);
  const out: UnresolvedAttemptEntry[] = [];
  for (const [breachKey, entries] of entriesByBreach) {
    for (const entry of entries) {
      if (entry.kind !== "attempt" && entry.kind !== "uncertain") continue;
      out.push({
        kind: entry.kind,
        runId: entry.runId,
        breachKey,
        index: entry.index,
        policyHash: entry.policyHash,
        at: entry.at,
        ...(entry.createSig !== undefined ? { createSig: entry.createSig } : {}),
        ...(entry.lastValidBlockHeight !== undefined ? { lastValidBlockHeight: entry.lastValidBlockHeight } : {}),
        ...(entry.attemptSlot !== undefined ? { attemptSlot: entry.attemptSlot } : {}),
        passedAfter: entry.passedAfter,
      });
    }
  }
  return out;
}

/**
 * Returns distinct non-zero indexes already confirmed closed in the store that still block an active
 * breach episode under `policyHash` and could be unblocked by a caller-verified `executeSignature` (AG-11, AG-15).
 */
export function closedAwaitingExecuteSignature(events: readonly AuditEvent[], policyHash: string): U64[] {
  const { entriesByBreach, observedByIndex, closedByStore } = foldEvents(events);
  const indexes = new Set<U64>();
  for (const entries of entriesByBreach.values()) {
    for (const entry of entries) {
      if (entry.index === "0") continue;
      if (!closedByStore.has(entry.index)) continue;
      if (isTerminalObservedState(observedByIndex.get(entry.index))) continue;
      if (entry.policyHash === policyHash && !entry.passedAfter) {
        indexes.add(entry.index);
      }
    }
  }
  return [...indexes];
}

/** Map of the strongest observed on-chain state per proposal index in the append-only audit store. */
export function observedProposalMap(events: readonly AuditEvent[]): Map<U64, ObservedProposalState> {
  return foldEvents(events).observedByIndex;
}

/** Map of persisted incremental lookup cursors per undecided closed proposal index (AG-24). */
export function executeLookupCursorMap(events: readonly AuditEvent[]): Map<U64, ExecuteLookupCursor> {
  return foldEvents(events).lookupCursorByIndex;
}

/** Set of proposal indexes previously confirmed closed in the append-only audit store. */
export function closedProposalIndexes(events: readonly AuditEvent[]): Set<U64> {
  return foldEvents(events).closedByStore;
}

/**
 * Extracts per-proposal creation-slot and create-signature hints from the append-only audit log so
 * paginated execute-signature lookups stop cleanly at the proposal's creation boundary (AG-23).
 */
export function proposalCreationHints(events: readonly AuditEvent[]): Map<U64, ExecuteSignatureLookupHint> {
  const hints = new Map<U64, ExecuteSignatureLookupHint>();
  const merge = (index: U64, minSlot?: number, untilSig?: Sig): void => {
    if (index === "0") return;
    const prev = hints.get(index) ?? {};
    const nextMinSlot = minSlot !== undefined
      ? (prev.minSlot !== undefined ? Math.min(prev.minSlot, minSlot) : minSlot)
      : prev.minSlot;
    const nextUntilSig = prev.untilSig ?? untilSig;
    if (nextMinSlot !== undefined || nextUntilSig !== undefined) {
      hints.set(index, {
        ...(nextMinSlot !== undefined ? { minSlot: nextMinSlot } : {}),
        ...(nextUntilSig !== undefined ? { untilSig: nextUntilSig } : {}),
      });
    }
  };
  for (const event of events) {
    if (event.kind === "attempt") {
      merge(event.transactionIndex, event.attemptSlot, event.createSig);
      continue;
    }
    const idx = event.record.proposal?.index;
    if (idx) {
      merge(idx, event.attemptSlot, event.createSig ?? event.record.proposal?.sig);
    }
  }
  return hints;
}

function blockPriority(reason: BreachBlock["reason"]): number {
  if (reason === "open-proposal") return 4;
  if (reason === "interrupted-attempt") return 3;
  if (reason === "lookup-unfinished") return 2;
  return 1;
}

/**
 * Reconstructs currently blocked breach keys from the append-only audit log and optional on-chain
 * proposal states.
 *
 * - A breach stays blocked while ANY proposal for that breach key is still approvable (`draft`/`active`
 *   and not stale) or executable (`approved`, even after a config change makes it stale — Squads v4
 *   approved vault transactions remain executable), or when an unresolved `attempt`/`send-uncertain`
 *   exists or chain state omits the proposal without proof of execution or dead-stale status.
 * - `stale` is terminal only for `draft` and `active` proposals (never for `approved`, `rejected`, or
 *   `cancelled`).
 * - A `rejected` or `cancelled` proposal (whether on chain, stale, or closed) suppresses repeat
 *   proposals for the same `(breachKey, policyHash)` episode until the rule passes or the policy changes
 *   (AG-3, AG-9, AG-13).
 * - Closed proposals are classified via `classifyClosedProposal`: a caller-provided verified execute
 *   signature (`executeSignatures` / `executedIndexes`) proves execution unless the store already
 *   observed terminal `rejected` or `cancelled`; otherwise the decision falls back strictly to the
 *   stored last observed state (`executed` or dead-stale `draft`/`active`). Absence alone or
 *   last-observed `approved` NEVER unblocks as executed (AG-11, AG-13).
 * - Unresolved `attempt`/`send-uncertain` entries respect `attemptResolutions`, lost collisions
 *   (`chain.creator !== agentKey`), and rejected/cancelled/closed episode rules so they never
 *   permanently brick a breach key (AG-14).
 */
export function computeBlockedBreaches(
  events: readonly AuditEvent[],
  options: {
    policyHash: string;
    onChainProposals?: ReadonlyMap<U64, ProposalChainState> | readonly ProposalChainState[];
    /** Two-endpoint verified multisig `staleTransactionIndex`; proves indexes <= this are stale. */
    staleTransactionIndex?: U64;
    /** Indexes confirmed absent (closed) on chain via a two-endpoint PDA read. */
    closedIndexes?: ReadonlySet<U64> | readonly U64[];
    /** Indexes whose execute transaction signature was confirmed on chain (AG-11). */
    executedIndexes?: ReadonlySet<U64> | readonly U64[];
    /**
     * Confirmed execute transaction signatures keyed by proposal index (AG-11).
     * See `classifyClosedProposal` for the server verification contract.
     */
    executeSignatures?: ReadonlyMap<U64, Sig> | Readonly<Record<U64, Sig>>;
    /** Agent public key; when set, an on-chain proposal at an attempt index by another creator is a lost collision. */
    agentKey?: Address;
    /** In-memory attempt resolutions computed during the current run before persistence (AG-14). */
    attemptResolutions?: readonly AttemptResolution[];
    /** In-memory observed proposal states decided during the current run before persistence (AG-11, AG-24). */
    extraObserved?: readonly ObservedProposalState[];
    /** Closed proposal indexes whose lookup stopped unfinished in this run; fail closed (AG-24). */
    unfinishedLookups?: ReadonlySet<U64> | readonly U64[];
  },
): Map<string, BreachBlock> {
  const chainMap = options.onChainProposals === undefined
    ? undefined
    : options.onChainProposals instanceof Map
      ? options.onChainProposals
      : new Map((options.onChainProposals as readonly ProposalChainState[]).map((p) => [p.index, p]));
  const executedSet: ReadonlySet<U64> = options.executedIndexes === undefined
    ? new Set<U64>()
    : options.executedIndexes instanceof Set
      ? options.executedIndexes
      : new Set(options.executedIndexes);
  const executeSigMap = new Map<U64, Sig>();
  if (options.executeSignatures !== undefined) {
    if (options.executeSignatures instanceof Map) {
      for (const [k, v] of options.executeSignatures) {
        if (v) executeSigMap.set(k, v);
      }
    } else {
      for (const [k, v] of Object.entries(options.executeSignatures)) {
        if (v) executeSigMap.set(k, v);
      }
    }
  }

  const { entriesByBreach, observedByIndex, closedByStore } = foldEvents(
    events,
    options.attemptResolutions,
    options.extraObserved,
  );
  const closedSet = new Set<U64>(closedByStore);
  if (options.closedIndexes !== undefined) {
    for (const idx of options.closedIndexes) closedSet.add(idx);
  }
  const unfinishedSet: ReadonlySet<U64> = options.unfinishedLookups === undefined
    ? new Set<U64>()
    : options.unfinishedLookups instanceof Set
      ? options.unfinishedLookups
      : new Set(options.unfinishedLookups);

  const executeSigFor = (index: U64): Sig | undefined => {
    const explicit = executeSigMap.get(index);
    if (explicit) return explicit;
    return executedSet.has(index) ? "confirmed" : undefined;
  };

  const indexIsStale = (index: U64): boolean =>
    index !== "0"
    && options.staleTransactionIndex !== undefined
    && BigInt(index) <= BigInt(options.staleTransactionIndex);

  const evaluateEntry = (breachKey: string, entry: FoldedBreach): BreachBlock | null => {
    const chain = chainMap?.get(entry.index);
    const observed = observedByIndex.get(entry.index);
    const chainIsStale = chain !== undefined && (chain.stale || indexIsStale(entry.index));
    const chainIsDeadStale = chain !== undefined && chainIsStale && (chain.status === "draft" || chain.status === "active");
    const observedIsDeadStale = observed !== undefined && observed.stale && (observed.status === "draft" || observed.status === "active");
    const episodeBlocked = entry.policyHash === options.policyHash && !entry.passedAfter;

    if (entry.kind === "attempt" || entry.kind === "uncertain") {
      if (chain !== undefined) {
        if (options.agentKey !== undefined && chain.creator !== options.agentKey) {
          return null;
        }
        if (chain.status === "executed" || chainIsDeadStale) return null;
        if (chain.status === "rejected" || chain.status === "cancelled") {
          return episodeBlocked ? { breachKey, reason: "rejected-episode", runId: entry.runId, index: entry.index } : null;
        }
        return { breachKey, reason: "interrupted-attempt", runId: entry.runId, index: entry.index };
      }
      if (observed?.status === "rejected" || observed?.status === "cancelled") {
        return episodeBlocked ? { breachKey, reason: "rejected-episode", runId: entry.runId, index: entry.index } : null;
      }
      if (observed?.status === "executed" || observedIsDeadStale) {
        return null;
      }
      if (closedSet.has(entry.index)) {
        const lookupUnfinished = unfinishedSet.has(entry.index);
        const outcome = classifyClosedProposal({
          observed,
          executeSig: executeSigFor(entry.index),
          isStale: indexIsStale(entry.index),
          lookupUnfinished,
        });
        if (outcome === "executed" || outcome === "stale") return null;
        if (lookupUnfinished) {
          return episodeBlocked ? { breachKey, reason: "lookup-unfinished", runId: entry.runId, index: entry.index } : null;
        }
        return episodeBlocked ? { breachKey, reason: "rejected-episode", runId: entry.runId, index: entry.index } : null;
      }
      return { breachKey, reason: "interrupted-attempt", runId: entry.runId, index: entry.index };
    }

    // Completed `proposed` (or adopted) run:
    if (chainMap === undefined) {
      // No chain proposal lookup supplied: fail closed.
      return { breachKey, reason: "open-proposal", runId: entry.runId, index: entry.index };
    }
    if (chain === undefined) {
      if (entry.index === "0") {
        return { breachKey, reason: "open-proposal", runId: entry.runId, index: entry.index };
      }
      if (observed?.status === "rejected" || observed?.status === "cancelled") {
        return episodeBlocked ? { breachKey, reason: "rejected-episode", runId: entry.runId, index: entry.index } : null;
      }
      if (observed?.status === "executed" || observedIsDeadStale) {
        return null;
      }
      if (closedSet.has(entry.index)) {
        const lookupUnfinished = unfinishedSet.has(entry.index);
        const outcome = classifyClosedProposal({
          observed,
          executeSig: executeSigFor(entry.index),
          isStale: indexIsStale(entry.index),
          lookupUnfinished,
        });
        if (outcome === "executed" || outcome === "stale") return null;
        if (lookupUnfinished) {
          return episodeBlocked ? { breachKey, reason: "lookup-unfinished", runId: entry.runId, index: entry.index } : null;
        }
        return episodeBlocked ? { breachKey, reason: "rejected-episode", runId: entry.runId, index: entry.index } : null;
      }
      // Missing from the on-chain list with no proof it closed or reached a terminal state: fail closed.
      return { breachKey, reason: "open-proposal", runId: entry.runId, index: entry.index };
    }
    if (chain.status === "executed" || chainIsDeadStale) return null;
    if (chain.status === "draft" || chain.status === "active" || chain.status === "approved") {
      // Approved vault transactions stay executable even when stale; non-stale draft/active stay approvable.
      return { breachKey, reason: "open-proposal", runId: entry.runId, index: entry.index };
    }
    // Rejected or cancelled (regardless of stale): suppress repeat proposals for the same breach episode.
    return episodeBlocked ? { breachKey, reason: "rejected-episode", runId: entry.runId, index: entry.index } : null;
  };

  const blocked = new Map<string, BreachBlock>();
  for (const [breachKey, entries] of entriesByBreach) {
    let chosen: BreachBlock | undefined;
    for (const entry of entries) {
      const candidate = evaluateEntry(breachKey, entry);
      if (!candidate) continue;
      if (!chosen || blockPriority(candidate.reason) >= blockPriority(chosen.reason)) {
        chosen = candidate;
      }
    }
    if (chosen) blocked.set(breachKey, chosen);
  }
  return blocked;
}

/**
 * Pure pagination helper over newest-first `AgentRunRecord[]` (matches `GET /agent/runs?limit=&before=`).
 */
export function paginateRuns(runsNewestFirst: readonly AgentRunRecord[], options: { limit?: number; before?: string } = {}): AgentRunRecord[] {
  const limit = options.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new RangeError("limit must be an integer between 1 and 100");
  }
  let start = 0;
  if (options.before !== undefined) {
    const idx = runsNewestFirst.findIndex((r) => r.runId === options.before);
    if (idx < 0) return [];
    start = idx + 1;
  }
  return runsNewestFirst.slice(start, start + limit);
}
