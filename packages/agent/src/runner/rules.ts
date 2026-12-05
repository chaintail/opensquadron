/**
 * Pure runner rules: Initiate-only permission checks, breach-key extraction, restart-safe dedupe folding
 * over the append-only audit log, and UTC-day proposal cap accounting. Safe for browser bundles.
 */
import type { Address, Member, SquadronSnapshot, U64, UnixMs } from "@opensquadron/contracts";
import type { AgentRunOption, AgentRunRecord, PolicyEvaluation } from "@opensquadron/contracts/agentic";
import { PERMISSION_MASK } from "@opensquadron/contracts/agentic";
import { permissionMask } from "@opensquadron/policy";
import type {
  AgentPermissionCheck, AgentPermissionRefusalCode, AuditEvent, BreachBlock, ObservedProposalState,
  ProposalAttempt, ProposalChainState,
} from "./types.ts";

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

  for (const event of events) {
    if (event.kind === "attempt") {
      attempts.set(event.runId, event);
      continue;
    }
    closed.add(event.record.runId);
    const attempt = attempts.get(event.record.runId);
    if (event.record.status === "proposed" && utcDayOf(event.record.at) === day) {
      counted.add(event.record.runId);
    } else if (event.resolution === "send-uncertain" && utcDayOf(attempt?.at ?? event.record.at) === day) {
      counted.add(event.record.runId);
    }
  }
  for (const [runId, attempt] of attempts) {
    if (!closed.has(runId) && utcDayOf(attempt.at) === day) {
      counted.add(runId);
    }
  }
  return counted.size;
}

interface FoldedBreach {
  kind: "attempt" | "proposed" | "uncertain";
  runId: string;
  index: U64;
  policyHash: string;
  passedAfter: boolean;
}

function foldEvents(events: readonly AuditEvent[]): {
  stateByBreach: Map<string, FoldedBreach>;
  observedByIndex: Map<U64, ObservedProposalState>;
} {
  const attempts = new Map<string, ProposalAttempt>();
  const priorByBreach = new Map<string, FoldedBreach | undefined>();
  const stateByBreach = new Map<string, FoldedBreach>();
  const observedByIndex = new Map<U64, ObservedProposalState>();

  for (const event of events) {
    if (event.kind === "attempt") {
      attempts.set(event.runId, event);
      priorByBreach.set(event.runId, stateByBreach.get(event.breachKey));
      stateByBreach.set(event.breachKey, {
        kind: "attempt",
        runId: event.runId,
        index: event.transactionIndex,
        policyHash: event.policyHash,
        passedAfter: false,
      });
      continue;
    }

    if (event.observedProposals) {
      for (const obs of event.observedProposals) {
        observedByIndex.set(obs.index, obs);
      }
    }

    const runId = event.record.runId;
    const attempt = attempts.get(runId);
    attempts.delete(runId);
    const prior = priorByBreach.get(runId);
    priorByBreach.delete(runId);

    for (const evaluation of event.record.evaluations) {
      if (evaluation.state === "pass") {
        const existing = stateByBreach.get(evaluation.rule);
        if (existing && existing.kind === "proposed") {
          existing.passedAfter = true;
        }
      }
    }

    if (event.record.status === "proposed" && event.record.proposal) {
      const breachKey = event.breachKey ?? attempt?.breachKey ?? inferBreachKeyFromRecord(event.record);
      if (breachKey) {
        stateByBreach.set(breachKey, {
          kind: "proposed",
          runId,
          index: event.record.proposal.index,
          policyHash: event.record.policyHash,
          passedAfter: false,
        });
      }
    } else if (event.resolution === "send-uncertain") {
      const breachKey = event.breachKey ?? attempt?.breachKey ?? inferBreachKeyFromRecord(event.record);
      if (breachKey) {
        stateByBreach.set(breachKey, {
          kind: "uncertain",
          runId,
          index: event.record.proposal?.index ?? attempt?.transactionIndex ?? "0",
          policyHash: event.record.policyHash,
          passedAfter: false,
        });
      }
    } else if (event.resolution === "refused-by-guard" || event.resolution === "failed-before-send") {
      // Provably never reached rpc.send: restore whatever dedupe state preceded this attempt.
      if (attempt && stateByBreach.get(attempt.breachKey)?.runId === runId) {
        if (prior) stateByBreach.set(attempt.breachKey, prior);
        else stateByBreach.delete(attempt.breachKey);
      }
    }
  }

  return { stateByBreach, observedByIndex };
}

/** Distinct non-zero proposal indexes currently referenced by folded breach entries. */
export function trackedProposalIndexes(events: readonly AuditEvent[]): U64[] {
  const { stateByBreach } = foldEvents(events);
  const indexes = new Set<U64>();
  for (const entry of stateByBreach.values()) {
    if (entry.index !== "0") indexes.add(entry.index);
  }
  return [...indexes];
}

/**
 * Reconstructs currently blocked breach keys from the append-only audit log and optional on-chain
 * proposal states.
 *
 * - An unresolved `attempt` or `send-uncertain` run stays blocked (fail-closed) unless on-chain state
 *   or an earlier audit observation proves that proposal was already executed or became stale.
 * - A completed `proposed` run stays blocked while the proposal is open (`draft`/`active`/`approved`
 *   and not stale), or when on-chain proposal states were not supplied or omit the proposal (fail-closed).
 * - An `executed` or `stale` proposal (on chain, proven by `staleTransactionIndex`, or previously observed
 *   in the append-only audit log) unblocks the breach key so the next tranche or fresh proposal may proceed.
 * - A `rejected` or `cancelled` proposal — including one whose accounts were subsequently closed — keeps
 *   the same `(breachKey, policyHash)` episode suppressed until the rule passes once or the policy changes.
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
  },
): Map<string, BreachBlock> {
  const chainMap = options.onChainProposals === undefined
    ? undefined
    : options.onChainProposals instanceof Map
      ? options.onChainProposals
      : new Map((options.onChainProposals as readonly ProposalChainState[]).map((p) => [p.index, p]));
  const closedSet: ReadonlySet<U64> = options.closedIndexes === undefined
    ? new Set<U64>()
    : options.closedIndexes instanceof Set
      ? options.closedIndexes
      : new Set(options.closedIndexes);

  const { stateByBreach, observedByIndex } = foldEvents(events);
  const provenStale = (index: U64): boolean =>
    index !== "0"
    && options.staleTransactionIndex !== undefined
    && BigInt(index) <= BigInt(options.staleTransactionIndex);

  const blocked = new Map<string, BreachBlock>();
  for (const [breachKey, entry] of stateByBreach) {
    const chain = chainMap?.get(entry.index);
    const observed = observedByIndex.get(entry.index);
    if (entry.kind === "attempt" || entry.kind === "uncertain") {
      if (chain && (chain.stale || chain.status === "executed")) continue;
      if (!chain && (provenStale(entry.index) || observed?.stale || observed?.status === "executed")) continue;
      blocked.set(breachKey, { breachKey, reason: "interrupted-attempt", runId: entry.runId, index: entry.index });
      continue;
    }

    // Completed `proposed` run:
    if (chainMap === undefined) {
      // No chain proposal lookup supplied: fail closed.
      blocked.set(breachKey, { breachKey, reason: "open-proposal", runId: entry.runId, index: entry.index });
      continue;
    }
    if (chain === undefined) {
      if (entry.index === "0") {
        blocked.set(breachKey, { breachKey, reason: "open-proposal", runId: entry.runId, index: entry.index });
        continue;
      }
      if (provenStale(entry.index) || observed?.stale || observed?.status === "executed") {
        continue;
      }
      if ((observed && (observed.status === "rejected" || observed.status === "cancelled")) || closedSet.has(entry.index)) {
        if (entry.policyHash === options.policyHash && !entry.passedAfter) {
          blocked.set(breachKey, { breachKey, reason: "rejected-episode", runId: entry.runId, index: entry.index });
        }
        continue;
      }
      // Missing from the on-chain list with no proof it reached executed or stale: fail closed.
      blocked.set(breachKey, { breachKey, reason: "open-proposal", runId: entry.runId, index: entry.index });
      continue;
    }
    if (chain.stale || chain.status === "executed") continue;
    if (chain.status === "draft" || chain.status === "active" || chain.status === "approved") {
      blocked.set(breachKey, { breachKey, reason: "open-proposal", runId: entry.runId, index: entry.index });
      continue;
    }
    // Rejected or cancelled: suppress repeat proposals for the same breach episode and policy hash.
    if (entry.policyHash === options.policyHash && !entry.passedAfter) {
      blocked.set(breachKey, { breachKey, reason: "rejected-episode", runId: entry.runId, index: entry.index });
    }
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
