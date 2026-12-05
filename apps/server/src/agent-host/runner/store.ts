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
import { MAX_POLICY_VERSION } from "@opensquadron/policy";
import type { PolicySignature } from "@opensquadron/policy";

export const DEFAULT_AGENT_LABEL = "Treasury agent";
export const DEFAULT_AGENT_DUTIES: readonly AgentDuty[] = ["watch", "audit", "briefing"];
/** Default maximum policy writes one member may store for a squadron per UTC day (AG-10). */
export const DEFAULT_MAX_POLICY_WRITES_PER_MEMBER_PER_DAY = 20;
/** Hard upper bound on configurable per-member daily policy writes (AG-10). */
export const MAX_POLICY_WRITES_PER_MEMBER_PER_DAY_CEILING = 100;
const UTC_DAY_MS = 86_400_000;
const SHA256_HEX_RE = new RegExp(SHA256_HEX_PATTERN);

export interface AgentHostStoreOptions {
  maxPolicyWritesPerMemberPerDay?: number;
}

export interface StoredPolicySignature extends PolicySignature {
  multisig: Address;
  policyHash: string;
  version: number;
  storedAt: UnixMs;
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

export class AgentHostStore implements AgentAuditStore {
  readonly db: DatabaseSync;
  readonly #maxPolicyWritesPerMemberPerDay: number;

  constructor(db: DatabaseSync, options: AgentHostStoreOptions = {}) {
    const maxPerDay = options.maxPolicyWritesPerMemberPerDay ?? DEFAULT_MAX_POLICY_WRITES_PER_MEMBER_PER_DAY;
    if (!Number.isInteger(maxPerDay) || maxPerDay < 1 || maxPerDay > MAX_POLICY_WRITES_PER_MEMBER_PER_DAY_CEILING) {
      throw new RangeError(
        `maxPolicyWritesPerMemberPerDay must be an integer between 1 and ${MAX_POLICY_WRITES_PER_MEMBER_PER_DAY_CEILING}`,
      );
    }
    this.#maxPolicyWritesPerMemberPerDay = maxPerDay;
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

  // ---- Versioned policy store ----

  getPolicy(multisig: Address): Policy | null {
    const target = assertMultisig(multisig);
    const row = this.db.prepare(
      "SELECT policy_json FROM agent_policies WHERE multisig = ? ORDER BY version DESC LIMIT 1",
    ).get(target);
    if (!row) return null;
    return PolicySchema.parse(JSON.parse(row.policy_json as string));
  }

  putPolicy(multisig: Address, policy: Policy, storedAt: UnixMs): Policy {
    const target = assertMultisig(multisig);
    const parsed = PolicySchema.parse(policy);
    if (parsed.version > MAX_POLICY_VERSION) {
      throw new Error(`VERSION_OUT_OF_RANGE:${parsed.version}`);
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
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
      const dayStart = Math.floor(storedAt / UTC_DAY_MS) * UTC_DAY_MS;
      const dayEnd = dayStart + UTC_DAY_MS;
      const writesRow = this.db.prepare(
        "SELECT COUNT(*) AS n FROM agent_policies WHERE multisig = ? AND stored_at >= ? AND stored_at < ? AND json_extract(policy_json, '$.signedBy') = ?",
      ).get(target, dayStart, dayEnd, parsed.signedBy);
      if (Number(writesRow?.n ?? 0) >= this.#maxPolicyWritesPerMemberPerDay) {
        throw new Error(`POLICY_DAILY_WRITE_LIMIT:${this.#maxPolicyWritesPerMemberPerDay}:${dayEnd}`);
      }
      this.db.prepare(
        "INSERT INTO agent_policies(multisig, version, hash, policy_json, stored_at) VALUES (?, ?, ?, ?, ?)",
      ).run(target, parsed.version, parsed.hash, JSON.stringify(parsed), storedAt);
      this.db.exec("COMMIT");
      return parsed;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  countPolicyWritesToday(multisig: Address, signedBy: Address, nowMs: UnixMs): number {
    const target = assertMultisig(multisig);
    const signer = assertMultisig(signedBy);
    const dayStart = Math.floor(nowMs / UTC_DAY_MS) * UTC_DAY_MS;
    const dayEnd = dayStart + UTC_DAY_MS;
    const row = this.db.prepare(
      "SELECT COUNT(*) AS n FROM agent_policies WHERE multisig = ? AND stored_at >= ? AND stored_at < ? AND json_extract(policy_json, '$.signedBy') = ?",
    ).get(target, dayStart, dayEnd, signer);
    return Number(row?.n ?? 0);
  }

  // ---- Append-only policy co-signatures (AG-2) ----

  listPolicySignatures(multisig: Address, policyHash: string): StoredPolicySignature[] {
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

  addPolicySignature(
    multisig: Address,
    policyHash: string,
    version: number,
    signature: PolicySignature,
    storedAt: UnixMs,
  ): StoredPolicySignature {
    const target = assertMultisig(multisig);
    if (!SHA256_HEX_RE.test(policyHash)) throw new Error("Invalid policy hash");
    if (!Number.isSafeInteger(version) || version < 1 || version > MAX_POLICY_VERSION) {
      throw new Error(`VERSION_OUT_OF_RANGE:${version}`);
    }
    const signedBy = assertMultisig(signature.signedBy);
    const sig = SigSchema.parse(signature.sig);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.db.prepare(
        "SELECT version, hash, policy_json FROM agent_policies WHERE multisig = ? ORDER BY version DESC LIMIT 1",
      ).get(target);
      if (!current) {
        throw new Error("POLICY_NOT_FOUND");
      }
      if ((current.hash as string) !== policyHash || (current.version as number) !== version) {
        throw new Error("POLICY_HASH_MISMATCH");
      }
      const storedPolicy = PolicySchema.parse(JSON.parse(current.policy_json as string));
      if (storedPolicy.signedBy === signedBy) {
        throw new Error("SIGNATURE_ALREADY_STORED");
      }
      const existing = this.db.prepare(
        "SELECT 1 FROM agent_policy_signatures WHERE multisig = ? AND policy_hash = ? AND signed_by = ?",
      ).get(target, policyHash, signedBy);
      if (existing) {
        throw new Error("SIGNATURE_ALREADY_STORED");
      }
      this.db.prepare(
        "INSERT INTO agent_policy_signatures(multisig, policy_hash, version, signed_by, sig, stored_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(target, policyHash, version, signedBy, sig, storedAt);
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
    return this.db.prepare("SELECT DISTINCT multisig FROM agent_policies ORDER BY multisig ASC")
      .all()
      .map((row) => row.multisig as Address);
  }
}
