/**
 * SQLite-backed append-only audit store, versioned policy store and non-secret agent profile store.
 *
 * Uses core's `node:sqlite` database without changing core's schema version or owning its connection.
 * `agent_audit_events` enforces append-only immutability at the database level with BEFORE UPDATE and
 * BEFORE DELETE triggers.
 */
import type { DatabaseSync } from "node:sqlite";
import { PublicKey } from "@solana/web3.js";
import { AddressSchema } from "@opensquadron/contracts";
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

export const DEFAULT_AGENT_LABEL = "Treasury agent";
export const DEFAULT_AGENT_DUTIES: readonly AgentDuty[] = ["watch", "audit", "briefing"];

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

  constructor(db: DatabaseSync) {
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

      CREATE TABLE IF NOT EXISTS agent_profiles (
        multisig TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        duties TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
    `);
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
}
