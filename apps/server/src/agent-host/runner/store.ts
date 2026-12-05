/**
 * SQLite-backed append-only audit store, versioned policy store and non-secret agent profile store.
 *
 * Uses core's `node:sqlite` database without changing core's schema version or owning its connection.
 * `agent_audit_events` enforces append-only immutability at the database level with BEFORE UPDATE and
 * BEFORE DELETE triggers.
 */
import type { DatabaseSync } from "node:sqlite";
import { PublicKey } from "@solana/web3.js";
import { AddressSchema, SHA256_HEX_PATTERN, SigSchema } from "@opensquadron/contracts";
import type { Address, UnixMs } from "@opensquadron/contracts";
import {
  AgentDutySchema, AgentRunRecordSchema, PolicySchema, RUN_ID_PATTERN,
} from "@opensquadron/contracts/agentic";
import type { AgentDuty, AgentRunRecord, Policy } from "@opensquadron/contracts/agentic";
import {
  AuditEventSchema, ProposalAttemptSchema, StoredRunEventSchema,
} from "@opensquadron/agent/server";
import type {
  AgentAuditStore, AgentRunStats, AuditEvent, ListRunsOptions, ProposalAttempt, StoredRunEvent,
} from "@opensquadron/agent/server";
import { DEFAULT_PENDING_POLICY_TTL_MS, MAX_POLICY_VERSION } from "@opensquadron/policy";
import type { PolicySignature } from "@opensquadron/policy";

export const DEFAULT_AGENT_LABEL = "Treasury agent";
export const DEFAULT_AGENT_DUTIES: readonly AgentDuty[] = ["watch", "audit", "briefing"];
/** Default maximum policy writes one member may store for a squadron per UTC day (AG-10). */
export const DEFAULT_MAX_POLICY_WRITES_PER_MEMBER_PER_DAY = 20;
/** Hard upper bound on configurable per-member daily policy writes (AG-10). */
export const MAX_POLICY_WRITES_PER_MEMBER_PER_DAY_CEILING = 100;
/** Default maximum policy writes one signed-in session/principal may store across all squadrons per UTC day (AG-17). */
export const DEFAULT_MAX_POLICY_WRITES_PER_SESSION_PER_DAY = 40;
/** Hard upper bound on configurable per-session daily policy writes (AG-17). */
export const MAX_POLICY_WRITES_PER_SESSION_PER_DAY_CEILING = 200;
/** Default maximum total policy writes one squadron may accept across all members per UTC day (AG-17). */
export const DEFAULT_MAX_POLICY_WRITES_PER_SQUADRON_PER_DAY = 60;
/** Hard upper bound on configurable per-squadron daily policy writes (AG-17). */
export const MAX_POLICY_WRITES_PER_SQUADRON_PER_DAY_CEILING = 300;
/** Default maximum policy signature writes one member may store for a squadron per UTC day (AG-17). */
export const DEFAULT_MAX_POLICY_SIGNATURE_WRITES_PER_MEMBER_PER_DAY = 20;
/** Default maximum policy signature writes one session/principal may store across all squadrons per UTC day (AG-17). */
export const DEFAULT_MAX_POLICY_SIGNATURE_WRITES_PER_SESSION_PER_DAY = 40;
/** Default maximum policy signature writes one squadron may accept per UTC day (AG-17). */
export const DEFAULT_MAX_POLICY_SIGNATURE_WRITES_PER_SQUADRON_PER_DAY = 60;
const MIN_PENDING_POLICY_TTL_MS = 1_000;
const MAX_PENDING_POLICY_TTL_MS = 7 * 86_400_000;
const UTC_DAY_MS = 86_400_000;
const SHA256_HEX_RE = new RegExp(SHA256_HEX_PATTERN);

export interface AgentHostStoreOptions {
  maxPolicyWritesPerMemberPerDay?: number;
  maxPolicyWritesPerSessionPerDay?: number;
  maxPolicyWritesPerSquadronPerDay?: number;
  maxPolicySignatureWritesPerMemberPerDay?: number;
  maxPolicySignatureWritesPerSessionPerDay?: number;
  maxPolicySignatureWritesPerSquadronPerDay?: number;
  pendingPolicyTtlMs?: number;
}

export interface StoredPolicySignature extends PolicySignature {
  multisig: Address;
  policyHash: string;
  version: number;
  storedAt: UnixMs;
}

export interface StoredPendingPolicy {
  multisig: Address;
  policy: Policy;
  storedAt: UnixMs;
  expiresAt: UnixMs;
}

export interface PolicyWriteStoreOptions {
  principal?: Address;
  coSignatures?: readonly PolicySignature[];
}

export interface PendingPolicyWriteStoreOptions extends PolicyWriteStoreOptions {
  expectedExistingHash?: string | null;
  expectedExistingStoredAt?: UnixMs | null;
  ttlMs?: number;
}

export interface PolicySignatureWriteStoreOptions {
  principal?: Address;
  promote?: boolean;
}

export interface AgentProfile {
  multisig: Address;
  label: string;
  duties: AgentDuty[];
  updatedAt: UnixMs;
}

function assertMultisig(multisig: Address): Address {
  const parsed = AddressSchema.safeParse(multisig);
  if (!parsed.success) throw new Error(`Invalid multisig address: ${String(multisig)}`);
  try {
    if (new PublicKey(parsed.data).toBase58() !== parsed.data) throw new Error("Non-canonical address");
  } catch {
    throw new Error(`Invalid multisig address: ${String(multisig)}`);
  }
  return parsed.data;
}

function uniqueDuties(duties: readonly AgentDuty[]): AgentDuty[] {
  const validated = duties.map((d) => AgentDutySchema.parse(d));
  return [...new Set(validated)];
}

function validateBound(name: string, value: number, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

export class AgentHostStore implements AgentAuditStore {
  readonly db: DatabaseSync;
  readonly #maxPolicyWritesPerMemberPerDay: number;
  readonly #maxPolicyWritesPerSessionPerDay: number;
  readonly #maxPolicyWritesPerSquadronPerDay: number;
  readonly #maxPolicySignatureWritesPerMemberPerDay: number;
  readonly #maxPolicySignatureWritesPerSessionPerDay: number;
  readonly #maxPolicySignatureWritesPerSquadronPerDay: number;
  readonly #pendingPolicyTtlMs: number;

  constructor(db: DatabaseSync, options: AgentHostStoreOptions = {}) {
    const maxPerDay = validateBound(
      "maxPolicyWritesPerMemberPerDay",
      options.maxPolicyWritesPerMemberPerDay ?? DEFAULT_MAX_POLICY_WRITES_PER_MEMBER_PER_DAY,
      1,
      MAX_POLICY_WRITES_PER_MEMBER_PER_DAY_CEILING,
    );
    this.#maxPolicyWritesPerMemberPerDay = maxPerDay;
    this.#maxPolicyWritesPerSessionPerDay = validateBound(
      "maxPolicyWritesPerSessionPerDay",
      options.maxPolicyWritesPerSessionPerDay
        ?? Math.min(MAX_POLICY_WRITES_PER_SESSION_PER_DAY_CEILING, maxPerDay * 2),
      1,
      MAX_POLICY_WRITES_PER_SESSION_PER_DAY_CEILING,
    );
    this.#maxPolicyWritesPerSquadronPerDay = validateBound(
      "maxPolicyWritesPerSquadronPerDay",
      options.maxPolicyWritesPerSquadronPerDay
        ?? Math.min(MAX_POLICY_WRITES_PER_SQUADRON_PER_DAY_CEILING, maxPerDay * 3),
      1,
      MAX_POLICY_WRITES_PER_SQUADRON_PER_DAY_CEILING,
    );
    this.#maxPolicySignatureWritesPerMemberPerDay = validateBound(
      "maxPolicySignatureWritesPerMemberPerDay",
      options.maxPolicySignatureWritesPerMemberPerDay ?? maxPerDay,
      1,
      MAX_POLICY_WRITES_PER_MEMBER_PER_DAY_CEILING,
    );
    this.#maxPolicySignatureWritesPerSessionPerDay = validateBound(
      "maxPolicySignatureWritesPerSessionPerDay",
      options.maxPolicySignatureWritesPerSessionPerDay ?? this.#maxPolicyWritesPerSessionPerDay,
      1,
      MAX_POLICY_WRITES_PER_SESSION_PER_DAY_CEILING,
    );
    this.#maxPolicySignatureWritesPerSquadronPerDay = validateBound(
      "maxPolicySignatureWritesPerSquadronPerDay",
      options.maxPolicySignatureWritesPerSquadronPerDay ?? this.#maxPolicyWritesPerSquadronPerDay,
      1,
      MAX_POLICY_WRITES_PER_SQUADRON_PER_DAY_CEILING,
    );
    this.#pendingPolicyTtlMs = validateBound(
      "pendingPolicyTtlMs",
      options.pendingPolicyTtlMs ?? DEFAULT_PENDING_POLICY_TTL_MS,
      MIN_PENDING_POLICY_TTL_MS,
      MAX_PENDING_POLICY_TTL_MS,
    );
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_audit_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        multisig TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('attempt', 'run')),
        run_id TEXT NOT NULL,
        at INTEGER NOT NULL,
        status TEXT,
        breach_key TEXT,
        resolution TEXT,
        payload TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS agent_audit_multisig_seq ON agent_audit_events(multisig, seq);
      CREATE UNIQUE INDEX IF NOT EXISTS agent_audit_run_unique ON agent_audit_events(multisig, kind, run_id);
      CREATE TRIGGER IF NOT EXISTS agent_audit_no_update
      BEFORE UPDATE ON agent_audit_events
      BEGIN
        SELECT RAISE(ABORT, 'agent_audit_events is append-only');
      END;
      CREATE TRIGGER IF NOT EXISTS agent_audit_no_delete
      BEFORE DELETE ON agent_audit_events
      BEGIN
        SELECT RAISE(ABORT, 'agent_audit_events is append-only');
      END;

      CREATE TABLE IF NOT EXISTS agent_policies (
        multisig TEXT NOT NULL,
        version INTEGER NOT NULL,
        hash TEXT NOT NULL,
        policy_json TEXT NOT NULL,
        stored_at INTEGER NOT NULL,
        PRIMARY KEY(multisig, version)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS agent_policies_multisig_stored_at ON agent_policies(multisig, stored_at);
      CREATE TRIGGER IF NOT EXISTS agent_policies_no_update
      BEFORE UPDATE ON agent_policies
      BEGIN
        SELECT RAISE(ABORT, 'agent_policies is append-only');
      END;
      CREATE TRIGGER IF NOT EXISTS agent_policies_no_delete
      BEFORE DELETE ON agent_policies
      BEGIN
        SELECT RAISE(ABORT, 'agent_policies is append-only');
      END;

      CREATE TABLE IF NOT EXISTS agent_policy_signatures (
        multisig TEXT NOT NULL,
        policy_hash TEXT NOT NULL,
        version INTEGER NOT NULL,
        signed_by TEXT NOT NULL,
        sig TEXT NOT NULL,
        stored_at INTEGER NOT NULL,
        PRIMARY KEY(multisig, policy_hash, signed_by)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS agent_policy_sigs_multisig_hash ON agent_policy_signatures(multisig, policy_hash);
      CREATE TRIGGER IF NOT EXISTS agent_policy_signatures_no_update
      BEFORE UPDATE ON agent_policy_signatures
      BEGIN
        SELECT RAISE(ABORT, 'agent_policy_signatures is append-only');
      END;
      CREATE TRIGGER IF NOT EXISTS agent_policy_signatures_no_delete
      BEFORE DELETE ON agent_policy_signatures
      BEGIN
        SELECT RAISE(ABORT, 'agent_policy_signatures is append-only');
      END;

      CREATE TABLE IF NOT EXISTS agent_pending_policies (
        multisig TEXT PRIMARY KEY,
        version INTEGER NOT NULL,
        hash TEXT NOT NULL,
        signed_by TEXT NOT NULL,
        policy_json TEXT NOT NULL,
        stored_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS agent_pending_policies_expires ON agent_pending_policies(expires_at);

      CREATE TABLE IF NOT EXISTS agent_pending_policy_signatures (
        multisig TEXT NOT NULL,
        policy_hash TEXT NOT NULL,
        version INTEGER NOT NULL,
        signed_by TEXT NOT NULL,
        sig TEXT NOT NULL,
        stored_at INTEGER NOT NULL,
        PRIMARY KEY(multisig, policy_hash, signed_by)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS agent_pending_policy_sigs_ms_hash ON agent_pending_policy_signatures(multisig, policy_hash);

      CREATE TABLE IF NOT EXISTS agent_policy_daily_writes (
        bucket TEXT NOT NULL,
        utc_day INTEGER NOT NULL,
        count INTEGER NOT NULL,
        PRIMARY KEY(bucket, utc_day)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS agent_policy_daily_writes_day ON agent_policy_daily_writes(utc_day);

      CREATE TABLE IF NOT EXISTS agent_profiles (
        multisig TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        duties TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
    `);
  }

  get maxPolicyWritesPerMemberPerDay(): number {
    return this.#maxPolicyWritesPerMemberPerDay;
  }

  get maxPolicyWritesPerSessionPerDay(): number {
    return this.#maxPolicyWritesPerSessionPerDay;
  }

  get maxPolicyWritesPerSquadronPerDay(): number {
    return this.#maxPolicyWritesPerSquadronPerDay;
  }

  get pendingPolicyTtlMs(): number {
    return this.#pendingPolicyTtlMs;
  }

  // ---- AgentAuditStore (append-only) ----

  appendAttempt(attempt: ProposalAttempt): void {
    const parsed = ProposalAttemptSchema.parse(attempt);
    assertMultisig(parsed.multisig);
    this.db.prepare(`
      INSERT INTO agent_audit_events(multisig, kind, run_id, at, status, breach_key, resolution, payload)
      VALUES (?, 'attempt', ?, ?, NULL, ?, NULL, ?)
    `).run(parsed.multisig, parsed.runId, parsed.at, parsed.breachKey, JSON.stringify(parsed));
  }

  appendRun(event: StoredRunEvent): void {
    const parsed = StoredRunEventSchema.parse(event);
    const { record } = parsed;
    assertMultisig(record.multisig);
    this.db.prepare(`
      INSERT INTO agent_audit_events(multisig, kind, run_id, at, status, breach_key, resolution, payload)
      VALUES (?, 'run', ?, ?, ?, ?, ?, ?)
    `).run(
      record.multisig,
      record.runId,
      record.at,
      record.status,
      parsed.breachKey ?? null,
      parsed.resolution,
      JSON.stringify(parsed),
    );
  }

  readEvents(multisig: Address): AuditEvent[] {
    const target = assertMultisig(multisig);
    const rows = this.db.prepare(
      "SELECT payload FROM agent_audit_events WHERE multisig = ? ORDER BY seq ASC",
    ).all(target);
    return rows.map((row) => {
      const event = AuditEventSchema.parse(JSON.parse(row.payload as string));
      const owner = event.kind === "attempt" ? event.multisig : event.record.multisig;
      if (owner !== target) throw new Error(`Audit event multisig mismatch: expected ${target}, got ${owner}`);
      return event;
    });
  }

  listRuns(multisig: Address, options: ListRunsOptions = {}): AgentRunRecord[] {
    const target = assertMultisig(multisig);
    const limit = options.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new RangeError("limit must be an integer between 1 and 100");
    }
    let rows: Record<string, unknown>[];
    if (options.before !== undefined) {
      if (!new RegExp(RUN_ID_PATTERN).test(options.before)) return [];
      const cursor = this.db.prepare(
        "SELECT seq FROM agent_audit_events WHERE multisig = ? AND kind = 'run' AND run_id = ?",
      ).get(target, options.before);
      if (!cursor) return [];
      rows = this.db.prepare(
        "SELECT payload FROM agent_audit_events WHERE multisig = ? AND kind = 'run' AND seq < ? ORDER BY seq DESC LIMIT ?",
      ).all(target, cursor.seq as number, limit);
    } else {
      rows = this.db.prepare(
        "SELECT payload FROM agent_audit_events WHERE multisig = ? AND kind = 'run' ORDER BY seq DESC LIMIT ?",
      ).all(target, limit);
    }
    return rows.map((row) => StoredRunEventSchema.parse(JSON.parse(row.payload as string)).record);
  }

  getRun(multisig: Address, runId: string): AgentRunRecord | null {
    const target = assertMultisig(multisig);
    if (!new RegExp(RUN_ID_PATTERN).test(runId)) return null;
    const row = this.db.prepare(
      "SELECT payload FROM agent_audit_events WHERE multisig = ? AND kind = 'run' AND run_id = ?",
    ).get(target, runId);
    if (!row) return null;
    const record = StoredRunEventSchema.parse(JSON.parse(row.payload as string)).record;
    return AgentRunRecordSchema.parse(record);
  }

  stats(multisig: Address): AgentRunStats {
    const target = assertMultisig(multisig);
    const latest = this.db.prepare(
      "SELECT run_id, at FROM agent_audit_events WHERE multisig = ? AND kind = 'run' ORDER BY seq DESC LIMIT 1",
    ).get(target);
    const countRow = this.db.prepare(
      "SELECT COUNT(*) AS n FROM agent_audit_events WHERE multisig = ? AND kind = 'run' AND status = 'proposed'",
    ).get(target);
    const proposalsCreated = Number(countRow?.n ?? 0);
    return {
      ...(latest ? { lastRunId: latest.run_id as string, lastRunAt: latest.at as number } : {}),
      proposalsCreated,
    };
  }

  // ---- Versioned active & pending policy store (AG-10, AG-16, AG-17) ----

  #utcDay(ms: UnixMs): number {
    return Math.floor(ms / UTC_DAY_MS);
  }

  #pruneStaleState(nowMs: UnixMs): void {
    const day = this.#utcDay(nowMs);
    this.db.prepare("DELETE FROM agent_pending_policies WHERE expires_at <= ?").run(nowMs);
    this.db.prepare(`
      DELETE FROM agent_pending_policy_signatures
      WHERE NOT EXISTS (
        SELECT 1 FROM agent_pending_policies p
        WHERE p.multisig = agent_pending_policy_signatures.multisig
          AND p.hash = agent_pending_policy_signatures.policy_hash
      )
    `).run();
    this.db.prepare("DELETE FROM agent_policy_daily_writes WHERE utc_day < ?").run(day - 1);
  }

  #checkAndChargeDailyBuckets(
    buckets: readonly { key: string; max: number; errorPrefix: string }[],
    storedAt: UnixMs,
  ): void {
    const day = this.#utcDay(storedAt);
    const dayEnd = (day + 1) * UTC_DAY_MS;
    const readStmt = this.db.prepare(
      "SELECT count FROM agent_policy_daily_writes WHERE bucket = ? AND utc_day = ?",
    );
    for (const bucket of buckets) {
      const row = readStmt.get(bucket.key, day);
      if (Number(row?.count ?? 0) >= bucket.max) {
        throw new Error(`${bucket.errorPrefix}:${bucket.max}:${dayEnd}`);
      }
    }
    const incStmt = this.db.prepare(`
      INSERT INTO agent_policy_daily_writes(bucket, utc_day, count) VALUES (?, ?, 1)
      ON CONFLICT(bucket, utc_day) DO UPDATE SET count = count + 1
    `);
    for (const bucket of buckets) {
      incStmt.run(bucket.key, day);
    }
  }

  #policyWriteBuckets(multisig: Address, actor: Address): { key: string; max: number; errorPrefix: string }[] {
    return [
      { key: `policy:ms-member:${multisig}:${actor}`, max: this.#maxPolicyWritesPerMemberPerDay, errorPrefix: "POLICY_DAILY_WRITE_LIMIT" },
      { key: `policy:session:${actor}`, max: this.#maxPolicyWritesPerSessionPerDay, errorPrefix: "POLICY_DAILY_WRITE_LIMIT" },
      { key: `policy:ms:${multisig}`, max: this.#maxPolicyWritesPerSquadronPerDay, errorPrefix: "POLICY_DAILY_WRITE_LIMIT" },
    ];
  }

  #signatureWriteBuckets(multisig: Address, actor: Address): { key: string; max: number; errorPrefix: string }[] {
    return [
      { key: `sig:ms-member:${multisig}:${actor}`, max: this.#maxPolicySignatureWritesPerMemberPerDay, errorPrefix: "POLICY_SIGNATURE_DAILY_LIMIT" },
      { key: `sig:session:${actor}`, max: this.#maxPolicySignatureWritesPerSessionPerDay, errorPrefix: "POLICY_SIGNATURE_DAILY_LIMIT" },
      { key: `sig:ms:${multisig}`, max: this.#maxPolicySignatureWritesPerSquadronPerDay, errorPrefix: "POLICY_SIGNATURE_DAILY_LIMIT" },
    ];
  }

  /** Returns the latest ACTIVE (quorum-approved) policy from append-only `agent_policies`. */
  getActivePolicy(multisig: Address): Policy | null {
    const target = assertMultisig(multisig);
    const row = this.db.prepare(
      "SELECT policy_json FROM agent_policies WHERE multisig = ? ORDER BY version DESC LIMIT 1",
    ).get(target);
    if (!row) return null;
    return PolicySchema.parse(JSON.parse(row.policy_json as string));
  }

  /** Alias for `getActivePolicy`: returns only the latest active quorum-approved policy. */
  getPolicy(multisig: Address): Policy | null {
    return this.getActivePolicy(multisig);
  }

  /** Returns the single pending policy proposal for `multisig` (or `null` when absent or expired at `nowMs`). */
  getPendingPolicy(multisig: Address, nowMs?: UnixMs): StoredPendingPolicy | null {
    const target = assertMultisig(multisig);
    const row = this.db.prepare(
      "SELECT policy_json, stored_at, expires_at FROM agent_pending_policies WHERE multisig = ?",
    ).get(target);
    if (!row) return null;
    const expiresAt = row.expires_at as UnixMs;
    if (nowMs !== undefined && expiresAt <= nowMs) return null;
    return {
      multisig: target,
      policy: PolicySchema.parse(JSON.parse(row.policy_json as string)),
      storedAt: row.stored_at as UnixMs,
      expiresAt,
    };
  }

  /** Prunes expired pending policies, orphaned pending signatures, and old daily-write buckets. */
  prunePendingPolicies(nowMs: UnixMs): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.#pruneStaleState(nowMs);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Appends a quorum-approved ACTIVE policy (and any verified co-signatures) into append-only
   * `agent_policies` / `agent_policy_signatures` and prunes any superseded pending policy for `multisig`.
   */
  putPolicy(
    multisig: Address,
    policy: Policy,
    storedAt: UnixMs,
    options: PolicyWriteStoreOptions = {},
  ): Policy {
    const target = assertMultisig(multisig);
    const parsed = PolicySchema.parse(policy);
    if (parsed.version > MAX_POLICY_VERSION) {
      throw new Error(`VERSION_OUT_OF_RANGE:${parsed.version}`);
    }
    const actor = options.principal !== undefined ? assertMultisig(options.principal) : parsed.signedBy;
    const coSigs = (options.coSignatures ?? []).map((entry) => ({
      signedBy: assertMultisig(entry.signedBy),
      sig: SigSchema.parse(entry.sig),
    }));
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.#pruneStaleState(storedAt);
      const current = this.db.prepare(
        "SELECT version FROM agent_policies WHERE multisig = ? ORDER BY version DESC LIMIT 1",
      ).get(target);
      if (current && parsed.version <= (current.version as number)) {
        throw new Error(`VERSION_NOT_RISING:${current.version as number}`);
      }
      const expected = current ? (current.version as number) + 1 : 1;
      if (parsed.version !== expected) {
        throw new Error(`VERSION_NOT_CONSECUTIVE:${expected}`);
      }
      this.#checkAndChargeDailyBuckets(this.#policyWriteBuckets(target, actor), storedAt);
      this.db.prepare(
        "INSERT INTO agent_policies(multisig, version, hash, policy_json, stored_at) VALUES (?, ?, ?, ?, ?)",
      ).run(target, parsed.version, parsed.hash, JSON.stringify(parsed), storedAt);
      if (coSigs.length > 0) {
        const insertSig = this.db.prepare(
          "INSERT INTO agent_policy_signatures(multisig, policy_hash, version, signed_by, sig, stored_at) VALUES (?, ?, ?, ?, ?, ?)",
        );
        for (const entry of coSigs) {
          insertSig.run(target, parsed.hash, parsed.version, entry.signedBy, entry.sig, storedAt);
        }
      }
      this.db.prepare("DELETE FROM agent_pending_policies WHERE multisig = ?").run(target);
      this.db.prepare("DELETE FROM agent_pending_policy_signatures WHERE multisig = ?").run(target);
      this.db.exec("COMMIT");
      return parsed;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Stores or replaces the single pending policy proposal for `multisig` (collecting co-signatures on
   * `threshold > 1`) and prunes superseded pending signatures. Does not displace the active policy.
   */
  putPendingPolicy(
    multisig: Address,
    policy: Policy,
    storedAt: UnixMs,
    options: PendingPolicyWriteStoreOptions = {},
  ): StoredPendingPolicy {
    const target = assertMultisig(multisig);
    const parsed = PolicySchema.parse(policy);
    if (parsed.version > MAX_POLICY_VERSION) {
      throw new Error(`VERSION_OUT_OF_RANGE:${parsed.version}`);
    }
    const actor = options.principal !== undefined ? assertMultisig(options.principal) : parsed.signedBy;
    const ttlMs = options.ttlMs !== undefined
      ? validateBound("ttlMs", options.ttlMs, MIN_PENDING_POLICY_TTL_MS, MAX_PENDING_POLICY_TTL_MS)
      : this.#pendingPolicyTtlMs;
    const expiresAt = storedAt + ttlMs;
    const coSigs = (options.coSignatures ?? []).map((entry) => ({
      signedBy: assertMultisig(entry.signedBy),
      sig: SigSchema.parse(entry.sig),
    }));
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.#pruneStaleState(storedAt);
      const currentActive = this.db.prepare(
        "SELECT version FROM agent_policies WHERE multisig = ? ORDER BY version DESC LIMIT 1",
      ).get(target);
      if (currentActive && parsed.version <= (currentActive.version as number)) {
        throw new Error(`VERSION_NOT_RISING:${currentActive.version as number}`);
      }
      const expected = currentActive ? (currentActive.version as number) + 1 : 1;
      if (parsed.version !== expected) {
        throw new Error(`VERSION_NOT_CONSECUTIVE:${expected}`);
      }
      if (options.expectedExistingHash !== undefined || options.expectedExistingStoredAt !== undefined) {
        const currentPending = this.db.prepare(
          "SELECT hash, stored_at FROM agent_pending_policies WHERE multisig = ?",
        ).get(target);
        const gotHash = currentPending ? (currentPending.hash as string) : null;
        const gotStoredAt = currentPending ? (currentPending.stored_at as number) : null;
        if (
          gotHash !== (options.expectedExistingHash ?? null)
          || gotStoredAt !== (options.expectedExistingStoredAt ?? null)
        ) {
          throw new Error("PENDING_POLICY_LOCKED");
        }
      }
      this.#checkAndChargeDailyBuckets(this.#policyWriteBuckets(target, actor), storedAt);
      this.db.prepare("DELETE FROM agent_pending_policy_signatures WHERE multisig = ?").run(target);
      this.db.prepare(`
        INSERT INTO agent_pending_policies(multisig, version, hash, signed_by, policy_json, stored_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(multisig) DO UPDATE SET
          version = excluded.version,
          hash = excluded.hash,
          signed_by = excluded.signed_by,
          policy_json = excluded.policy_json,
          stored_at = excluded.stored_at,
          expires_at = excluded.expires_at
      `).run(target, parsed.version, parsed.hash, parsed.signedBy, JSON.stringify(parsed), storedAt, expiresAt);
      if (coSigs.length > 0) {
        const insertSig = this.db.prepare(
          "INSERT INTO agent_pending_policy_signatures(multisig, policy_hash, version, signed_by, sig, stored_at) VALUES (?, ?, ?, ?, ?, ?)",
        );
        for (const entry of coSigs) {
          insertSig.run(target, parsed.hash, parsed.version, entry.signedBy, entry.sig, storedAt);
        }
      }
      this.db.exec("COMMIT");
      return { multisig: target, policy: parsed, storedAt, expiresAt };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  countPolicyWritesToday(multisig: Address, signedBy: Address, nowMs: UnixMs): number {
    const target = assertMultisig(multisig);
    const signer = assertMultisig(signedBy);
    const day = this.#utcDay(nowMs);
    const row = this.db.prepare(
      "SELECT count FROM agent_policy_daily_writes WHERE bucket = ? AND utc_day = ?",
    ).get(`policy:ms-member:${target}:${signer}`, day);
    return Number(row?.count ?? 0);
  }

  // ---- Active append-only & pending policy co-signatures (AG-2, AG-16, AG-17) ----

  listActivePolicySignatures(multisig: Address, policyHash: string): StoredPolicySignature[] {
    const target = assertMultisig(multisig);
    if (!SHA256_HEX_RE.test(policyHash)) throw new Error("Invalid policy hash");
    const rows = this.db.prepare(
      "SELECT multisig, policy_hash, version, signed_by, sig, stored_at FROM agent_policy_signatures WHERE multisig = ? AND policy_hash = ? ORDER BY stored_at ASC, signed_by ASC",
    ).all(target, policyHash);
    return rows.map((row) => ({
      multisig: row.multisig as Address,
      policyHash: row.policy_hash as string,
      version: row.version as number,
      signedBy: row.signed_by as Address,
      sig: row.sig as string,
      storedAt: row.stored_at as UnixMs,
    }));
  }

  listPendingPolicySignatures(multisig: Address, policyHash: string): StoredPolicySignature[] {
    const target = assertMultisig(multisig);
    if (!SHA256_HEX_RE.test(policyHash)) throw new Error("Invalid policy hash");
    const rows = this.db.prepare(
      "SELECT multisig, policy_hash, version, signed_by, sig, stored_at FROM agent_pending_policy_signatures WHERE multisig = ? AND policy_hash = ? ORDER BY stored_at ASC, signed_by ASC",
    ).all(target, policyHash);
    return rows.map((row) => ({
      multisig: row.multisig as Address,
      policyHash: row.policy_hash as string,
      version: row.version as number,
      signedBy: row.signed_by as Address,
      sig: row.sig as string,
      storedAt: row.stored_at as UnixMs,
    }));
  }

  listPolicySignatures(multisig: Address, policyHash: string): StoredPolicySignature[] {
    const target = assertMultisig(multisig);
    if (!SHA256_HEX_RE.test(policyHash)) throw new Error("Invalid policy hash");
    const active = this.db.prepare(
      "SELECT 1 FROM agent_policies WHERE multisig = ? AND hash = ? LIMIT 1",
    ).get(target, policyHash);
    if (active) return this.listActivePolicySignatures(target, policyHash);
    return this.listPendingPolicySignatures(target, policyHash);
  }

  addPolicySignature(
    multisig: Address,
    policyHash: string,
    version: number,
    signature: PolicySignature,
    storedAt: UnixMs,
    options: PolicySignatureWriteStoreOptions = {},
  ): StoredPolicySignature {
    const target = assertMultisig(multisig);
    if (!SHA256_HEX_RE.test(policyHash)) throw new Error("Invalid policy hash");
    if (!Number.isSafeInteger(version) || version < 1 || version > MAX_POLICY_VERSION) {
      throw new Error(`VERSION_OUT_OF_RANGE:${version}`);
    }
    const signedBy = assertMultisig(signature.signedBy);
    const sig = SigSchema.parse(signature.sig);
    const actor = options.principal !== undefined ? assertMultisig(options.principal) : signedBy;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.#pruneStaleState(storedAt);
      const pending = this.db.prepare(
        "SELECT version, hash, signed_by, policy_json, expires_at FROM agent_pending_policies WHERE multisig = ?",
      ).get(target);
      if (!pending || (pending.hash as string) !== policyHash || (pending.version as number) !== version) {
        const activeMatch = this.db.prepare(
          "SELECT policy_json FROM agent_policies WHERE multisig = ? AND hash = ? LIMIT 1",
        ).get(target, policyHash);
        if (activeMatch) {
          const activePolicy = PolicySchema.parse(JSON.parse(activeMatch.policy_json as string));
          const alreadyActiveSig = activePolicy.signedBy === signedBy
            || Boolean(this.db.prepare(
              "SELECT 1 FROM agent_policy_signatures WHERE multisig = ? AND policy_hash = ? AND signed_by = ?",
            ).get(target, policyHash, signedBy));
          throw new Error(alreadyActiveSig ? "SIGNATURE_ALREADY_STORED" : "THRESHOLD_ALREADY_MET");
        }
        if (!pending) {
          const anyActive = this.db.prepare("SELECT 1 FROM agent_policies WHERE multisig = ? LIMIT 1").get(target);
          throw new Error(anyActive ? "POLICY_HASH_MISMATCH" : "POLICY_NOT_FOUND");
        }
        throw new Error("POLICY_HASH_MISMATCH");
      }
      const pendingPolicy = PolicySchema.parse(JSON.parse(pending.policy_json as string));
      if (pendingPolicy.signedBy === signedBy) {
        throw new Error("SIGNATURE_ALREADY_STORED");
      }
      const existing = this.db.prepare(
        "SELECT 1 FROM agent_pending_policy_signatures WHERE multisig = ? AND policy_hash = ? AND signed_by = ?",
      ).get(target, policyHash, signedBy);
      if (existing) {
        throw new Error("SIGNATURE_ALREADY_STORED");
      }
      this.#checkAndChargeDailyBuckets(this.#signatureWriteBuckets(target, actor), storedAt);
      if (options.promote === true) {
        const currentActive = this.db.prepare(
          "SELECT version FROM agent_policies WHERE multisig = ? ORDER BY version DESC LIMIT 1",
        ).get(target);
        const expectedVersion = currentActive ? (currentActive.version as number) + 1 : 1;
        if (pendingPolicy.version !== expectedVersion) {
          throw new Error(`VERSION_NOT_CONSECUTIVE:${expectedVersion}`);
        }
        const priorPendingSigs = this.db.prepare(
          "SELECT signed_by, sig, stored_at FROM agent_pending_policy_signatures WHERE multisig = ? AND policy_hash = ? ORDER BY stored_at ASC, signed_by ASC",
        ).all(target, policyHash);
        this.db.prepare(
          "INSERT INTO agent_policies(multisig, version, hash, policy_json, stored_at) VALUES (?, ?, ?, ?, ?)",
        ).run(target, pendingPolicy.version, pendingPolicy.hash, JSON.stringify(pendingPolicy), storedAt);
        const insertActiveSig = this.db.prepare(
          "INSERT INTO agent_policy_signatures(multisig, policy_hash, version, signed_by, sig, stored_at) VALUES (?, ?, ?, ?, ?, ?)",
        );
        for (const row of priorPendingSigs) {
          insertActiveSig.run(
            target,
            policyHash,
            version,
            row.signed_by as string,
            row.sig as string,
            row.stored_at as number,
          );
        }
        insertActiveSig.run(target, policyHash, version, signedBy, sig, storedAt);
        this.db.prepare("DELETE FROM agent_pending_policies WHERE multisig = ?").run(target);
        this.db.prepare("DELETE FROM agent_pending_policy_signatures WHERE multisig = ?").run(target);
      } else {
        this.db.prepare(
          "INSERT INTO agent_pending_policy_signatures(multisig, policy_hash, version, signed_by, sig, stored_at) VALUES (?, ?, ?, ?, ?, ?)",
        ).run(target, policyHash, version, signedBy, sig, storedAt);
      }
      this.db.exec("COMMIT");
      return { multisig: target, policyHash, version, signedBy, sig, storedAt };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  // ---- Non-secret agent profile metadata ----

  getProfile(multisig: Address): AgentProfile | null {
    const target = assertMultisig(multisig);
    const row = this.db.prepare(
      "SELECT label, duties, updated_at FROM agent_profiles WHERE multisig = ?",
    ).get(target);
    if (!row) return null;
    const duties = uniqueDuties(JSON.parse(row.duties as string) as AgentDuty[]);
    return { multisig: target, label: row.label as string, duties, updatedAt: row.updated_at as number };
  }

  saveProfile(
    multisig: Address,
    input: { label?: string; duties?: readonly AgentDuty[]; updatedAt: UnixMs },
  ): AgentProfile {
    const target = assertMultisig(multisig);
    const existing = this.getProfile(target);
    const label = input.label ?? existing?.label ?? DEFAULT_AGENT_LABEL;
    const duties = uniqueDuties(input.duties ?? existing?.duties ?? DEFAULT_AGENT_DUTIES);
    this.db.prepare(`
      INSERT INTO agent_profiles(multisig, label, duties, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(multisig) DO UPDATE SET
        label = excluded.label,
        duties = excluded.duties,
        updated_at = excluded.updated_at
    `).run(target, label, JSON.stringify(duties), input.updatedAt);
    return { multisig: target, label, duties, updatedAt: input.updatedAt };
  }

  listProfileMultisigs(): Address[] {
    return this.db.prepare("SELECT multisig FROM agent_profiles ORDER BY multisig ASC")
      .all()
      .map((row) => row.multisig as Address);
  }

  listPolicyMultisigs(): Address[] {
    return this.db.prepare(`
      SELECT multisig FROM agent_policies
      UNION
      SELECT multisig FROM agent_pending_policies
      ORDER BY multisig ASC
    `)
      .all()
      .map((row) => row.multisig as Address);
  }
}
