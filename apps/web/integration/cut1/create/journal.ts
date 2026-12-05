/**
 * Crash-safe atomic journal for `--mode create-live`.
 *
 * Enforces one squadron creation per journal with the same never-twice invariant as Cut 1 live:
 * - Written atomically (tmp + rename, 0600) BEFORE signing (`pending_sign`) with `createKey`,
 *   derived `multisig`, `messageHash`, and `estimatedLamports`.
 * - Updated immediately AFTER signing (`signed`) with `signature`.
 * - Updated to `confirmed` once verified on both RPC endpoints, and `completed` once verified in
 *   the squadrons list and overview screen.
 * - A `completed` journal refuses reuse (`JOURNAL_ALREADY_COMPLETED`).
 * - A `pending_sign` or `signed` journal requires on-chain reconciliation on resume before any
 *   signing attempt (`reconcile`), preventing accidental double-creation.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Address, Sig, U64 } from "@opensquadron/contracts";
import { redactDeep, stringifyJsonReport } from "../config.ts";

export const CREATE_JOURNAL_FORMAT = "opensquadron-web-int-create-v1" as const;

export type CreateStepStatus = "pending_sign" | "signed" | "confirmed" | "refused" | "failed";

export interface CreateStepRecord {
  readonly status: CreateStepStatus;
  readonly createKey?: Address;
  readonly multisig?: Address;
  readonly vault0?: Address;
  readonly messageHash?: string;
  readonly recentBlockhash?: string;
  readonly signature?: Sig;
  readonly slot?: number;
  readonly estimatedLamports?: U64;
  readonly actualLamportsOutflow?: U64;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly error?: string;
}

export interface CreateJournal {
  readonly format: typeof CREATE_JOURNAL_FORMAT;
  readonly mode: "create-live";
  readonly baseUrl: string;
  readonly creator: Address;
  readonly member2: Address;
  readonly threshold: number;
  readonly timeLockSec: number;
  readonly maxLamports: U64;
  status: "in_progress" | "completed" | "failed" | "stopped";
  readonly createdAt: string;
  updatedAt: string;
  preflight?: {
    readonly creatorLamportsBefore: U64;
    readonly creationFeeLamports: U64;
    readonly multisigRentLamports: U64;
    readonly treasury: Address;
    readonly endpoints: readonly [string, string];
    readonly verifiedAt: string;
  };
  createStep?: CreateStepRecord;
  uiVerified?: {
    readonly listedInSquadrons: boolean;
    readonly overviewOpened: boolean;
    readonly verifiedAt: string;
  };
  lastError?: string;
}

export class CreateJournalError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "CreateJournalError";
    this.code = code;
  }
}

export interface CreateJournalInitSpec {
  readonly baseUrl: string;
  readonly creator: Address;
  readonly member2: Address;
  readonly threshold: number;
  readonly timeLockSec: number;
  readonly maxLamports: U64;
}

export type CreateResumeDecision =
  | { readonly action: "execute" }
  | { readonly action: "skip"; readonly step: CreateStepRecord }
  | { readonly action: "reconcile"; readonly step: CreateStepRecord };

export function saveCreateJournalAtomic(
  path: string,
  journal: CreateJournal,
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
 * Opens an existing resumable create journal or creates a fresh one.
 * Refuses completed journals, corrupted files, or mismatched parameters (one create per journal).
 */
export function openOrCreateCreateJournal(
  path: string,
  spec: CreateJournalInitSpec,
  secrets: readonly string[] = [],
): { journal: CreateJournal; resumed: boolean } {
  if (!existsSync(path)) {
    const now = new Date().toISOString();
    const journal: CreateJournal = {
      format: CREATE_JOURNAL_FORMAT,
      mode: "create-live",
      baseUrl: spec.baseUrl,
      creator: spec.creator,
      member2: spec.member2,
      threshold: spec.threshold,
      timeLockSec: spec.timeLockSec,
      maxLamports: spec.maxLamports,
      status: "in_progress",
      createdAt: now,
      updatedAt: now,
    };
    saveCreateJournalAtomic(path, journal, secrets);
    return { journal, resumed: false };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new CreateJournalError("JOURNAL_CORRUPT", `Create journal at ${path} is not valid JSON`);
  }
  if (typeof raw !== "object" || raw === null) {
    throw new CreateJournalError("JOURNAL_CORRUPT", `Create journal at ${path} is not a JSON object`);
  }
  const j = raw as Partial<CreateJournal>;
  if (j.format !== CREATE_JOURNAL_FORMAT) {
    throw new CreateJournalError(
      "JOURNAL_FORMAT_MISMATCH",
      `Journal at ${path} has unexpected format ${String(j.format)} (expected ${CREATE_JOURNAL_FORMAT})`,
    );
  }
  if (j.mode !== "create-live") {
    throw new CreateJournalError("JOURNAL_MODE_MISMATCH", `Journal mode ${String(j.mode)} !== create-live`);
  }
  if (j.baseUrl !== spec.baseUrl) {
    throw new CreateJournalError("JOURNAL_URL_MISMATCH", `Journal baseUrl ${String(j.baseUrl)} !== ${spec.baseUrl}`);
  }
  if (j.creator !== spec.creator) {
    throw new CreateJournalError("JOURNAL_CREATOR_MISMATCH", `Journal creator ${String(j.creator)} !== ${spec.creator}`);
  }
  if (j.member2 !== spec.member2) {
    throw new CreateJournalError("JOURNAL_MEMBER_MISMATCH", `Journal member2 ${String(j.member2)} !== ${spec.member2}`);
  }
  if (j.status === "completed") {
    throw new CreateJournalError(
      "JOURNAL_ALREADY_COMPLETED",
      `Create journal at ${path} is already completed; one create per journal (supply a new --journal path)`,
    );
  }

  const journal = j as CreateJournal;
  journal.status = "in_progress";
  delete journal.lastError;
  saveCreateJournalAtomic(path, journal, secrets);
  return { journal, resumed: true };
}

/** Plans whether the create step should execute, skip (already confirmed), or reconcile on chain. */
export function planCreateResume(journal: CreateJournal): CreateResumeDecision {
  const existing = journal.createStep;
  if (!existing) return { action: "execute" };
  if (existing.status === "confirmed") return { action: "skip", step: existing };
  if (existing.status === "pending_sign" || existing.status === "signed" || existing.signature) {
    return { action: "reconcile", step: existing };
  }
  return { action: "execute" };
}

export function recordCreateBeforeSign(
  path: string,
  journal: CreateJournal,
  info: {
    readonly createKey: Address;
    readonly multisig: Address;
    readonly vault0: Address;
    readonly messageHash: string;
    readonly recentBlockhash: string;
    readonly estimatedLamports: U64;
  },
  secrets: readonly string[] = [],
): CreateStepRecord {
  const now = new Date().toISOString();
  const prev = journal.createStep;
  const step: CreateStepRecord = {
    status: "pending_sign",
    createKey: info.createKey,
    multisig: info.multisig,
    vault0: info.vault0,
    messageHash: info.messageHash,
    recentBlockhash: info.recentBlockhash,
    estimatedLamports: info.estimatedLamports,
    startedAt: prev?.startedAt ?? now,
    updatedAt: now,
  };
  journal.createStep = step;
  saveCreateJournalAtomic(path, journal, secrets);
  return step;
}

export function recordCreateSigned(
  path: string,
  journal: CreateJournal,
  info: {
    readonly createKey: Address;
    readonly multisig: Address;
    readonly vault0: Address;
    readonly messageHash: string;
    readonly signature: Sig;
  },
  secrets: readonly string[] = [],
): CreateStepRecord {
  const now = new Date().toISOString();
  const prev = journal.createStep;
  const step: CreateStepRecord = {
    ...(prev?.recentBlockhash ? { recentBlockhash: prev.recentBlockhash } : {}),
    ...(prev?.estimatedLamports ? { estimatedLamports: prev.estimatedLamports } : {}),
    status: "signed",
    createKey: info.createKey,
    multisig: info.multisig,
    vault0: info.vault0,
    messageHash: info.messageHash,
    signature: info.signature,
    startedAt: prev?.startedAt ?? now,
    updatedAt: now,
  };
  journal.createStep = step;
  saveCreateJournalAtomic(path, journal, secrets);
  return step;
}

export function recordCreateConfirmed(
  path: string,
  journal: CreateJournal,
  info: {
    readonly multisig: Address;
    readonly createKey: Address;
    readonly signature?: Sig;
    readonly slot?: number;
    readonly actualLamportsOutflow?: U64;
  },
  secrets: readonly string[] = [],
): CreateStepRecord {
  const now = new Date().toISOString();
  const prev = journal.createStep;
  const step: CreateStepRecord = {
    ...(prev?.vault0 ? { vault0: prev.vault0 } : {}),
    ...(prev?.messageHash ? { messageHash: prev.messageHash } : {}),
    ...(prev?.recentBlockhash ? { recentBlockhash: prev.recentBlockhash } : {}),
    ...(prev?.estimatedLamports ? { estimatedLamports: prev.estimatedLamports } : {}),
    status: "confirmed",
    multisig: info.multisig,
    createKey: info.createKey,
    ...(info.signature ? { signature: info.signature } : prev?.signature ? { signature: prev.signature } : {}),
    ...(info.slot !== undefined ? { slot: info.slot } : prev?.slot !== undefined ? { slot: prev.slot } : {}),
    ...(info.actualLamportsOutflow !== undefined ? { actualLamportsOutflow: info.actualLamportsOutflow } : {}),
    startedAt: prev?.startedAt ?? now,
    updatedAt: now,
  };
  journal.createStep = step;
  saveCreateJournalAtomic(path, journal, secrets);
  return step;
}

export function recordCreateFailed(
  path: string,
  journal: CreateJournal,
  status: "refused" | "failed",
  error: string,
  secrets: readonly string[] = [],
): CreateStepRecord {
  const now = new Date().toISOString();
  const prev = journal.createStep;
  const step: CreateStepRecord = {
    ...(prev?.createKey ? { createKey: prev.createKey } : {}),
    ...(prev?.multisig ? { multisig: prev.multisig } : {}),
    ...(prev?.vault0 ? { vault0: prev.vault0 } : {}),
    ...(prev?.messageHash ? { messageHash: prev.messageHash } : {}),
    ...(prev?.recentBlockhash ? { recentBlockhash: prev.recentBlockhash } : {}),
    ...(prev?.signature ? { signature: prev.signature } : {}),
    ...(prev?.slot !== undefined ? { slot: prev.slot } : {}),
    ...(prev?.estimatedLamports ? { estimatedLamports: prev.estimatedLamports } : {}),
    status,
    startedAt: prev?.startedAt ?? now,
    updatedAt: now,
    error,
  };
  journal.createStep = step;
  saveCreateJournalAtomic(path, journal, secrets);
  return step;
}
