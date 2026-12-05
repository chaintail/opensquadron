/**
 * Append-only audit stores for agent runs and crash-safety attempt records (PLAN section 3.4 and 3.7).
 *
 * `FileAuditStore` writes one private NDJSON file per squadron (`0600` inside a `0700` directory) using
 * `O_APPEND` and `fsyncSync`, and validates every entry against the contract schemas on write and read.
 * Existing lines are never overwritten or truncated.
 */
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, writeSync,
} from "node:fs";
import { join } from "node:path";
import { PublicKey } from "@solana/web3.js";
import { z } from "zod";
import { AddressSchema, SHA256_HEX_PATTERN, SigSchema, U64Schema, UnixMsSchema } from "@opensquadron/contracts";
import type { Address } from "@opensquadron/contracts";
import { AgentRunRecordSchema, OPTION_ID_PATTERN, RUN_ID_PATTERN } from "@opensquadron/contracts/agentic";
import type { AgentRunRecord } from "@opensquadron/contracts/agentic";
import { paginateRuns } from "./rules.ts";
import type {
  AgentAuditStore, AgentRunStats, AuditEvent, ListRunsOptions, ProposalAttempt, StoredRunEvent,
} from "./types.ts";

const Sha256Hex = z.string().regex(new RegExp(SHA256_HEX_PATTERN));
const RunId = z.string().regex(new RegExp(RUN_ID_PATTERN));
const OptionId = z.string().regex(new RegExp(OPTION_ID_PATTERN));

export const RUN_RESOLUTIONS = [
  "advised",
  "proposed",
  "refused-by-guard",
  "failed-before-send",
  "send-uncertain",
  "error",
] as const;

export const ATTEMPT_RESOLUTION_OUTCOMES = [
  "adopted",
  "released-expired",
  "released-failed",
  "released-collision",
  "released-aged-out",
] as const;

export const ProposalAttemptSchema = z.strictObject({
  kind: z.literal("attempt"),
  runId: RunId,
  multisig: AddressSchema,
  breachKey: z.string().min(1).max(128),
  optionId: OptionId,
  transactionIndex: U64Schema,
  policyHash: Sha256Hex,
  inputsHash: Sha256Hex,
  at: UnixMsSchema,
  lastValidBlockHeight: z.int().nonnegative().optional(),
  attemptSlot: z.int().nonnegative().optional(),
  createSig: SigSchema.optional(),
});

export const RefusedOptionSummarySchema = z.strictObject({
  id: OptionId,
  reason: z.string().min(1).max(1000),
});

export const ObservedProposalStateSchema = z.strictObject({
  index: U64Schema,
  status: z.enum(["draft", "active", "approved", "rejected", "executed", "cancelled"]),
  stale: z.boolean(),
  executeSig: SigSchema.optional(),
});

export const AttemptResolutionSchema = z.strictObject({
  runId: RunId,
  index: U64Schema,
  breachKey: z.string().min(1).max(128),
  outcome: z.enum(ATTEMPT_RESOLUTION_OUTCOMES),
  createSig: SigSchema.optional(),
  flagged: z.boolean().optional(),
  reason: z.string().min(1).max(500).optional(),
  at: UnixMsSchema,
});

export const ExecuteLookupAddressCursorSchema = z.strictObject({
  primaryBefore: SigSchema.optional(),
  secondaryBefore: SigSchema.optional(),
  primaryDone: z.boolean(),
  secondaryDone: z.boolean(),
});

export const ExecuteLookupCursorSchema = z.strictObject({
  index: U64Schema,
  proposal: ExecuteLookupAddressCursorSchema,
  transaction: ExecuteLookupAddressCursorSchema,
  sawReject: z.boolean().optional(),
  sawCancel: z.boolean().optional(),
  scannedSignatures: z.int().nonnegative().optional(),
  undecidedAttempts: z.int().nonnegative().optional(),
  reported: z.boolean().optional(),
  lastReason: z.string().min(1).max(500).optional(),
});

export const StoredRunEventSchema = z.strictObject({
  kind: z.literal("run"),
  record: AgentRunRecordSchema,
  breachKey: z.string().min(1).max(128).optional(),
  resolution: z.enum(RUN_RESOLUTIONS),
  refusedOptions: z.array(RefusedOptionSummarySchema).optional(),
  observedProposals: z.array(ObservedProposalStateSchema).optional(),
  closedProposals: z.array(U64Schema).optional(),
  createSig: SigSchema.optional(),
  lastValidBlockHeight: z.int().nonnegative().optional(),
  attemptSlot: z.int().nonnegative().optional(),
  attemptResolutions: z.array(AttemptResolutionSchema).optional(),
  executeLookupCursors: z.array(ExecuteLookupCursorSchema).optional(),
  unfinishedLookups: z.array(U64Schema).optional(),
});

export const AuditEventSchema = z.discriminatedUnion("kind", [ProposalAttemptSchema, StoredRunEventSchema]);

function assertMultisigAddress(multisig: Address): Address {
  const parsed = AddressSchema.safeParse(multisig);
  if (!parsed.success) throw new Error(`Invalid multisig address: ${String(multisig)}`);
  try {
    const key = new PublicKey(parsed.data);
    if (key.toBase58() !== parsed.data) throw new Error("Non-canonical address");
  } catch {
    throw new Error(`Invalid multisig address: ${String(multisig)}`);
  }
  return parsed.data;
}

function statsFromEvents(events: readonly AuditEvent[]): AgentRunStats {
  let lastRunId: string | undefined;
  let lastRunAt: number | undefined;
  let proposalsCreated = 0;
  for (const event of events) {
    if (event.kind !== "run") continue;
    lastRunId = event.record.runId;
    lastRunAt = event.record.at;
    if (event.record.status === "proposed") proposalsCreated++;
  }
  return {
    ...(lastRunId !== undefined ? { lastRunId } : {}),
    ...(lastRunAt !== undefined ? { lastRunAt } : {}),
    proposalsCreated,
  };
}

function runsNewestFirst(events: readonly AuditEvent[]): AgentRunRecord[] {
  const runs: AgentRunRecord[] = [];
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.kind === "run") runs.push(event.record);
  }
  return runs;
}

function privateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0) {
    throw new Error("The agent audit store directory must be a private directory (0700).");
  }
}

/**
 * Append-only NDJSON file store: one `0600` file per squadron in a `0700` directory.
 * Every append validates the schema, writes one line with `O_APPEND` and calls `fsyncSync`.
 */
export class FileAuditStore implements AgentAuditStore {
  readonly dir: string;

  constructor(dir: string) {
    privateDir(dir);
    this.dir = dir;
  }

  #file(multisig: Address): string {
    return join(this.dir, `${assertMultisigAddress(multisig)}.jsonl`);
  }

  #append(multisig: Address, event: AuditEvent): void {
    const file = this.#file(multisig);
    const line = `${JSON.stringify(event)}\n`;
    const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || (stat.mode & 0o077) !== 0) {
        throw new Error("The agent audit file must be a private regular file (0600).");
      }
      writeSync(fd, line, undefined, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  appendAttempt(attempt: ProposalAttempt): void {
    const parsed = ProposalAttemptSchema.parse(attempt);
    const existing = this.readEvents(parsed.multisig);
    if (existing.some((e) => e.kind === "attempt" && e.runId === parsed.runId)) {
      throw new Error(`Duplicate attempt for run ${parsed.runId}`);
    }
    this.#append(parsed.multisig, parsed);
  }

  appendRun(event: StoredRunEvent): void {
    const parsed = StoredRunEventSchema.parse(event);
    const existing = this.readEvents(parsed.record.multisig);
    if (existing.some((e) => e.kind === "run" && e.record.runId === parsed.record.runId)) {
      throw new Error(`Duplicate run record for run ${parsed.record.runId}`);
    }
    this.#append(parsed.record.multisig, parsed);
  }

  readEvents(multisig: Address): AuditEvent[] {
    const target = assertMultisigAddress(multisig);
    const file = this.#file(target);
    let fd: number;
    try {
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    let text: string;
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || (stat.mode & 0o077) !== 0) {
        throw new Error("The agent audit file must be a private regular file (0600).");
      }
      text = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
    const events: AuditEvent[] = [];
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i]!;
      if (raw.length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new Error(`Corrupt JSON at line ${i + 1} of audit log for ${target}`);
      }
      const event = AuditEventSchema.parse(parsed);
      const eventMultisig = event.kind === "attempt" ? event.multisig : event.record.multisig;
      if (eventMultisig !== target) {
        throw new Error(`Audit entry at line ${i + 1} belongs to ${eventMultisig}, not ${target}`);
      }
      events.push(event);
    }
    return events;
  }

  listRuns(multisig: Address, options: ListRunsOptions = {}): AgentRunRecord[] {
    return paginateRuns(runsNewestFirst(this.readEvents(multisig)), options);
  }

  getRun(multisig: Address, runId: string): AgentRunRecord | null {
    if (!new RegExp(RUN_ID_PATTERN).test(runId)) return null;
    const events = this.readEvents(multisig);
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]!;
      if (event.kind === "run" && event.record.runId === runId) return event.record;
    }
    return null;
  }

  stats(multisig: Address): AgentRunStats {
    return statsFromEvents(this.readEvents(multisig));
  }
}

/** In-memory append-only audit store for unit tests. */
export class MemoryAuditStore implements AgentAuditStore {
  readonly #byMultisig = new Map<Address, AuditEvent[]>();

  appendAttempt(attempt: ProposalAttempt): void {
    const parsed = ProposalAttemptSchema.parse(attempt);
    const list = this.#byMultisig.get(parsed.multisig) ?? [];
    if (list.some((e) => e.kind === "attempt" && e.runId === parsed.runId)) {
      throw new Error(`Duplicate attempt for run ${parsed.runId}`);
    }
    list.push(structuredClone(parsed));
    this.#byMultisig.set(parsed.multisig, list);
  }

  appendRun(event: StoredRunEvent): void {
    const parsed = StoredRunEventSchema.parse(event);
    const multisig = parsed.record.multisig;
    const list = this.#byMultisig.get(multisig) ?? [];
    if (list.some((e) => e.kind === "run" && e.record.runId === parsed.record.runId)) {
      throw new Error(`Duplicate run record for run ${parsed.record.runId}`);
    }
    list.push(structuredClone(parsed));
    this.#byMultisig.set(multisig, list);
  }

  readEvents(multisig: Address): AuditEvent[] {
    const target = assertMultisigAddress(multisig);
    return structuredClone(this.#byMultisig.get(target) ?? []);
  }

  listRuns(multisig: Address, options: ListRunsOptions = {}): AgentRunRecord[] {
    return paginateRuns(runsNewestFirst(this.readEvents(multisig)), options);
  }

  getRun(multisig: Address, runId: string): AgentRunRecord | null {
    if (!new RegExp(RUN_ID_PATTERN).test(runId)) return null;
    const list = this.#byMultisig.get(assertMultisigAddress(multisig)) ?? [];
    for (let i = list.length - 1; i >= 0; i--) {
      const event = list[i]!;
      if (event.kind === "run" && event.record.runId === runId) return structuredClone(event.record);
    }
    return null;
  }

  stats(multisig: Address): AgentRunStats {
    return statsFromEvents(this.readEvents(multisig));
  }
}
