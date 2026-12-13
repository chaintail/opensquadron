/**
 * Durable pending-submission lock, settlement tombstones, and exclusive cross-tab lock for S11 signing.
 *
 * - Vote locks (`approve`, `reject`, `cancel`) are persisted under `(multisig, signer)`.
 * - Execution locks (`execute`) are persisted under `(multisig, index)` so another member sees an
 *   unsettled execute for the same proposal. `approveAndExecute` writes to both scopes atomically.
 * - Clearing a decided signature writes an explicit settlement tombstone before removing the pending
 *   record. A deleted storage key without a matching tombstone never clears an in-memory lock.
 * - Exclusive cross-tab locks serialize the read-through-persist section across tabs via Web Locks
 *   API where available, with a storage compare-and-set fallback (random owner id + re-read after
 *   write + pre-wallet ownership re-check).
 * - Unreadable or corrupt stored records return `{ status: "corrupt" }` and are never overwritten.
 * - Storage unavailable on startup (private mode) uses `"memoryFallback"`. Once persistent storage
 *   is available, write failures (such as quota errors) fail explicitly instead of silently falling
 *   back to memory-only broadcasting.
 */
import type { Network } from "../../app/settings.ts";
import type { Address, Sig, SignatureStatus, U64 } from "@opensquadron/contracts";
import { decodeBase58, isAddress } from "../../app/address.ts";
import { SHEET_ACTIONS, type SheetAction } from "./actions.ts";
import type { SigningRead } from "./engine.ts";
import { errorMessage } from "../../app/readError.ts";

export const PENDING_STORAGE_PREFIX = "opensquadron.sign.pending.v1";
export const PENDING_TOMBSTONE_PREFIX = "opensquadron.sign.settled.v1";
export const PENDING_LOCK_PREFIX = "opensquadron.sign.lock.v1";

const PENDING_STORAGE_PROBE_KEY = "opensquadron.sign.pending.probe";
const PENDING_PREWRITE_PROBE_KEY = `${PENDING_STORAGE_PREFIX}:probe`;

export const DEFAULT_TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_TOMBSTONES_PER_BUCKET = 64;
export const DEFAULT_LOCK_LEASE_MS = 120_000;

export const STORAGE_UNAVAILABLE_NOTICE =
  "Browser storage is unavailable. Pending submission protection applies only until this page reloads.";

export type SettlementDecisionKind = "preflightRefused" | "confirmed" | "failed" | "expired";

const SETTLEMENT_DECISION_KINDS: readonly SettlementDecisionKind[] = [
  "preflightRefused",
  "confirmed",
  "failed",
  "expired",
];

export type SettlementOutcome =
  | { kind: "preflightRefused"; message: string }
  | { kind: "confirmed"; status: SignatureStatus }
  | { kind: "failed"; status: SignatureStatus }
  | { kind: "expired" }
  | { kind: "undecided"; message: string };

/** Minimal non-secret metadata persisted in browser storage. */
export interface PersistedPendingRecord {
  v: 1;
  multisig: Address;
  index: U64;
  action: SheetAction;
  signer: Address;
  signature: Sig;
  lastValidBlockHeight: number;
  createdAt: number;
  /** Absent only on older receipts. Never infer a network from the active settings. */
  network?: Network;
}

/** Explicit record of a decided signature so other tabs can distinguish settlement from deletion. */
export interface SettlementTombstone {
  v: 1;
  multisig: Address;
  index: U64;
  action: SheetAction;
  signer: Address;
  signature: Sig;
  outcome: SettlementDecisionKind;
  settledAt: number;
}

export interface PendingEntry {
  multisig: Address;
  index: U64;
  action: SheetAction;
  signer: Address;
  signature: Sig;
  lastValidBlockHeight: number;
  createdAt: number;
  /** Absent only on older receipts. Never infer a network from the active settings. */
  network?: Network;
  read?: SigningRead;
  /** Present while the broadcast or dual-endpoint status check is actively running in this tab. */
  active?: Promise<SettlementOutcome>;
  /** A second sheet joining this exact in-memory decision must not clear a later receipt. */
  settled?: boolean;
  /** Last status message when undecided. */
  message?: string;
  /** True when this entry was successfully persisted to browser storage. */
  persisted?: boolean;
  /**
   * Held ONLY in memory (never written to browser storage) when the wallet returned a verified
   * signed transaction but persisting the pending lock failed before broadcast.
   */
  unsentSignedB64?: string;
}

export interface PendingStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface WebLockManager {
  request<T>(
    name: string,
    options: { mode?: "exclusive" | "shared"; ifAvailable?: boolean },
    callback: (lock: { name: string } | null) => Promise<T> | T,
  ): Promise<T>;
  query?: () => Promise<{ held?: ReadonlyArray<{ name?: string; mode?: string }> }>;
}

export type PendingStorageMode = "persistent" | "memoryFallback";

export type PendingLookup =
  | { status: "none"; storageMode: PendingStorageMode; settled?: SettlementTombstone }
  | { status: "found"; entry: PendingEntry; storageMode: PendingStorageMode }
  | { status: "corrupt"; reason: string; storageMode: PendingStorageMode };

export type PendingWriteResult =
  | { status: "persisted" }
  | { status: "memoryFallback" }
  | { status: "conflict"; existing: PendingEntry }
  | { status: "failed"; reason: string; corrupt?: boolean };

export type PreflightWriteResult =
  | { ok: true; mode: PendingStorageMode }
  | { ok: false; reason: string };

export type CrossTabLockResult<T> =
  | { status: "acquired"; value: T }
  | { status: "contended" }
  | { status: "storageError"; reason: string };

export interface PendingStoreOptions {
  /**
   * Browser storage backend. Omit to resolve `window.localStorage` lazily; pass `null` to simulate
   * unavailable storage (private mode), or pass a `PendingStorage` implementation in tests.
   */
  storage?: PendingStorage | null | (() => PendingStorage | null);
  /**
   * Web Locks backend. Omit to resolve `navigator.locks` lazily; pass `null` to force the
   * storage-based compare-and-set fallback, or pass a custom implementation in tests.
   */
  locks?: WebLockManager | null | (() => WebLockManager | null);
  now?: () => number;
  tombstoneTtlMs?: number;
  lockLeaseMs?: number;
  /** Settle delay (ms) before re-reading a storage CAS lock claim; defaults to 0 (microtask yield). */
  lockSettleMs?: number;
}

export function isExecutionAction(action: SheetAction): boolean {
  return action === "execute" || action === "approveAndExecute";
}

/** Storage key for signer-scoped pending records (`approve`, `reject`, `cancel`, and `approveAndExecute`). */
export function pendingStorageKey(multisig: Address, signer: Address): string {
  return `${PENDING_STORAGE_PREFIX}:${multisig}:${signer}`;
}

/** Storage key for proposal-scoped execution pending records (`execute` and `approveAndExecute`). */
export function pendingExecuteStorageKey(multisig: Address, index: U64): string {
  return `${PENDING_STORAGE_PREFIX}:execute:${multisig}:${index}`;
}

/** Storage key for signer-scoped settlement tombstones. */
export function pendingTombstoneStorageKey(multisig: Address, signer: Address): string {
  return `${PENDING_TOMBSTONE_PREFIX}:${multisig}:${signer}`;
}

/** Storage key for proposal-scoped execution settlement tombstones. */
export function pendingExecuteTombstoneStorageKey(multisig: Address, index: U64): string {
  return `${PENDING_TOMBSTONE_PREFIX}:execute:${multisig}:${index}`;
}

/** Canonical sorted cross-tab lock names for an action on `(multisig, index, signer)`. */
export function crossTabLockNames(
  multisig: Address,
  index: U64,
  action: SheetAction,
  signer: Address,
): string[] {
  if (action === "execute") {
    return [`${PENDING_LOCK_PREFIX}:execute:${multisig}:${index}`];
  }
  if (action === "approveAndExecute") {
    return [
      `${PENDING_LOCK_PREFIX}:approve:${multisig}:${index}:${signer}`,
      `${PENDING_LOCK_PREFIX}:execute:${multisig}:${index}`,
    ].sort();
  }
  return [`${PENDING_LOCK_PREFIX}:${action}:${multisig}:${index}:${signer}`];
}

/** Storage keys that affect `(multisig, index, action, signer)` for `storage` event listeners. */
export function watchedStorageKeys(
  multisig: Address,
  index: U64,
  action: SheetAction,
  signer: Address,
): Set<string> {
  const keys = new Set<string>([
    pendingStorageKey(multisig, signer),
    pendingTombstoneStorageKey(multisig, signer),
    ...crossTabLockNames(multisig, index, action, signer),
  ]);
  if (isExecutionAction(action)) {
    keys.add(pendingExecuteStorageKey(multisig, index));
    keys.add(pendingExecuteTombstoneStorageKey(multisig, index));
  }
  return keys;
}

export function actionsConflict(a: SheetAction, b: SheetAction): boolean {
  if (a === b) return true;
  if (a === "approveAndExecute" && (b === "approve" || b === "execute")) return true;
  if (b === "approveAndExecute" && (a === "approve" || a === "execute")) return true;
  return false;
}

/**
 * True when an existing pending entry blocks `(multisig, index, action, signer)`.
 * Execution actions conflict across all members on the same proposal; vote actions stay scoped by signer.
 */
export function entryConflicts(
  entry: Pick<PendingEntry, "multisig" | "index" | "action" | "signer">,
  multisig: Address,
  index: U64,
  action: SheetAction,
  signer: Address,
): boolean {
  if (entry.multisig !== multisig || entry.index !== index) return false;
  if (isExecutionAction(entry.action) && isExecutionAction(action)) return true;
  if (entry.signer !== signer) return false;
  return actionsConflict(entry.action, action);
}

function isValidSignature(sig: unknown): sig is Sig {
  if (typeof sig !== "string" || sig.length < 64 || sig.length > 96) return false;
  const bytes = decodeBase58(sig);
  return bytes !== null && bytes.length === 64 && bytes.some((b) => b !== 0);
}

function isSheetAction(value: unknown): value is SheetAction {
  return typeof value === "string" && (SHEET_ACTIONS as readonly string[]).includes(value);
}

function isSettlementDecisionKind(value: unknown): value is SettlementDecisionKind {
  return typeof value === "string" && (SETTLEMENT_DECISION_KINDS as readonly string[]).includes(value);
}

function errorText(e: unknown): string {
  const msg = errorMessage(e);
  return msg.length > 140 ? `${msg.slice(0, 137)}…` : msg;
}

export type ParseBucketResult =
  | { status: "ok"; records: PersistedPendingRecord[] }
  | { status: "corrupt"; reason: string };

export type ParseTombstoneBucketResult =
  | { status: "ok"; tombstones: SettlementTombstone[] }
  | { status: "corrupt"; reason: string };

type BucketScope =
  | { kind: "signer"; multisig: Address; signer: Address }
  | { kind: "execute"; multisig: Address; index: U64 };

function parseBucketInternal(raw: string | null, scope: BucketScope): ParseBucketResult {
  if (raw === null) return { status: "ok", records: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: "corrupt", reason: "Saved pending signing record is not valid JSON." };
  }
  if (!Array.isArray(parsed)) {
    return { status: "corrupt", reason: "Saved pending signing record list is malformed." };
  }
  const records: PersistedPendingRecord[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { status: "corrupt", reason: "Saved pending signing record entry is malformed." };
    }
    const r = item as Record<string, unknown>;
    if (r.v !== 1) {
      return { status: "corrupt", reason: "Saved pending signing record has an unsupported version." };
    }
    if (typeof r.multisig !== "string" || r.multisig !== scope.multisig || !isAddress(r.multisig)) {
      return { status: "corrupt", reason: "Saved pending signing record has an invalid squadron address." };
    }
    if (typeof r.signer !== "string" || !isAddress(r.signer)) {
      return { status: "corrupt", reason: "Saved pending signing record has an invalid member key." };
    }
    if (scope.kind === "signer" && r.signer !== scope.signer) {
      return { status: "corrupt", reason: "Saved pending signing record has an invalid member key." };
    }
    if (typeof r.index !== "string" || !/^\d+$/.test(r.index)) {
      return { status: "corrupt", reason: "Saved pending signing record has an invalid proposal index." };
    }
    if (scope.kind === "execute" && r.index !== scope.index) {
      return { status: "corrupt", reason: "Saved pending signing record has an invalid proposal index." };
    }
    if (!isSheetAction(r.action)) {
      return { status: "corrupt", reason: "Saved pending signing record has an invalid action." };
    }
    if (scope.kind === "execute" && !isExecutionAction(r.action)) {
      return { status: "corrupt", reason: "Saved pending execute record has a non-execution action." };
    }
    if (!isValidSignature(r.signature)) {
      return { status: "corrupt", reason: "Saved pending signing record has an invalid signature." };
    }
    if (typeof r.lastValidBlockHeight !== "number" || !Number.isSafeInteger(r.lastValidBlockHeight) || r.lastValidBlockHeight < 0) {
      return { status: "corrupt", reason: "Saved pending signing record has an invalid expiry block height." };
    }
    if (typeof r.createdAt !== "number" || !Number.isSafeInteger(r.createdAt) || r.createdAt < 0) {
      return { status: "corrupt", reason: "Saved pending signing record has an invalid creation timestamp." };
    }
    if (r.network !== undefined && r.network !== "devnet" && r.network !== "mainnet-beta") {
      return { status: "corrupt", reason: "Saved pending signing record has an invalid network." };
    }
    records.push({
      v: 1,
      ...(r.network ? { network: r.network } : {}),
      multisig: r.multisig,
      index: r.index,
      action: r.action,
      signer: r.signer,
      signature: r.signature,
      lastValidBlockHeight: r.lastValidBlockHeight,
      createdAt: r.createdAt,
    });
  }
  return { status: "ok", records };
}

/**
 * Strictly parses a stored pending-record bucket for `(expectedMultisig, expectedSigner)`.
 * Any malformed JSON, unexpected shape, missing/invalid field, or mismatched scope returns
 * `{ status: "corrupt" }` so the caller blocks rather than silently unlocking.
 */
export function parsePendingBucket(
  raw: string | null,
  expectedMultisig: Address,
  expectedSigner: Address,
): ParseBucketResult {
  return parseBucketInternal(raw, { kind: "signer", multisig: expectedMultisig, signer: expectedSigner });
}

/** Strictly parses a stored proposal-scoped execution pending-record bucket. */
export function parseExecuteBucket(
  raw: string | null,
  expectedMultisig: Address,
  expectedIndex: U64,
): ParseBucketResult {
  return parseBucketInternal(raw, { kind: "execute", multisig: expectedMultisig, index: expectedIndex });
}

/** Strictly parses a stored settlement-tombstone bucket. */
export function parseTombstoneBucket(raw: string | null, scope: BucketScope): ParseTombstoneBucketResult {
  if (raw === null) return { status: "ok", tombstones: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: "corrupt", reason: "Saved settlement record is not valid JSON." };
  }
  if (!Array.isArray(parsed)) {
    return { status: "corrupt", reason: "Saved settlement record list is malformed." };
  }
  const tombstones: SettlementTombstone[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { status: "corrupt", reason: "Saved settlement record entry is malformed." };
    }
    const r = item as Record<string, unknown>;
    if (r.v !== 1) return { status: "corrupt", reason: "Saved settlement record has an unsupported version." };
    if (typeof r.multisig !== "string" || r.multisig !== scope.multisig || !isAddress(r.multisig)) {
      return { status: "corrupt", reason: "Saved settlement record has an invalid squadron address." };
    }
    if (typeof r.signer !== "string" || !isAddress(r.signer)) {
      return { status: "corrupt", reason: "Saved settlement record has an invalid member key." };
    }
    if (scope.kind === "signer" && r.signer !== scope.signer) {
      return { status: "corrupt", reason: "Saved settlement record has an invalid member key." };
    }
    if (typeof r.index !== "string" || !/^\d+$/.test(r.index)) {
      return { status: "corrupt", reason: "Saved settlement record has an invalid proposal index." };
    }
    if (scope.kind === "execute" && r.index !== scope.index) {
      return { status: "corrupt", reason: "Saved settlement record has an invalid proposal index." };
    }
    if (!isSheetAction(r.action)) {
      return { status: "corrupt", reason: "Saved settlement record has an invalid action." };
    }
    if (scope.kind === "execute" && !isExecutionAction(r.action)) {
      return { status: "corrupt", reason: "Saved execute settlement record has a non-execution action." };
    }
    if (!isValidSignature(r.signature)) {
      return { status: "corrupt", reason: "Saved settlement record has an invalid signature." };
    }
    if (!isSettlementDecisionKind(r.outcome)) {
      return { status: "corrupt", reason: "Saved settlement record has an invalid outcome." };
    }
    if (typeof r.settledAt !== "number" || !Number.isSafeInteger(r.settledAt) || r.settledAt < 0) {
      return { status: "corrupt", reason: "Saved settlement record has an invalid timestamp." };
    }
    tombstones.push({
      v: 1,
      multisig: r.multisig,
      index: r.index,
      action: r.action,
      signer: r.signer,
      signature: r.signature,
      outcome: r.outcome,
      settledAt: r.settledAt,
    });
  }
  return { status: "ok", tombstones };
}

interface StorageLockClaim {
  v: 1;
  owner: string;
  acquiredAt: number;
  expiresAt: number;
}

function parseLockClaim(raw: string): StorageLockClaim | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const r = parsed as Record<string, unknown>;
  if (r.v !== 1) return null;
  if (typeof r.owner !== "string" || r.owner.length < 8 || r.owner.length > 128) return null;
  if (typeof r.acquiredAt !== "number" || !Number.isSafeInteger(r.acquiredAt) || r.acquiredAt < 0) return null;
  if (typeof r.expiresAt !== "number" || !Number.isSafeInteger(r.expiresAt) || r.expiresAt < r.acquiredAt) return null;
  return { v: 1, owner: r.owner, acquiredAt: r.acquiredAt, expiresAt: r.expiresAt };
}

let ownerSeq = 0;

function randomOwnerId(): string {
  const bytes = new Uint8Array(16);
  const cryptoObj = (globalThis as { crypto?: { getRandomValues?: (arr: Uint8Array) => Uint8Array } }).crypto;
  if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
    cryptoObj.getRandomValues(bytes);
    let hex = "";
    for (const b of bytes) hex += b.toString(16).padStart(2, "0");
    return hex;
  }
  ownerSeq += 1;
  return `${Date.now().toString(16)}-${ownerSeq.toString(16)}-${Math.random().toString(16).slice(2)}`;
}

function toPersisted(entry: PendingEntry): PersistedPendingRecord {
  return {
    v: 1,
    multisig: entry.multisig,
    index: entry.index,
    action: entry.action,
    signer: entry.signer,
    signature: entry.signature,
    lastValidBlockHeight: entry.lastValidBlockHeight,
    createdAt: entry.createdAt,
    ...(entry.network ? { network: entry.network } : {}),
  };
}

function resolveBrowserStorage(): PendingStorage | null {
  try {
    if (typeof window === "undefined") return null;
    const s = window.localStorage;
    if (!s || typeof s.getItem !== "function" || typeof s.setItem !== "function" || typeof s.removeItem !== "function") {
      return null;
    }
    return s;
  } catch {
    return null;
  }
}

function resolveWebLocks(): WebLockManager | null {
  try {
    const nav = (globalThis as { navigator?: { locks?: unknown } }).navigator;
    const locks = nav?.locks as Partial<WebLockManager> | undefined;
    if (locks && typeof locks.request === "function") {
      return locks as WebLockManager;
    }
    return null;
  } catch {
    return null;
  }
}

interface TargetBucket {
  pendingKey: string;
  tombstoneKey: string;
  scope: BucketScope;
}

function targetsForEntry(entry: Pick<PendingEntry, "multisig" | "index" | "action" | "signer">): TargetBucket[] {
  const signerTarget: TargetBucket = {
    pendingKey: pendingStorageKey(entry.multisig, entry.signer),
    tombstoneKey: pendingTombstoneStorageKey(entry.multisig, entry.signer),
    scope: { kind: "signer", multisig: entry.multisig, signer: entry.signer },
  };
  const executeTarget: TargetBucket = {
    pendingKey: pendingExecuteStorageKey(entry.multisig, entry.index),
    tombstoneKey: pendingExecuteTombstoneStorageKey(entry.multisig, entry.index),
    scope: { kind: "execute", multisig: entry.multisig, index: entry.index },
  };
  if (entry.action === "execute") return [executeTarget];
  if (entry.action === "approveAndExecute") return [signerTarget, executeTarget];
  return [signerTarget];
}

function targetsForLookup(multisig: Address, index: U64, action: SheetAction, signer: Address): TargetBucket[] {
  const signerTarget: TargetBucket = {
    pendingKey: pendingStorageKey(multisig, signer),
    tombstoneKey: pendingTombstoneStorageKey(multisig, signer),
    scope: { kind: "signer", multisig, signer },
  };
  const executeTarget: TargetBucket = {
    pendingKey: pendingExecuteStorageKey(multisig, index),
    tombstoneKey: pendingExecuteTombstoneStorageKey(multisig, index),
    scope: { kind: "execute", multisig, index },
  };
  // Check proposal-scoped execute bucket first for execution actions so cross-member executes are caught.
  if (action === "execute") return [executeTarget];
  if (action === "approveAndExecute") return [executeTarget, signerTarget];
  return [signerTarget];
}

function sameEntryIdentity(
  a: Pick<PendingEntry, "multisig" | "index" | "action" | "signer" | "signature">,
  b: Pick<PendingEntry, "multisig" | "index" | "action" | "signer" | "signature">,
): boolean {
  return (
    a.multisig === b.multisig &&
    a.index === b.index &&
    a.action === b.action &&
    a.signer === b.signer &&
    a.signature === b.signature
  );
}

export function sameSavedReceipt(a: PendingEntry, b: PendingEntry): boolean {
  return sameEntryIdentity(a, b) && a.network === b.network &&
    a.lastValidBlockHeight === b.lastValidBlockHeight && a.createdAt === b.createdAt;
}

/**
 * Durable record of verified signed transactions whose final status has not yet been decided
 * by both endpoints, plus settlement tombstones and exclusive cross-tab locks.
 */
export class PendingStore {
  readonly #memory: PendingEntry[] = [];
  readonly #memoryLocks = new Set<string>();
  readonly #resolveStorage: () => PendingStorage | null;
  readonly #resolveLocks: () => WebLockManager | null;
  readonly #now: () => number;
  readonly #tombstoneTtlMs: number;
  readonly #lockLeaseMs: number;
  readonly #lockSettleMs: number;
  #capability: "unknown" | "persistent" | "unavailable" = "unknown";

  constructor(options: PendingStoreOptions = {}) {
    if (options.storage === undefined) {
      this.#resolveStorage = resolveBrowserStorage;
    } else if (typeof options.storage === "function") {
      this.#resolveStorage = options.storage;
    } else {
      const fixed = options.storage;
      this.#resolveStorage = () => fixed;
    }

    if (options.locks === undefined) {
      this.#resolveLocks = resolveWebLocks;
    } else if (typeof options.locks === "function") {
      this.#resolveLocks = options.locks;
    } else {
      const fixedLocks = options.locks;
      this.#resolveLocks = () => fixedLocks;
    }

    this.#now = options.now ?? Date.now;
    this.#tombstoneTtlMs = options.tombstoneTtlMs ?? DEFAULT_TOMBSTONE_TTL_MS;
    this.#lockLeaseMs = options.lockLeaseMs ?? DEFAULT_LOCK_LEASE_MS;
    this.#lockSettleMs = options.lockSettleMs ?? 0;
  }

  #getStorage(): PendingStorage | null {
    try {
      return this.#resolveStorage();
    } catch {
      return null;
    }
  }

  #getWebLocks(): WebLockManager | null {
    try {
      return this.#resolveLocks();
    } catch {
      return null;
    }
  }

  #probeInitialCapability(s: PendingStorage): boolean {
    if (this.#capability === "persistent") return true;
    if (this.#capability === "unavailable") return false;
    try {
      s.setItem(PENDING_STORAGE_PROBE_KEY, "1");
      s.removeItem(PENDING_STORAGE_PROBE_KEY);
      this.#capability = "persistent";
      return true;
    } catch {
      this.#capability = "unavailable";
      return false;
    }
  }

  storageMode(opts?: { memoryOnlyOptIn?: boolean }): PendingStorageMode {
    if (opts?.memoryOnlyOptIn) return "memoryFallback";
    // An unsettled entry that was explicitly broadcast in memory-only mode keeps the notice visible.
    if (this.#memory.some((e) => e.persisted === false && !e.unsentSignedB64)) return "memoryFallback";
    const s = this.#getStorage();
    if (!s) {
      this.#capability = "unavailable";
      return "memoryFallback";
    }
    return this.#probeInitialCapability(s) ? "persistent" : "memoryFallback";
  }

  /**
   * Pre-write verification before opening the wallet when persistent storage is expected.
   * Writes and verifies a record-sized payload under the pending prefix and removes it.
   */
  preflightWrite(action: SheetAction, opts?: { memoryOnlyOptIn?: boolean }): PreflightWriteResult {
    if (this.storageMode(opts) === "memoryFallback") {
      return { ok: true, mode: "memoryFallback" };
    }
    const s = this.#getStorage();
    if (!s) {
      return { ok: false, reason: "Browser storage is no longer accessible." };
    }
    const payloadSize = isExecutionAction(action) ? 700 : 360;
    const probePayload = "x".repeat(payloadSize);
    try {
      s.setItem(PENDING_PREWRITE_PROBE_KEY, probePayload);
      const readBack = s.getItem(PENDING_PREWRITE_PROBE_KEY);
      if (readBack !== probePayload) {
        return { ok: false, reason: "Browser storage did not retain the pre-write check." };
      }
      return { ok: true, mode: "persistent" };
    } catch (e) {
      return { ok: false, reason: errorText(e) };
    } finally {
      try {
        s.removeItem(PENDING_PREWRITE_PROBE_KEY);
      } catch {
        // Ignore cleanup failures after probe.
      }
    }
  }

  #findMemoryIndex(multisig: Address, index: U64, action: SheetAction, signer: Address): number {
    return this.#memory.findIndex((e) => entryConflicts(e, multisig, index, action, signer));
  }

  #upsertMemory(entry: PendingEntry): void {
    const idx = this.#memory.findIndex(
      (e) =>
        e.multisig === entry.multisig &&
        e.index === entry.index &&
        e.signer === entry.signer &&
        e.action === entry.action,
    );
    if (idx >= 0) this.#memory[idx] = entry;
    else this.#memory.push(entry);
  }

  #removeFromMemory(entry: Pick<PendingEntry, "multisig" | "index" | "action" | "signer" | "signature">): void {
    for (let i = this.#memory.length - 1; i >= 0; i--) {
      if (sameEntryIdentity(this.#memory[i]!, entry)) {
        this.#memory.splice(i, 1);
      }
    }
  }

  #findMatchingTombstone(
    s: PendingStorage,
    entry: PendingEntry,
    nowMs: number,
  ): SettlementTombstone | null {
    const targets = targetsForEntry(entry);
    for (const target of targets) {
      let raw: string | null;
      try {
        raw = s.getItem(target.tombstoneKey);
      } catch {
        continue;
      }
      if (raw === null) continue;
      const parsed = parseTombstoneBucket(raw, target.scope);
      if (parsed.status === "corrupt") continue;
      const fresh = parsed.tombstones.filter((ts) => nowMs - ts.settledAt < this.#tombstoneTtlMs);
      if (fresh.length !== parsed.tombstones.length) {
        this.#writeTombstonesBestEffort(s, target.tombstoneKey, fresh);
      }
      const match = fresh.find((ts) => sameEntryIdentity(ts, entry));
      if (match) return match;
    }
    return null;
  }

  #pruneTombstonesBestEffort(s: PendingStorage, targets: readonly TargetBucket[], nowMs: number): void {
    for (const target of targets) {
      let raw: string | null;
      try {
        raw = s.getItem(target.tombstoneKey);
      } catch {
        continue;
      }
      if (raw === null) continue;
      const parsed = parseTombstoneBucket(raw, target.scope);
      if (parsed.status === "corrupt") continue;
      const fresh = parsed.tombstones.filter((ts) => nowMs - ts.settledAt < this.#tombstoneTtlMs);
      if (fresh.length !== parsed.tombstones.length) {
        this.#writeTombstonesBestEffort(s, target.tombstoneKey, fresh);
      }
    }
  }

  #writeTombstonesBestEffort(s: PendingStorage, key: string, tombstones: SettlementTombstone[]): void {
    try {
      if (tombstones.length === 0) s.removeItem(key);
      else s.setItem(key, JSON.stringify(tombstones));
    } catch {
      // Best-effort pruning; ignore write failures.
    }
  }

  #persistToBuckets(
    s: PendingStorage,
    entry: PendingEntry,
  ): { ok: true } | { ok: false; reason: string; corrupt?: boolean; conflict?: PersistedPendingRecord } {
    const targets = targetsForEntry(entry);
    const prepared: { key: string; prevRaw: string | null; nextRaw: string }[] = [];

    for (const target of targets) {
      let raw: string | null;
      try {
        raw = s.getItem(target.pendingKey);
      } catch (e) {
        return { ok: false, reason: errorText(e) };
      }
      const parsed = parseBucketInternal(raw, target.scope);
      if (parsed.status === "corrupt") {
        // Never overwrite an unreadable record in browser storage.
        return { ok: false, reason: parsed.reason, corrupt: true };
      }
      const existing = parsed.records.find(
        (r) => entryConflicts(r, entry.multisig, entry.index, entry.action, entry.signer) && !sameEntryIdentity(r, entry),
      );
      if (existing) {
        return { ok: false, reason: "Another pending signature is already saved for this proposal.", conflict: existing };
      }
      const next = parsed.records.filter((r) => !sameEntryIdentity(r, entry));
      next.push(toPersisted(entry));
      prepared.push({ key: target.pendingKey, prevRaw: raw, nextRaw: JSON.stringify(next) });
    }

    const written: { key: string; prevRaw: string | null }[] = [];
    try {
      for (const item of prepared) {
        s.setItem(item.key, item.nextRaw);
        written.push({ key: item.key, prevRaw: item.prevRaw });
      }
      return { ok: true };
    } catch (e) {
      // Roll back any earlier bucket written in a multi-bucket operation (approveAndExecute).
      for (let i = written.length - 1; i >= 0; i--) {
        const w = written[i]!;
        try {
          if (w.prevRaw === null) s.removeItem(w.key);
          else s.setItem(w.key, w.prevRaw);
        } catch {
          // Best-effort rollback.
        }
      }
      return { ok: false, reason: errorText(e) };
    }
  }

  lookup(
    multisig: Address,
    index: U64,
    action: SheetAction,
    signer: Address,
    nowMs?: number,
  ): PendingLookup {
    const t = nowMs ?? this.#now();
    const memIdx = this.#findMemoryIndex(multisig, index, action, signer);
    const memHit = memIdx >= 0 ? this.#memory[memIdx] : undefined;

    const s = this.#getStorage();
    if (!s) {
      this.#capability = "unavailable";
      return memHit
        ? { status: "found", entry: memHit, storageMode: "memoryFallback" }
        : { status: "none", storageMode: "memoryFallback" };
    }

    const targets = targetsForLookup(multisig, index, action, signer);
    let diskHit: PersistedPendingRecord | undefined;

    for (const target of targets) {
      let raw: string | null;
      try {
        raw = s.getItem(target.pendingKey);
      } catch {
        this.#capability = "unavailable";
        return memHit
          ? { status: "found", entry: memHit, storageMode: "memoryFallback" }
          : { status: "none", storageMode: "memoryFallback" };
      }
      const parsed = parseBucketInternal(raw, target.scope);
      if (parsed.status === "corrupt") {
        return { status: "corrupt", reason: parsed.reason, storageMode: this.storageMode() };
      }
      const hit = parsed.records.find((r) => entryConflicts(r, multisig, index, action, signer));
      if (hit && diskHit && sameEntryIdentity(hit, diskHit) && hit.network !== diskHit.network) {
        return { status: "corrupt", reason: "The saved copies disagree on the network.", storageMode: this.storageMode() };
      }
      diskHit ??= hit;
    }

    const storageMode = this.storageMode();

    if (diskHit) {
      if (memHit && sameEntryIdentity(memHit, diskHit)) {
        if (memHit.network !== diskHit.network || memHit.lastValidBlockHeight !== diskHit.lastValidBlockHeight ||
            memHit.createdAt !== diskHit.createdAt) {
          return { status: "corrupt", reason: "The saved network or receipt details changed.", storageMode };
        }
        memHit.persisted = true;
        return { status: "found", entry: memHit, storageMode };
      }
      if (memHit?.unsentSignedB64) {
        // Another tab already persisted a conflicting pending transaction; discard our unsent copy.
        this.#memory.splice(memIdx, 1);
      }
      const hydrated: PendingEntry = {
        multisig: diskHit.multisig,
        index: diskHit.index,
        action: diskHit.action,
        signer: diskHit.signer,
        signature: diskHit.signature,
        lastValidBlockHeight: diskHit.lastValidBlockHeight,
        createdAt: diskHit.createdAt,
        ...(diskHit.network ? { network: diskHit.network } : {}),
        persisted: true,
      };
      this.#upsertMemory(hydrated);
      return { status: "found", entry: hydrated, storageMode };
    }

    if (memHit) {
      if (memHit.unsentSignedB64) {
        return { status: "found", entry: memHit, storageMode };
      }
      if (!memHit.active) {
        // Only drop the local mirror when browser storage holds an explicit settlement tombstone
        // for this exact signature. Absence without a tombstone keeps the lock and re-checks both endpoints.
        const tombstone = this.#findMatchingTombstone(s, memHit, t);
        if (tombstone) {
          this.#memory.splice(memIdx, 1);
          return { status: "none", storageMode: this.storageMode(), settled: tombstone };
        }
        // Unexplained disappearance of a previously persisted entry: keep the in-memory lock and
        // restore it to storage best-effort so reload protection is recovered too.
        if (memHit.persisted === true && this.#capability === "persistent") {
          const restored = this.#persistToBuckets(s, memHit);
          if (!restored.ok) memHit.persisted = false;
        }
      }
      return { status: "found", entry: memHit, storageMode: this.storageMode() };
    }

    this.#pruneTombstonesBestEffort(s, targets, t);
    return { status: "none", storageMode };
  }

  find(multisig: Address, index: U64, action: SheetAction, signer: Address, nowMs?: number): PendingEntry | undefined {
    const res = this.lookup(multisig, index, action, signer, nowMs);
    return res.status === "found" ? res.entry : undefined;
  }

  /**
   * Records a verified pending transaction.
   * - When `allowMemoryOnly` is false and persistent storage is expected, a write failure keeps the
   *   entry in memory (never claiming `persisted`) and returns `{ status: "failed", reason }` so the
   *   caller can block broadcast rather than silently downgrading to an in-memory lock.
   * - When `allowMemoryOnly` is true (private mode already shown to the user, or explicit opt-in),
   *   records the entry in memory and returns `{ status: "memoryFallback" }`.
   */
  set(entry: PendingEntry, opts?: { allowMemoryOnly?: boolean }): PendingWriteResult {
    this.#upsertMemory(entry);
    const allowMemoryOnly = opts?.allowMemoryOnly ?? false;
    const s = this.#getStorage();
    if (!s) {
      entry.persisted = false;
      this.#capability = "unavailable";
      return allowMemoryOnly
        ? { status: "memoryFallback" }
        : { status: "failed", reason: "Browser storage is unavailable." };
    }
    if (allowMemoryOnly && this.#capability === "unavailable") {
      entry.persisted = false;
      return { status: "memoryFallback" };
    }
    const persisted = this.#persistToBuckets(s, entry);
    if (persisted.ok) {
      entry.persisted = true;
      entry.unsentSignedB64 = undefined;
      this.#capability = "persistent";
      return { status: "persisted" };
    }
    if (persisted.conflict) {
      this.#removeFromMemory(entry);
      const hydrated: PendingEntry = {
        multisig: persisted.conflict.multisig,
        index: persisted.conflict.index,
        action: persisted.conflict.action,
        signer: persisted.conflict.signer,
        signature: persisted.conflict.signature,
        lastValidBlockHeight: persisted.conflict.lastValidBlockHeight,
        createdAt: persisted.conflict.createdAt,
        ...(persisted.conflict.network ? { network: persisted.conflict.network } : {}),
        persisted: true,
      };
      this.#upsertMemory(hydrated);
      return { status: "conflict", existing: hydrated };
    }
    entry.persisted = false;
    if (allowMemoryOnly && !persisted.corrupt) {
      return { status: "memoryFallback" };
    }
    return { status: "failed", reason: persisted.reason, corrupt: persisted.corrupt };
  }

  /** Discards an unpersisted, unsent signed entry from memory (e.g., if chain already settled it). */
  discardUnsent(entry: Pick<PendingEntry, "multisig" | "index" | "action" | "signer" | "signature">): void {
    for (let i = this.#memory.length - 1; i >= 0; i--) {
      const cur = this.#memory[i]!;
      if (sameEntryIdentity(cur, entry) && cur.unsentSignedB64 !== undefined) {
        this.#memory.splice(i, 1);
      }
    }
  }

  /** Confirm the exact receipt again on both sides of a status check. Older tabs
   * can keep just one copy of a combined vote and execution. Never retire a
   * replacement, a changed height or a different network under the same key. */
  matchesReceipt(entry: PendingEntry): boolean {
    return this.#memory.includes(entry) && this.#storedMatches(entry);
  }

  #storedMatches(entry: PendingEntry): boolean {
    const storage = this.#getStorage();
    if (!storage) return !entry.persisted;
    try {
      let found = false;
      for (const target of targetsForEntry(entry)) {
        const parsed = parseBucketInternal(storage.getItem(target.pendingKey), target.scope);
        if (parsed.status === "corrupt") return false;
        for (const record of parsed.records) {
          if (!entryConflicts(record, entry.multisig, entry.index, entry.action, entry.signer)) continue;
          if (!sameSavedReceipt(record, entry)) return false;
          found = true;
        }
      }
      return found || !entry.persisted;
    } catch { return false; }
  }

  /** Discovery must never call lookup(), which can repair storage or hydrate a signing session. */
  savedItem(key: string): string | null {
    if (!key.startsWith(PENDING_STORAGE_PREFIX + ":") && !key.startsWith(PENDING_TOMBSTONE_PREFIX + ":")) {
      throw new Error("Unknown receipt key");
    }
    const storage = this.#getStorage();
    if (!storage) throw new Error("Storage unavailable");
    return storage.getItem(key);
  }

  /** An active sheet, unsent transaction or replaced receipt always owns its own decision. */
  canRecover(record: PersistedPendingRecord): boolean {
    return this.#memory.every(entry =>
      !entryConflicts(entry, record.multisig, record.index, record.action, record.signer) ||
      (!!entry.persisted && !entry.active && !entry.settled && entry.unsentSignedB64 === undefined && sameSavedReceipt(entry, record)));
  }

  /** Call under the existing action lock after both providers agree on a saved receipt. */
  retireRecovered(record: PersistedPendingRecord, outcome: "confirmed" | "failed" | "expired"): boolean {
    const storage = this.#getStorage();
    if (!storage || !this.canRecover(record) || !this.#storedMatches({ ...record, persisted: true })) return false;
    this.#clear(record, outcome, this.#now(), record);
    try {
      return targetsForEntry(record).every(target => {
        const remaining = parseBucketInternal(storage.getItem(target.pendingKey), target.scope);
        return remaining.status === "ok" && !remaining.records.some(r => sameEntryIdentity(r, record));
      });
    } catch { return false; }
  }

  /**
   * Clears a decided pending entry after writing an explicit settlement tombstone.
   * Writes the tombstone BEFORE removing the pending key so no window exists where the pending key
   * is absent without a tombstone.
   */
  clear(
    entry: Pick<PendingEntry, "multisig" | "index" | "action" | "signer" | "signature">,
    outcome: SettlementDecisionKind = "confirmed",
    nowMs?: number,
  ): void {
    this.#clear(entry, outcome, nowMs ?? this.#now());
  }

  #clear(
    entry: Pick<PendingEntry, "multisig" | "index" | "action" | "signer" | "signature">,
    outcome: SettlementDecisionKind,
    t: number,
    recovered?: PersistedPendingRecord,
  ): void {
    this.#removeFromMemory(entry);
    const s = this.#getStorage();
    if (!s) return;

    const tombstone: SettlementTombstone = {
      v: 1,
      multisig: entry.multisig,
      index: entry.index,
      action: entry.action,
      signer: entry.signer,
      signature: entry.signature,
      outcome,
      settledAt: t,
    };

    const writeTombstone = (target: TargetBucket): boolean => {
      try {
        const raw = s.getItem(target.tombstoneKey);
        const parsed = parseTombstoneBucket(raw, target.scope);
        if (parsed.status === "corrupt") return true;
        const fresh = parsed.tombstones.filter(
          (ts) => t - ts.settledAt < this.#tombstoneTtlMs && !sameEntryIdentity(ts, entry),
        );
        fresh.push(tombstone);
        const bounded = fresh.length > MAX_TOMBSTONES_PER_BUCKET
          ? fresh.slice(fresh.length - MAX_TOMBSTONES_PER_BUCKET)
          : fresh;
        s.setItem(target.tombstoneKey, JSON.stringify(bounded));
        return true;
      } catch {
        return false;
      }
    };

    const removePending = (target: TargetBucket): void => {
      try {
        const raw = s.getItem(target.pendingKey);
        if (raw === null) return;
        const parsed = parseBucketInternal(raw, target.scope);
        if (parsed.status === "corrupt") return;
        if (recovered && !parsed.records.some(r => sameSavedReceipt(r, recovered))) return;
        const remaining = parsed.records.filter((r) => !(recovered ? sameSavedReceipt(r, recovered) : sameEntryIdentity(r, entry)));
        if (remaining.length === 0) s.removeItem(target.pendingKey);
        else s.setItem(target.pendingKey, JSON.stringify(remaining));
      } catch {
        // Ignore storage errors on cleanup.
      }
    };

    for (const target of targetsForEntry(entry)) {
      const wroteFirst = writeTombstone(target);
      removePending(target);
      if (!wroteFirst) {
        // Removing the pending record may have freed quota space; retry writing the tombstone once.
        writeTombstone(target);
      }
    }
  }

  /** Read-only check whether another tab currently holds the exclusive signing lock. */
  async isLockedElsewhere(
    multisig: Address,
    index: U64,
    action: SheetAction,
    signer: Address,
    nowMs?: number,
  ): Promise<boolean> {
    const names = crossTabLockNames(multisig, index, action, signer);
    if (names.some((n) => this.#memoryLocks.has(n))) return true;

    const locks = this.#getWebLocks();
    if (locks) {
      if (typeof locks.query === "function") {
        try {
          const snapshot = await locks.query();
          const set = new Set(names);
          if (snapshot.held?.some((h) => h.name !== undefined && set.has(h.name))) {
            return true;
          }
          return false;
        } catch {
          // Fall through to storage lock inspection.
        }
      } else {
        try {
          for (const name of names) {
            const busy = await locks.request(name, { mode: "exclusive", ifAvailable: true }, (lock) => lock === null);
            if (busy) return true;
          }
          return false;
        } catch {
          // Fall through to storage lock inspection.
        }
      }
    }

    const s = this.#getStorage();
    if (!s) return false;
    const t = nowMs ?? this.#now();
    for (const name of names) {
      try {
        const raw = s.getItem(name);
        if (raw === null) continue;
        const claim = parseLockClaim(raw);
        if (!claim || claim.expiresAt > t) return true;
      } catch {
        // Storage unreadable; cannot assert cross-tab lock.
      }
    }
    return false;
  }

  /**
   * Acquires exclusive cross-tab lock(s) for `(multisig, index, action, signer)` non-blockingly and
   * holds them across `fn`. Uses the Web Locks API where available and falls back to a storage-based
   * compare-and-set lock with a random owner id and re-read after write.
   */
  async withCrossTabLock<T>(
    multisig: Address,
    index: U64,
    action: SheetAction,
    signer: Address,
    opts: { allowMemoryOnly?: boolean; nowMs?: number },
    fn: (stillOwned: () => boolean) => Promise<T>,
  ): Promise<CrossTabLockResult<T>> {
    const names = crossTabLockNames(multisig, index, action, signer);
    const locks = this.#getWebLocks();

    if (locks) {
      let entered = false;
      try {
        const acquireNext = (idx: number): Promise<CrossTabLockResult<T>> => {
          if (idx >= names.length) {
            entered = true;
            return fn(() => true).then((value) => ({ status: "acquired" as const, value }));
          }
          return locks.request(names[idx]!, { mode: "exclusive", ifAvailable: true }, async (lock) => {
            if (!lock) return { status: "contended" as const };
            return acquireNext(idx + 1);
          });
        };
        return await acquireNext(0);
      } catch (e) {
        // Propagate errors thrown by `fn`; only fall back to storage CAS if `locks.request` itself failed.
        if (entered) throw e;
      }
    }

    const allowMemoryOnly = opts.allowMemoryOnly ?? false;
    const s = this.#getStorage();
    if (!s || (allowMemoryOnly && this.#capability === "unavailable")) {
      return this.#runWithMemoryLocks(names, fn);
    }

    return this.#runWithStorageCasLocks(s, names, opts.nowMs ?? this.#now(), allowMemoryOnly, fn);
  }

  async #runWithMemoryLocks<T>(
    names: readonly string[],
    fn: (stillOwned: () => boolean) => Promise<T>,
  ): Promise<CrossTabLockResult<T>> {
    if (names.some((n) => this.#memoryLocks.has(n))) {
      return { status: "contended" };
    }
    for (const n of names) this.#memoryLocks.add(n);
    try {
      const value = await fn(() => true);
      return { status: "acquired", value };
    } finally {
      for (const n of names) this.#memoryLocks.delete(n);
    }
  }

  async #runWithStorageCasLocks<T>(
    s: PendingStorage,
    names: readonly string[],
    nowMs: number,
    allowMemoryOnly: boolean,
    fn: (stillOwned: () => boolean) => Promise<T>,
  ): Promise<CrossTabLockResult<T>> {
    const owner = randomOwnerId();
    const acquired: string[] = [];

    const ownsKey = (key: string): boolean => {
      try {
        const raw = s.getItem(key);
        if (raw === null) return false;
        const claim = parseLockClaim(raw);
        return claim !== null && claim.owner === owner;
      } catch {
        return false;
      }
    };

    const releaseOwned = (): void => {
      for (let i = acquired.length - 1; i >= 0; i--) {
        const key = acquired[i]!;
        if (ownsKey(key)) {
          try {
            s.removeItem(key);
          } catch {
            // Ignore cleanup failure.
          }
        }
      }
    };

    for (const key of names) {
      let existingRaw: string | null;
      try {
        existingRaw = s.getItem(key);
      } catch (e) {
        releaseOwned();
        if (allowMemoryOnly) return this.#runWithMemoryLocks(names, fn);
        return { status: "storageError", reason: errorText(e) };
      }

      if (existingRaw !== null) {
        const existing = parseLockClaim(existingRaw);
        if (!existing || (existing.expiresAt > nowMs && existing.owner !== owner)) {
          releaseOwned();
          return { status: "contended" };
        }
      }

      const claim: StorageLockClaim = {
        v: 1,
        owner,
        acquiredAt: nowMs,
        expiresAt: nowMs + this.#lockLeaseMs,
      };
      try {
        s.setItem(key, JSON.stringify(claim));
      } catch (e) {
        releaseOwned();
        if (allowMemoryOnly) return this.#runWithMemoryLocks(names, fn);
        return { status: "storageError", reason: errorText(e) };
      }

      // Immediate re-read verify after write.
      if (!ownsKey(key)) {
        releaseOwned();
        return { status: "contended" };
      }
      acquired.push(key);
    }

    // Yield a turn (or settle window) and re-read all acquired keys to detect simultaneous CAS races.
    if (this.#lockSettleMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.#lockSettleMs));
    } else {
      await Promise.resolve();
    }

    const stillOwned = (): boolean => acquired.every((key) => ownsKey(key));
    if (!stillOwned()) {
      releaseOwned();
      return { status: "contended" };
    }

    // Renew lease while held so long hardware-wallet confirmations do not expire the claim.
    const renewMs = Math.max(1000, Math.floor(this.#lockLeaseMs / 3));
    const heartbeat = setInterval(() => {
      const t = this.#now();
      for (const key of acquired) {
        if (!ownsKey(key)) continue;
        try {
          const next: StorageLockClaim = { v: 1, owner, acquiredAt: nowMs, expiresAt: t + this.#lockLeaseMs };
          s.setItem(key, JSON.stringify(next));
        } catch {
          // Keep running; ownership will be re-checked before wallet open.
        }
      }
    }, renewMs);
    (heartbeat as { unref?: () => void }).unref?.();

    try {
      const value = await fn(stillOwned);
      return { status: "acquired", value };
    } finally {
      clearInterval(heartbeat);
      releaseOwned();
    }
  }

  clearAll(): void {
    this.#memory.length = 0;
    this.#memoryLocks.clear();
  }
}

export const defaultPendingStore = new PendingStore();
