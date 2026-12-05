/**
 * Crash-safe journal and resume state machine for the Cut 1 web integration pass.
 *
 * Modelled on `tools/proof/ven02/live.ts`:
 * - Written atomically (tmp + rename) BEFORE every wallet signature request, recording step,
 *   proposal index, and message hash (once intercepted) so a crash never loses track of an in-flight
 *   signature.
 * - Updated immediately after signing and again after confirmation with signature and slot.
 * - Resumes deterministically without ever sending a confirmed step twice, and halts for on-chain
 *   reconciliation whenever a step crashed mid-flight (`pending_sign` or `signed`).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Address, Sig, U64 } from "@opensquadron/contracts";
import type { BalanceLedger, SpendDelta } from "./caps.ts";
import type { DriverMode, SpendCaps } from "./config.ts";
import { redactDeep, stringifyJsonReport } from "./config.ts";

export const JOURNAL_FORMAT = "opensquadron-web-int-cut1-v1" as const;

export const CYCLE_STEP_NAMES = Object.freeze([
  "open.create",
  "open.approve1",
  "open.approve2",
  "open.timelock",
  "open.execute",
  "open.fill",
  "close.create",
  "close.approve1",
  "close.approve2",
  "close.timelock",
  "close.execute",
  "close.fill",
] as const);

export type CycleStepName = (typeof CYCLE_STEP_NAMES)[number];

export type JournalStepStatus =
  | "pending_sign"
  | "signed"
  | "confirmed"
  | "skipped_bundled"
  | "refused"
  | "failed";

export interface JournalStep {
  readonly step: string;
  readonly status: JournalStepStatus;
  readonly proposalIndex?: U64;
  readonly messageHash?: string;
  readonly signature?: Sig;
  readonly lastValidBlockHeight?: number;
  readonly supersededSignatures?: readonly Sig[];
  readonly slot?: number;
  readonly signer?: Address;
  readonly decodedSummary?: string;
  readonly detail?: string;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly error?: string;
}

export interface JournalRunRecord {
  readonly runIndex: number;
  status: "in_progress" | "completed" | "failed" | "stopped";
  preflight?: {
    readonly balances: BalanceLedger;
    readonly transactionIndex: U64;
    readonly openPositions: number;
    readonly endpoints: readonly [string, string];
    readonly verifiedAt: string;
  };
  postflight?: {
    readonly balances: BalanceLedger;
    readonly spendDelta: SpendDelta;
    readonly openPositions: number;
    readonly endpoints: readonly [string, string];
    readonly verifiedAt: string;
  };
  openProposalIndex?: U64;
  closeProposalIndex?: U64;
  positionAccount?: Address;
  steps: Record<string, JournalStep>;
}

export interface IntegrationJournal {
  readonly format: typeof JOURNAL_FORMAT;
  readonly mode: DriverMode;
  readonly baseUrl: string;
  readonly multisig: Address;
  readonly vault: Address;
  readonly runsPlanned: number;
  readonly caps: SpendCaps;
  status: "in_progress" | "completed" | "failed" | "stopped";
  readonly createdAt: string;
  updatedAt: string;
  runs: JournalRunRecord[];
  lastError?: string;
}

export class JournalError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "JournalError";
    this.code = code;
  }
}

export interface JournalInitSpec {
  readonly mode: DriverMode;
  readonly baseUrl: string;
  readonly multisig: Address;
  readonly vault: Address;
  readonly runsPlanned: number;
  readonly caps: SpendCaps;
}

export type ResumeDecision =
  | { readonly action: "execute" }
  | { readonly action: "skip"; readonly step: JournalStep }
  | { readonly action: "reconcile"; readonly step: JournalStep };

export function stepKey(runIndex: number, step: CycleStepName): string {
  return `run${runIndex}.${step}`;
}

export function saveJournalAtomic(
  path: string,
  journal: IntegrationJournal,
  secrets: readonly string[] = [],
): void {
  journal.updatedAt = new Date().toISOString();
  mkdirSync(dirname(path), { recursive: true });
  const sanitized = redactDeep(journal, secrets);
  const tmpPath = `${path}.tmp.${process.pid}`;
  writeFileSync(tmpPath, stringifyJsonReport(sanitized), { encoding: "utf8", mode: 0o600 });
  renameSync(tmpPath, path);
}

/**
 * Opens an existing resumable journal or creates a fresh one at `path`.
 * Refuses if an existing journal belongs to another multisig/mode/baseUrl, is corrupted,
 * or is already marked `completed` (operators must choose a fresh path for a new live pass).
 */
export function openOrCreateJournal(
  path: string,
  spec: JournalInitSpec,
  secrets: readonly string[] = [],
): { journal: IntegrationJournal; resumed: boolean } {
  if (!existsSync(path)) {
    const now = new Date().toISOString();
    const journal: IntegrationJournal = {
      format: JOURNAL_FORMAT,
      mode: spec.mode,
      baseUrl: spec.baseUrl,
      multisig: spec.multisig,
      vault: spec.vault,
      runsPlanned: spec.runsPlanned,
      caps: spec.caps,
      status: "in_progress",
      createdAt: now,
      updatedAt: now,
      runs: [],
    };
    saveJournalAtomic(path, journal, secrets);
    return { journal, resumed: false };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new JournalError("JOURNAL_CORRUPT", `Journal at ${path} is not valid JSON`);
  }
  if (typeof raw !== "object" || raw === null) {
    throw new JournalError("JOURNAL_CORRUPT", `Journal at ${path} is not a JSON object`);
  }
  const j = raw as Partial<IntegrationJournal>;
  if (j.format !== JOURNAL_FORMAT) {
    throw new JournalError("JOURNAL_FORMAT_MISMATCH", `Journal at ${path} has unexpected format ${String(j.format)}`);
  }
  if (j.mode !== spec.mode) {
    throw new JournalError("JOURNAL_MODE_MISMATCH", `Journal mode ${String(j.mode)} does not match --mode ${spec.mode}`);
  }
  if (j.multisig !== spec.multisig) {
    throw new JournalError(
      "JOURNAL_MULTISIG_MISMATCH",
      `Journal multisig ${String(j.multisig)} does not match target ${spec.multisig}`,
    );
  }
  if (j.baseUrl !== spec.baseUrl) {
    throw new JournalError(
      "JOURNAL_URL_MISMATCH",
      `Journal baseUrl ${String(j.baseUrl)} does not match target ${spec.baseUrl}`,
    );
  }
  if (!Array.isArray(j.runs)) {
    throw new JournalError("JOURNAL_CORRUPT", `Journal at ${path} is missing runs array`);
  }
  if (j.status === "completed") {
    throw new JournalError(
      "JOURNAL_ALREADY_COMPLETED",
      `Journal at ${path} is already completed; supply a new --journal path for a new live pass`,
    );
  }

  const journal = j as IntegrationJournal;
  journal.status = "in_progress";
  delete journal.lastError;
  saveJournalAtomic(path, journal, secrets);
  return { journal, resumed: true };
}

export function ensureRunRecord(journal: IntegrationJournal, runIndex: number): JournalRunRecord {
  let run = journal.runs.find((r) => r.runIndex === runIndex);
  if (!run) {
    run = { runIndex, status: "in_progress", steps: {} };
    journal.runs.push(run);
    journal.runs.sort((a, b) => a.runIndex - b.runIndex);
  }
  return run;
}

/**
 * Decides how to handle a step during execution or resume:
 * - `skip`: step already confirmed (or satisfied by bundled approve) -> NEVER send twice.
 * - `reconcile`: step was written before signing (`pending_sign`) or signed (`signed`) before a
 *   crash -> caller MUST inspect on-chain state before taking any action.
 * - `execute`: step has not been attempted yet (or previously failed/refused before sending).
 */
export function planStepResume(run: JournalRunRecord, key: string): ResumeDecision {
  const existing = run.steps[key];
  if (!existing) return { action: "execute" };
  if (existing.status === "confirmed" || existing.status === "skipped_bundled") {
    return { action: "skip", step: existing };
  }
  if (existing.status === "pending_sign" || existing.status === "signed") {
    return { action: "reconcile", step: existing };
  }
  // `refused` or `failed` without a signature never sent a transaction.
  if (existing.signature) {
    return { action: "reconcile", step: existing };
  }
  return { action: "execute" };
}

function mergeSuperseded(existing: readonly Sig[] | undefined, extra?: Sig): readonly Sig[] | undefined {
  const list = existing ? [...existing] : [];
  if (extra && !list.includes(extra)) list.push(extra);
  return list.length > 0 ? list : undefined;
}

/**
 * Moves a proven-dead failed signature into `supersededSignatures` before retrying the step.
 * Preserves full audit history while ensuring the superseded signature is never treated as active
 * or counted as a proof signature.
 */
export function supersedeFailedSignature(
  path: string | null,
  journal: IntegrationJournal,
  run: JournalRunRecord,
  key: string,
  supersededSignature: Sig,
  reason: string,
  secrets: readonly string[] = [],
): JournalStep {
  const now = new Date().toISOString();
  const prev = run.steps[key];
  const superseded = mergeSuperseded(prev?.supersededSignatures, supersededSignature);
  const step: JournalStep = {
    step: key,
    status: "failed",
    ...(prev?.proposalIndex ? { proposalIndex: prev.proposalIndex } : {}),
    ...(prev?.signer ? { signer: prev.signer } : {}),
    ...(prev?.decodedSummary ? { decodedSummary: prev.decodedSummary } : {}),
    ...(superseded ? { supersededSignatures: superseded } : {}),
    detail: reason,
    startedAt: prev?.startedAt ?? now,
    updatedAt: now,
    ...(prev?.error ? { error: prev.error } : {}),
  };
  run.steps[key] = step;
  if (path) saveJournalAtomic(path, journal, secrets);
  return step;
}

/** Writes the step as `pending_sign` BEFORE the wallet signs. */
export function recordStepBeforeSign(
  path: string | null,
  journal: IntegrationJournal,
  run: JournalRunRecord,
  key: string,
  info: {
    proposalIndex?: U64;
    messageHash?: string;
    lastValidBlockHeight?: number;
    supersededSignature?: Sig;
    signer?: Address;
    decodedSummary?: string;
    detail?: string;
  },
  secrets: readonly string[] = [],
): JournalStep {
  const now = new Date().toISOString();
  const prev = run.steps[key];
  const superseded = mergeSuperseded(
    prev?.supersededSignatures,
    info.supersededSignature ?? (prev?.status === "failed" ? prev.signature : undefined),
  );
  const step: JournalStep = {
    step: key,
    status: "pending_sign",
    ...(info.proposalIndex !== undefined ? { proposalIndex: info.proposalIndex } : prev?.proposalIndex ? { proposalIndex: prev.proposalIndex } : {}),
    ...(info.messageHash !== undefined ? { messageHash: info.messageHash } : prev?.messageHash ? { messageHash: prev.messageHash } : {}),
    ...(info.lastValidBlockHeight !== undefined ? { lastValidBlockHeight: info.lastValidBlockHeight } : {}),
    ...(superseded ? { supersededSignatures: superseded } : {}),
    ...(info.signer !== undefined ? { signer: info.signer } : prev?.signer ? { signer: prev.signer } : {}),
    ...(info.decodedSummary !== undefined ? { decodedSummary: info.decodedSummary } : prev?.decodedSummary ? { decodedSummary: prev.decodedSummary } : {}),
    ...(info.detail !== undefined ? { detail: info.detail } : {}),
    startedAt: prev?.startedAt ?? now,
    updatedAt: now,
  };
  run.steps[key] = step;
  if (path) saveJournalAtomic(path, journal, secrets);
  return step;
}

/** Updates the step immediately after the wallet produces a signature. */
export function recordStepSigned(
  path: string | null,
  journal: IntegrationJournal,
  run: JournalRunRecord,
  key: string,
  info: {
    proposalIndex?: U64;
    messageHash: string;
    signature: Sig;
    lastValidBlockHeight?: number;
    signer: Address;
    decodedSummary?: string;
  },
  secrets: readonly string[] = [],
): JournalStep {
  const now = new Date().toISOString();
  const prev = run.steps[key];
  const lvbh = info.lastValidBlockHeight ?? prev?.lastValidBlockHeight;
  const superseded = mergeSuperseded(prev?.supersededSignatures);
  const step: JournalStep = {
    step: key,
    status: "signed",
    ...(info.proposalIndex !== undefined ? { proposalIndex: info.proposalIndex } : prev?.proposalIndex ? { proposalIndex: prev.proposalIndex } : {}),
    messageHash: info.messageHash,
    signature: info.signature,
    ...(lvbh !== undefined ? { lastValidBlockHeight: lvbh } : {}),
    ...(superseded ? { supersededSignatures: superseded } : {}),
    signer: info.signer,
    ...(info.decodedSummary !== undefined ? { decodedSummary: info.decodedSummary } : prev?.decodedSummary ? { decodedSummary: prev.decodedSummary } : {}),
    startedAt: prev?.startedAt ?? now,
    updatedAt: now,
  };
  run.steps[key] = step;
  if (path) saveJournalAtomic(path, journal, secrets);
  return step;
}

/** Marks the step `confirmed` (or `skipped_bundled`) with final proposal index, signature, and slot. */
export function recordStepConfirmed(
  path: string | null,
  journal: IntegrationJournal,
  run: JournalRunRecord,
  key: string,
  info: {
    status?: "confirmed" | "skipped_bundled";
    proposalIndex?: U64;
    messageHash?: string;
    signature?: Sig;
    lastValidBlockHeight?: number;
    supersededSignature?: Sig;
    slot?: number;
    signer?: Address;
    decodedSummary?: string;
    detail?: string;
  },
  secrets: readonly string[] = [],
): JournalStep {
  const now = new Date().toISOString();
  const prev = run.steps[key];
  const lvbh = info.lastValidBlockHeight ?? prev?.lastValidBlockHeight;
  const superseded = mergeSuperseded(prev?.supersededSignatures, info.supersededSignature);
  const step: JournalStep = {
    step: key,
    status: info.status ?? "confirmed",
    ...(info.proposalIndex !== undefined ? { proposalIndex: info.proposalIndex } : prev?.proposalIndex ? { proposalIndex: prev.proposalIndex } : {}),
    ...(info.messageHash !== undefined ? { messageHash: info.messageHash } : prev?.messageHash ? { messageHash: prev.messageHash } : {}),
    ...(info.signature !== undefined ? { signature: info.signature } : prev?.signature ? { signature: prev.signature } : {}),
    ...(lvbh !== undefined ? { lastValidBlockHeight: lvbh } : {}),
    ...(superseded ? { supersededSignatures: superseded } : {}),
    ...(info.slot !== undefined ? { slot: info.slot } : prev?.slot !== undefined ? { slot: prev.slot } : {}),
    ...(info.signer !== undefined ? { signer: info.signer } : prev?.signer ? { signer: prev.signer } : {}),
    ...(info.decodedSummary !== undefined ? { decodedSummary: info.decodedSummary } : prev?.decodedSummary ? { decodedSummary: prev.decodedSummary } : {}),
    ...(info.detail !== undefined ? { detail: info.detail } : prev?.detail ? { detail: prev.detail } : {}),
    startedAt: prev?.startedAt ?? now,
    updatedAt: now,
  };
  run.steps[key] = step;
  if (path) saveJournalAtomic(path, journal, secrets);
  return step;
}

/** Records a step refusal or failure without erasing any signature already broadcast. */
export function recordStepFailed(
  path: string | null,
  journal: IntegrationJournal,
  run: JournalRunRecord,
  key: string,
  status: "refused" | "failed",
  error: string,
  secrets: readonly string[] = [],
): JournalStep {
  const now = new Date().toISOString();
  const prev = run.steps[key];
  const superseded = mergeSuperseded(prev?.supersededSignatures);
  const step: JournalStep = {
    step: key,
    status,
    ...(prev?.proposalIndex ? { proposalIndex: prev.proposalIndex } : {}),
    ...(prev?.messageHash ? { messageHash: prev.messageHash } : {}),
    ...(prev?.signature ? { signature: prev.signature } : {}),
    ...(prev?.lastValidBlockHeight !== undefined ? { lastValidBlockHeight: prev.lastValidBlockHeight } : {}),
    ...(superseded ? { supersededSignatures: superseded } : {}),
    ...(prev?.slot !== undefined ? { slot: prev.slot } : {}),
    ...(prev?.signer ? { signer: prev.signer } : {}),
    ...(prev?.decodedSummary ? { decodedSummary: prev.decodedSummary } : {}),
    startedAt: prev?.startedAt ?? now,
    updatedAt: now,
    error,
  };
  run.steps[key] = step;
  if (path) saveJournalAtomic(path, journal, secrets);
  return step;
}

/** Returns proposal indexes currently owned by an incomplete journal run (exempt from foreign-in-flight refusal). */
export function ownedProposalIndexes(journal: IntegrationJournal): Set<U64> {
  const out = new Set<U64>();
  for (const run of journal.runs) {
    if (run.openProposalIndex) out.add(run.openProposalIndex);
    if (run.closeProposalIndex) out.add(run.closeProposalIndex);
    for (const s of Object.values(run.steps)) {
      if (s.proposalIndex) out.add(s.proposalIndex);
    }
  }
  return out;
}

/**
 * Collects every distinct confirmed proof transaction signature in chronological run/step order.
 * Failed/refused attempts and `supersededSignatures` are never counted as proof signatures.
 */
export function collectSignatures(journal: IntegrationJournal): {
  readonly step: string;
  readonly proposalIndex?: U64;
  readonly signature: Sig;
  readonly slot?: number;
  readonly signer?: Address;
}[] {
  const superseded = new Set<string>();
  for (const run of journal.runs) {
    for (const step of Object.values(run.steps)) {
      for (const old of step.supersededSignatures ?? []) superseded.add(old);
    }
  }
  const seen = new Set<string>();
  const out: {
    readonly step: string;
    readonly proposalIndex?: U64;
    readonly signature: Sig;
    readonly slot?: number;
    readonly signer?: Address;
  }[] = [];
  for (const run of journal.runs) {
    for (const step of Object.values(run.steps)) {
      if (step.status !== "confirmed" && step.status !== "skipped_bundled") continue;
      if (!step.signature || seen.has(step.signature) || superseded.has(step.signature)) continue;
      seen.add(step.signature);
      out.push({
        step: step.step,
        ...(step.proposalIndex ? { proposalIndex: step.proposalIndex } : {}),
        signature: step.signature,
        ...(step.slot !== undefined ? { slot: step.slot } : {}),
        ...(step.signer ? { signer: step.signer } : {}),
      });
    }
  }
  return out;
}
