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

function isTerminalUnblockingObserved(observed: ObservedProposalState | undefined): boolean {
  if (!observed) return false;
  if (observed.status === "executed") return true;
  return observed.stale && (observed.status === "draft" || observed.status === "active");
}

function foldEvents(events: readonly AuditEvent[]): {
  entriesByBreach: Map<string, FoldedBreach[]>;
  observedByIndex: Map<U64, ObservedProposalState>;
} {
  const attempts = new Map<string, ProposalAttempt>();
  const entriesByBreach = new Map<string, FoldedBreach[]>();
  const observedByIndex = new Map<U64, ObservedProposalState>();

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

  for (const event of events) {
    if (event.kind === "attempt") {
      attempts.set(event.runId, event);
      pushEntry(event.breachKey, {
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
    if (attempt) {
      removeAttemptEntry(attempt.breachKey, runId);
    }

    for (const evaluation of event.record.evaluations) {
      if (evaluation.state === "pass") {
        const list = entriesByBreach.get(evaluation.rule);
        if (list) {
          for (const existing of list) {
            if (existing.kind === "proposed") {
              existing.passedAfter = true;
            }
          }
        }
      }
    }

    if (event.record.status === "proposed" && event.record.proposal) {
      const breachKey = event.breachKey ?? attempt?.breachKey ?? inferBreachKeyFromRecord(event.record);
      if (breachKey) {
        pushEntry(breachKey, {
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
        pushEntry(breachKey, {
          kind: "uncertain",
          runId,
          index: event.record.proposal?.index ?? attempt?.transactionIndex ?? "0",
          policyHash: event.record.policyHash,
          passedAfter: false,
        });
      }
    }
    // For `refused-by-guard` and `failed-before-send`, the transaction provably never reached
    // rpc.send: removing the pending `attempt` entry above restores all prior entries for the breach.
  }

  return { entriesByBreach, observedByIndex };
}

/** Distinct non-zero proposal indexes still tracked across folded breach entries. */
export function trackedProposalIndexes(events: readonly AuditEvent[]): U64[] {
  const { entriesByBreach, observedByIndex } = foldEvents(events);
  const indexes = new Set<U64>();
  for (const entries of entriesByBreach.values()) {
    for (const entry of entries) {
      if (entry.index === "0") continue;
      if (isTerminalUnblockingObserved(observedByIndex.get(entry.index))) continue;
      indexes.add(entry.index);
    }
  }
  return [...indexes];
}

function blockPriority(reason: BreachBlock["reason"]): number {
  if (reason === "open-proposal") return 3;
  if (reason === "interrupted-attempt") return 2;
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
 *   proposals for the same `(breachKey, policyHash)` episode until the rule passes or the policy changes.
 * - A closed proposal counts as executed only when the append-only audit store observed it reach
 *   `executed` or `approved` prior to closure, or when the execute transaction's signature status was
 *   confirmed on chain (`executedIndexes`) — never from the absence of the account alone.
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
    /** Indexes whose execute transaction signature was confirmed on chain. */
    executedIndexes?: ReadonlySet<U64> | readonly U64[];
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
  const executedSet: ReadonlySet<U64> = options.executedIndexes === undefined
    ? new Set<U64>()
    : options.executedIndexes instanceof Set
      ? options.executedIndexes
      : new Set(options.executedIndexes);

  const { entriesByBreach, observedByIndex } = foldEvents(events);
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

    if (entry.kind === "attempt" || entry.kind === "uncertain") {
      if (chain) {
        if (chain.status === "executed" || chainIsDeadStale) return null;
        return { breachKey, reason: "interrupted-attempt", runId: entry.runId, index: entry.index };
      }
      if (
        executedSet.has(entry.index)
        || observed?.status === "executed"
        || observedIsDeadStale
        || (closedSet.has(entry.index) && observed?.status === "approved")
      ) {
        return null;
      }
      return { breachKey, reason: "interrupted-attempt", runId: entry.runId, index: entry.index };
    }

    // Completed `proposed` run:
    if (chainMap === undefined) {
      // No chain proposal lookup supplied: fail closed.
      return { breachKey, reason: "open-proposal", runId: entry.runId, index: entry.index };
    }
    if (chain === undefined) {
      if (entry.index === "0") {
        return { breachKey, reason: "open-proposal", runId: entry.runId, index: entry.index };
      }
      if (
        executedSet.has(entry.index)
        || observed?.status === "executed"
        || observedIsDeadStale
        || (closedSet.has(entry.index) && observed?.status === "approved")
      ) {
        return null;
      }
      if ((observed && (observed.status === "rejected" || observed.status === "cancelled")) || closedSet.has(entry.index)) {
        if (entry.policyHash === options.policyHash && !entry.passedAfter) {
          return { breachKey, reason: "rejected-episode", runId: entry.runId, index: entry.index };
        }
        return null;
      }
      // Missing from the on-chain list with no proof it reached executed or dead-stale: fail closed.
      return { breachKey, reason: "open-proposal", runId: entry.runId, index: entry.index };
    }
    if (chain.status === "executed" || chainIsDeadStale) return null;
    if (chain.status === "draft" || chain.status === "active" || chain.status === "approved") {
      // Approved vault transactions stay executable even when stale; non-stale draft/active stay approvable.
      return { breachKey, reason: "open-proposal", runId: entry.runId, index: entry.index };
    }
    // Rejected or cancelled (regardless of stale): suppress repeat proposals for the same breach episode.
    if (entry.policyHash === options.policyHash && !entry.passedAfter) {
      return { breachKey, reason: "rejected-episode", runId: entry.runId, index: entry.index };
    }
    return null;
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
