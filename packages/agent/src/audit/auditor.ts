/**
 * Server-side proposal auditor duty (PLAN section 3.7, task AGT-05).
 *
 * Scans a recent window and exact decisions reported by the watcher, runs the full
 * `@opensquadron/intel` suite (proposal checks, market checks, token security and holder checks),
 * pushes exactly one `audit.verdict` notification per proposal through the SRV-05 notification
 * interface, and deduplicates across restarts using the runner's append-only `AgentAuditStore`.
 *
 * Security invariant: the auditor holds no key and never signs or sends any transaction.
 */
import { createHash } from "node:crypto";
import { AddressSchema, U64Schema } from "@opensquadron/contracts";
import type {
  Address, Finding, NotificationSink, ProposalView, Rpc, SquadronSnapshot, U64, UnixMs,
} from "@opensquadron/contracts";
import { AgentRunRecordSchema, NamedReadingSchema } from "@opensquadron/contracts/agentic";
import type { AgentRunRecord, NamedReading, Policy } from "@opensquadron/contracts/agentic";
import { loadProposalHistory, loadProposals, loadSquadron } from "@opensquadron/squads";
import { withAgentMemberKind } from "../runner/index.ts";
import type { RunnerScheduleHandle, WatcherTriggerEvent } from "../runner/index.ts";
import { computeInputsHash } from "../runner/server.ts";
import { DEFAULT_MAX_AGE_MS } from "../tools/index.ts";
import { publicOrigin, publicRead, runAuditIntelligence } from "./checks.ts";
import { decodeAuditProposal, decodeAuditProposalInWindow, maybeSimulateProposal } from "./decode.ts";
import type { DecodedAuditProposal } from "./decode.ts";
import type {
  AuditNotification, AuditNotificationStoreLike, AuditNotifier, AuditProposalResult,
  AuditScanResult, AuditSummary, AuditTreasury, AuditorStartOptions, ProposalAuditorOptions,
} from "./types.ts";
import {
  NO_POLICY_HASH, auditEventId, auditProposalKey, auditRunId, auditedProposalIndexes,
  buildAuditNotification, isAuditableProposal, summarizeAuditFindings, validateWebOrigin,
} from "./verdict.ts";

export const DEFAULT_AUDIT_INTERVAL_MS = 60_000;
export const DEFAULT_AUDIT_HISTORY_LIMIT = 50;
const DECODE_CONCURRENCY = 3;
/** A host may coalesce many lifecycle events into one scan. Keep its additional RPC work finite. */
export const MAX_WATCHER_AUDIT_HINTS = 4;

export function watcherProposalIndex(detail?: string): U64 | undefined {
  const raw = detail && /^proposal:([1-9][0-9]{0,19})$/.exec(detail)?.[1];
  if (!raw) return undefined;
  const parsed = U64Schema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Deterministic SHA-256 notification dedupe key, matching SRV-05 `notificationMessage` byte for byte:
 * `sha256(JSON.stringify([multisig, index, "audit.verdict", eventId]))`.
 */
export function auditDedupeKey(multisig: Address, index: U64, eventId?: string): string {
  const validMultisig = AddressSchema.parse(multisig);
  const validIndex = U64Schema.parse(index);
  const stableEventId = eventId ?? auditEventId(validMultisig, validIndex);
  return createHash("sha256")
    .update(JSON.stringify([validMultisig, validIndex, "audit.verdict", stableEventId]))
    .digest("hex");
}

/** Builds a contract-validated `audit.verdict` notification with an SRV-05-compatible SHA-256 dedupe key. */
export function createAuditNotification(input: {
  multisig: Address;
  index: U64;
  summary: AuditSummary;
  webOrigin: string;
  eventId?: string;
}): AuditNotification {
  const eventId = input.eventId ?? auditEventId(input.multisig, input.index);
  const dedupeKey = auditDedupeKey(input.multisig, input.index, eventId);
  return buildAuditNotification({
    multisig: input.multisig,
    index: input.index,
    summary: input.summary,
    webOrigin: input.webOrigin,
    dedupeKey,
    eventId,
  });
}

/**
 * Adapts SRV-05's `NotificationStore` (`store.transaction(() => store.enqueue(notification, payload, now))`)
 * into an `AuditNotifier` without importing server internals into `@opensquadron/agent`.
 */
export function createStoreNotificationPublisher(
  store: AuditNotificationStoreLike,
  now: () => UnixMs = Date.now,
): AuditNotifier {
  return (delivery) => store.transaction(() => store.enqueue(delivery.notification, delivery.payload, now()));
}

/** Adapts any frozen `@opensquadron/contracts` `NotificationSink` directly into an `AuditNotifier`. */
export function createSinkNotificationPublisher(sink: NotificationSink): AuditNotifier {
  return async (delivery) => {
    const outcome = await sink.send(delivery.notification);
    return outcome.delivered;
  };
}

function safeTrigger(base: string, index: U64): string {
  const clean = base.trim() || "watcher.proposal";
  const candidate = `${clean}:${index}`;
  if (candidate.length <= 128) return candidate;
  return `${clean.slice(0, Math.max(1, 127 - index.length))}:${index}`;
}

function sanitizeSourceEndpoint(endpoint: string): string {
  if (endpoint.startsWith("/")) return endpoint.split("?")[0]!.split("#")[0]!;
  return publicOrigin(endpoint);
}

function buildAuditInputs(
  proposal: ProposalView,
  snapshot: SquadronSnapshot,
  findings: readonly Finding[],
  summary: AuditSummary,
  at: UnixMs,
): NamedReading[] {
  const endpoint = publicRead(proposal.read).endpoints[0];
  const raw: NamedReading[] = [
    {
      name: "audit.proposal.index",
      value: proposal.index,
      source: "chain",
      observedAt: at,
      slot: snapshot.slot,
      stale: false,
      endpoint,
    },
    {
      name: "audit.proposal.creator",
      value: proposal.creator,
      source: "chain",
      observedAt: at,
      slot: snapshot.slot,
      stale: false,
      endpoint,
    },
    {
      name: "audit.verdict",
      value: summary.verdict,
      source: "chain",
      observedAt: at,
      slot: snapshot.slot,
      stale: false,
      endpoint,
    },
    {
      name: "audit.decidingCheck",
      value: summary.decidingCheck,
      source: "chain",
      observedAt: at,
      slot: snapshot.slot,
      stale: false,
      endpoint,
    },
  ];

  const counts = new Map<string, number>();
  for (const f of findings) {
    const seen = counts.get(f.check) ?? 0;
    counts.set(f.check, seen + 1);
    const suffix = seen === 0 ? "" : `.${seen}`;
    const name = `audit.finding.${f.check}${suffix}`.slice(0, 128);
    const primarySource = f.sources[0];
    raw.push({
      name,
      value: f.code ? `${f.verdict}:${f.code}` : f.verdict,
      source: primarySource?.source ?? "chain",
      observedAt: primarySource?.observedAt ?? at,
      ...(primarySource?.sourceAt !== undefined ? { sourceAt: primarySource.sourceAt } : {}),
      ...(primarySource?.slot !== undefined ? { slot: primarySource.slot } : { slot: snapshot.slot }),
      stale: primarySource?.stale ?? false,
      ...(primarySource?.endpoint !== undefined ? { endpoint: sanitizeSourceEndpoint(primarySource.endpoint) } : { endpoint }),
    });
  }

  return raw.map((entry) => NamedReadingSchema.parse(entry));
}

function tagAgentKeys(snapshot: SquadronSnapshot, agentKeys?: readonly Address[]): SquadronSnapshot {
  if (!agentKeys || agentKeys.length === 0) return snapshot;
  let current = snapshot;
  for (const key of agentKeys) current = withAgentMemberKind(current, key);
  return current;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return "Audit failed.";
}

export class ProposalAuditor {
  readonly #options: ProposalAuditorOptions;
  readonly #multisig: Address;
  readonly #webOrigin: string;
  readonly #now: () => UnixMs;
  readonly #historyLimit: number;
  readonly #maxAgeMs: number;
  #queue: Promise<unknown> = Promise.resolve();
  #scheduled = false;

  constructor(options: ProposalAuditorOptions) {
    this.#multisig = AddressSchema.parse(options.multisig);
    this.#webOrigin = validateWebOrigin(options.webOrigin);
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#historyLimit = options.historyLimit ?? DEFAULT_AUDIT_HISTORY_LIMIT;
    this.#maxAgeMs = Math.min(options.maxAgeMs ?? DEFAULT_MAX_AGE_MS, DEFAULT_MAX_AGE_MS);
    if (!Number.isInteger(this.#historyLimit) || this.#historyLimit < 1 || this.#historyLimit > 50) {
      throw new RangeError("historyLimit must be an integer between 1 and 50");
    }
  }

  get multisig(): Address {
    return this.#multisig;
  }

  /**
   * Reviews unaudited decisions from any member in the recent proposal window.
   * Runs `@opensquadron/intel`, sends one `audit.verdict` notification and
   * records the run in the append-only store for each decision.
   */
  scan(trigger = "schedule", watcherIndexes: readonly U64[] = []): Promise<AuditScanResult> {
    const hints = new Set(watcherIndexes.slice(0, MAX_WATCHER_AUDIT_HINTS).map(index => U64Schema.parse(index)));
    const execute = (): Promise<AuditScanResult> => this.#scanOnce(trigger, hints);
    const next = this.#queue.then(execute, execute);
    this.#queue = next.then(() => undefined, () => undefined);
    return next;
  }

  /**
   * Audits a single proposal by index if it has not already been audited in the append-only store.
   * Returns `null` when paused, already audited, missing or no longer open for review.
   */
  auditProposal(index: U64, trigger = "watcher.proposal"): Promise<AuditProposalResult | null> {
    const validIndex = U64Schema.parse(index);
    const execute = (): Promise<AuditProposalResult | null> => this.#auditByIndex(validIndex, trigger);
    const next = this.#queue.then(execute, execute);
    this.#queue = next.then(() => undefined, () => undefined);
    return next;
  }

  /** Handles a watcher proposal trigger for this squadron; ignores other squadrons and event kinds. */
  async handleWatcherEvent(event: WatcherTriggerEvent): Promise<AuditScanResult | null> {
    if (event.multisig !== this.#multisig || event.kind !== "watcher.proposal") return null;
    const index = watcherProposalIndex(event.detail);
    return this.scan("watcher.proposal", index ? [index] : []);
  }

  /** Starts a non-overlapping polling loop; `close()` stops the timer and drains any active scan. */
  start(options: AuditorStartOptions = {}): RunnerScheduleHandle {
    const intervalMs = options.intervalMs ?? DEFAULT_AUDIT_INTERVAL_MS;
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 100) {
      throw new RangeError("intervalMs must be a safe integer of at least 100 ms");
    }
    if (this.#scheduled) throw new Error("Proposal auditor is already scheduled.");
    this.#scheduled = true;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let active: Promise<void> | undefined;

    const tick = () => {
      active = this.scan("schedule")
        .then((res) => {
          try { options.onScan?.(res); } catch { /* Diagnostics must not stop scheduling. */ }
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

  /** Waits for any queued or in-flight audit scans to finish. */
  async drain(): Promise<void> {
    await this.#queue.catch(() => undefined);
  }

  async #loadSnapshot(): Promise<SquadronSnapshot> {
    const raw = this.#options.loadSquadron
      ? await this.#options.loadSquadron(this.#options.rpc, this.#multisig)
      : await loadSquadron(this.#options.rpc as Rpc, this.#multisig, {
        ...(this.#options.agentKeys ? { agentKeys: [...this.#options.agentKeys] } : {}),
      });
    if (raw.multisig !== this.#multisig) throw new Error("The squadron snapshot belongs to another account.");
    return tagAgentKeys(raw, this.#options.agentKeys);
  }

  async #loadRecentProposals(snapshot: SquadronSnapshot): Promise<ProposalView[]> {
    return this.#options.loadProposals
      ? this.#options.loadProposals(this.#options.rpc, this.#multisig, {
        limit: this.#historyLimit,
        minContextSlot: snapshot.slot,
      })
      : loadProposals(this.#options.rpc as Rpc, this.#multisig, {
        limit: this.#historyLimit,
        minContextSlot: snapshot.slot,
      });
  }

  async #decodeHistory(
    rows: readonly ProposalView[],
    snapshot: SquadronSnapshot,
    at: UnixMs,
  ): Promise<{
    decodedByIndex: Map<U64, DecodedAuditProposal | null>;
    history: { value: ProposalView[]; source: "chain"; observedAt: UnixMs; slot: number; stale: boolean; endpoint?: string };
  }> {
    // A null marks a failed history decode. An absent entry is an older exact watcher
    // target which has not yet been decoded. Never turn a mismatch into a second attempt.
    const decodedByIndex = new Map<U64, DecodedAuditProposal | null>(rows.map(row => [row.index, null]));
    const decodedViews: ProposalView[] = [];
    const signal = AbortSignal.timeout(60_000);
    for (let i = 0; i < rows.length && !signal.aborted; i += DECODE_CONCURRENCY) {
      const group = rows.slice(i, i + DECODE_CONCURRENCY);
      const settled = await Promise.allSettled(group.map(row => decodeAuditProposalInWindow(this.#options.rpc, snapshot, row, {
        ...(this.#options.venues ? { venues: this.#options.venues } : {}), now: at,
      }, signal)));
      for (const outcome of settled) {
        if (outcome.status !== "fulfilled") continue;
        const { proposal } = outcome.value;
        decodedByIndex.set(proposal.index, outcome.value);
        decodedViews.push(proposal);
      }
    }
    const endpoint = rows[0] ? publicRead(rows[0].read).endpoints[0] : undefined;
    return {
      decodedByIndex,
      history: {
        value: decodedViews,
        source: "chain",
        observedAt: at,
        slot: snapshot.slot,
        stale: decodedViews.length < rows.length,
        ...(endpoint ? { endpoint } : {}),
      },
    };
  }

  async #loadPolicyAndTreasury(snapshot: SquadronSnapshot): Promise<{
    policy: Policy | null;
    treasury: AuditTreasury | undefined;
  }> {
    let policy: Policy | null = null;
    if (this.#options.policy) {
      try {
        policy = (await this.#options.policy()) ?? null;
      } catch {
        policy = null;
      }
    }
    let treasury: AuditTreasury | undefined;
    try {
      if (this.#options.treasury) treasury = await this.#options.treasury(snapshot);
      else if (this.#options.balances) {
        const observedAt = this.#now();
        const balances = await this.#options.balances(snapshot);
        if (balances) treasury = { balances, positions: [], observedAt };
      }
    } catch {
      // A partial source cannot establish NAV. The remaining checks still run.
      treasury = undefined;
    }
    return { policy, treasury };
  }

  async #auditOne(input: {
    raw: ProposalView;
    decoded?: DecodedAuditProposal | null;
    snapshot: SquadronSnapshot;
    history: { value: ProposalView[]; source: "chain"; observedAt: UnixMs; slot: number; stale: boolean; endpoint?: string };
    policy: Policy | null;
    treasury: AuditTreasury | undefined;
    trigger: string;
    at: UnixMs;
  }): Promise<AuditProposalResult | null> {
    const { raw, snapshot, history, policy, treasury, trigger, at } = input;
    const opts = this.#options;

    if (input.decoded === null) throw new Error(`Could not verify and decode proposal #${raw.index}. Refresh its evidence before retrying.`);
    const decoded = input.decoded ?? await decodeAuditProposal(opts.rpc, snapshot, raw, {
      ...(opts.venues ? { venues: opts.venues } : {}),
      now: at,
    });
    const simulated = await maybeSimulateProposal(opts.rpc, snapshot, decoded, {
      ...(opts.simulate !== undefined ? { simulate: opts.simulate } : {}),
      ...(opts.simulateFeePayer !== undefined ? { simulateFeePayer: opts.simulateFeePayer } : {}),
    });

    const findings = await runAuditIntelligence({
      snapshot,
      proposal: simulated.proposal,
      history,
      ...(treasury ? { treasury } : {}),
      clock: this.#now,
      rpc: opts.rpc,
      ...(opts.market ? { market: opts.market } : {}),
      policy,
      ...(opts.coingecko ? { coingecko: opts.coingecko } : {}),
      ...(opts.coingeckoGate !== undefined ? { coingeckoGate: opts.coingeckoGate } : {}),
      ...(opts.cmc ? { cmc: opts.cmc } : {}),
      ...(opts.includePoolDetail !== undefined ? { includePoolDetail: opts.includePoolDetail } : {}),
      ...(opts.tokenCheckOptions ? { tokenCheckOptions: opts.tokenCheckOptions } : {}),
      extraFindings: decoded.extraFindings,
      now: at,
      maxAgeMs: this.#maxAgeMs,
      ...(opts.scope !== undefined ? { scope: opts.scope } : {}),
      ...(opts.toleranceBps !== undefined ? { toleranceBps: opts.toleranceBps } : {}),
      ...(opts.maxPoolImpactBps !== undefined ? { maxPoolImpactBps: opts.maxPoolImpactBps } : {}),
      ...(opts.maxProviderSpreadBps !== undefined ? { maxProviderSpreadBps: opts.maxProviderSpreadBps } : {}),
      ...(opts.treasuryShareThresholdPct !== undefined ? { treasuryShareThresholdPct: opts.treasuryShareThresholdPct } : {}),
    });

    const summary = summarizeAuditFindings(findings);
    const notification = createAuditNotification({
      multisig: this.#multisig,
      index: raw.index,
      summary,
      webOrigin: this.#webOrigin,
    });

    const inputs = buildAuditInputs(simulated.proposal, snapshot, findings, summary, at);
    const runId = opts.generateRunId ? opts.generateRunId(raw.index, at) : auditRunId(raw.index);
    const record: AgentRunRecord = AgentRunRecordSchema.parse({
      runId,
      multisig: this.#multisig,
      trigger: safeTrigger(trigger, raw.index),
      at,
      policyHash: policy?.hash ?? NO_POLICY_HASH,
      inputsHash: computeInputsHash(inputs),
      inputs,
      evaluations: [],
      options: [],
      status: "advised",
    });

    if (await opts.isPaused?.()) return null;
    const delivered = await opts.notify(notification);
    const notified = delivered !== false;

    await opts.store.appendRun({
      kind: "run",
      record,
      breachKey: auditProposalKey(raw.index),
      resolution: "advised",
    });

    return {
      multisig: this.#multisig,
      index: raw.index,
      creator: raw.creator,
      findings,
      summary,
      notification,
      notified,
      record,
      skipped: false,
    };
  }

  async #loadByIndex(snapshot: SquadronSnapshot, index: U64): Promise<ProposalView | undefined> {
    if (index === "0" || BigInt(index) > BigInt(snapshot.transactionIndex)) return;
    const rows = this.#options.loadProposals
      ? await this.#options.loadProposals(this.#options.rpc, this.#multisig, {
        limit: 1,
        ...(index === "18446744073709551615" ? {} : { beforeIndex: (BigInt(index) + 1n).toString() }),
        minContextSlot: snapshot.slot,
      })
      : await loadProposalHistory(this.#options.rpc as Rpc, this.#multisig, {
        mode: { index }, minContextSlot: snapshot.slot, expectedTransactionIndex: snapshot.transactionIndex,
      });
    const [row] = rows;
    if (rows.length !== 1 || row?.multisig !== this.#multisig || row.index !== index || !row.read.match) return;
    return row;
  }

  async #scanOnce(trigger: string, hints: ReadonlySet<U64>): Promise<AuditScanResult> {
    const result: AuditScanResult = {
      multisig: this.#multisig,
      inspected: 0,
      audited: [],
      skippedIndexes: [],
      errors: [],
    };
    if (await this.#options.isPaused?.()) return result;

    const events = await this.#options.store.readEvents(this.#multisig);
    const alreadyAudited = auditedProposalIndexes(events);

    const observedAt = this.#now();
    const snapshot = await this.#loadSnapshot();
    const rows = await this.#loadRecentProposals(snapshot);
    const candidates = rows.filter((p) => p.multisig === this.#multisig && isAuditableProposal(p));
    // A watcher event is an index hint only. Re-read the exact PDA before considering an older
    // decision. Keep the history used for pattern checks at its original recent window.
    for (const index of hints) {
      if (alreadyAudited.has(index) || rows.some(row => row.index === index)) continue;
      const target = await this.#loadByIndex(snapshot, index);
      if (target && isAuditableProposal(target)) candidates.push(target);
    }
    candidates.sort((a, b) => (BigInt(a.index) < BigInt(b.index) ? -1 : BigInt(a.index) > BigInt(b.index) ? 1 : 0));

    result.inspected = candidates.length;
    const pending: ProposalView[] = [];
    for (const proposal of candidates) {
      if (alreadyAudited.has(proposal.index)) {
        result.skippedIndexes.push(proposal.index);
      } else {
        pending.push(proposal);
      }
    }
    if (pending.length === 0) return result;

    const [{ decodedByIndex, history }, { policy, treasury }] = await Promise.all([
      this.#decodeHistory(rows, snapshot, observedAt),
      this.#loadPolicyAndTreasury(snapshot),
    ]);

    for (const raw of pending) {
      if (alreadyAudited.has(raw.index)) {
        result.skippedIndexes.push(raw.index);
        continue;
      }
      try {
        const audited = await this.#auditOne({
          raw,
          decoded: decodedByIndex.get(raw.index),
          snapshot,
          history,
          policy,
          treasury,
          trigger,
          at: this.#now(),
        });
        if (!audited) break;
        alreadyAudited.add(raw.index);
        result.audited.push(audited);
      } catch (error) {
        result.errors.push({ index: raw.index, message: errorMessage(error) });
      }
    }
    return result;
  }

  async #auditByIndex(index: U64, trigger: string): Promise<AuditProposalResult | null> {
    if (await this.#options.isPaused?.()) return null;

    const events = await this.#options.store.readEvents(this.#multisig);
    const alreadyAudited = auditedProposalIndexes(events);
    if (alreadyAudited.has(index)) return null;

    const observedAt = this.#now();
    const snapshot = await this.#loadSnapshot();
    const rows = await this.#loadRecentProposals(snapshot);
    const target = rows.find((p) => p.multisig === this.#multisig && p.index === index)
      ?? await this.#loadByIndex(snapshot, index);
    if (!target || !isAuditableProposal(target)) return null;

    const [{ decodedByIndex, history }, { policy, treasury }] = await Promise.all([
      this.#decodeHistory(rows, snapshot, observedAt),
      this.#loadPolicyAndTreasury(snapshot),
    ]);

    return this.#auditOne({
      raw: target,
      decoded: decodedByIndex.get(target.index),
      snapshot,
      history,
      policy,
      treasury,
      trigger,
      at: this.#now(),
    });
  }
}

/** Creates a read-only `ProposalAuditor` for one squadron. Starts no timers and holds no key. */
export function createProposalAuditor(options: ProposalAuditorOptions): ProposalAuditor {
  return new ProposalAuditor(options);
}
