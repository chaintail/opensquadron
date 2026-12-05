/**
 * Durable pending-submission lock for S11 signing.
 *
 * Persists verified signed-transaction metadata (squadron, proposal index, action, member key,
 * signature, last valid block height, created time — never anything secret) in browser storage
 * scoped by squadron and member key. Survives page reloads and coordinates across tabs.
 *
 * - An unreadable or corrupt stored record blocks with a distinct `corrupt` lookup result and is
 *   never overwritten or silently unlocked.
 * - When browser storage is unavailable (private mode, blocked storage, or quota exceeded), falls
 *   back to the in-memory lock and reports `storageMode: "memoryFallback"`.
 */
import type { Address, Sig, SignatureStatus, U64 } from "@opensquadron/contracts";
import { decodeBase58, isAddress } from "../../app/address.ts";
import { SHEET_ACTIONS } from "./engine.ts";
import type { SheetAction, SigningRead } from "./engine.ts";

export const PENDING_STORAGE_PREFIX = "opensquadron.sign.pending.v1";
const PENDING_STORAGE_PROBE_KEY = "opensquadron.sign.pending.probe";

export const STORAGE_UNAVAILABLE_NOTICE =
  "Browser storage is unavailable. Pending submission protection applies only until this page reloads.";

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
}

export interface PendingEntry {
  multisig: Address;
  index: U64;
  action: SheetAction;
  signer: Address;
  signature: Sig;
  lastValidBlockHeight: number;
  createdAt: number;
  read?: SigningRead;
  /** Present while the broadcast or dual-endpoint status check is actively running in this tab. */
  active?: Promise<SettlementOutcome>;
  /** Last status message when undecided. */
  message?: string;
  /** True when this entry was successfully persisted to browser storage. */
  persisted?: boolean;
}

export interface PendingStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type PendingStorageMode = "persistent" | "memoryFallback";

export type PendingLookup =
  | { status: "none"; storageMode: PendingStorageMode }
  | { status: "found"; entry: PendingEntry; storageMode: PendingStorageMode }
  | { status: "corrupt"; reason: string; storageMode: PendingStorageMode };

export interface PendingStoreOptions {
  /**
   * Browser storage backend. Omit to resolve `window.localStorage` lazily; pass `null` to simulate
   * unavailable storage (private mode), or pass a `PendingStorage` implementation in tests.
   */
  storage?: PendingStorage | null | (() => PendingStorage | null);
}

/** Storage key scoped by squadron (`multisig`) and member key (`signer`). */
export function pendingStorageKey(multisig: Address, signer: Address): string {
  return `${PENDING_STORAGE_PREFIX}:${multisig}:${signer}`;
}

export function actionsConflict(a: SheetAction, b: SheetAction): boolean {
  if (a === b) return true;
  if (a === "approveAndExecute" && (b === "approve" || b === "execute")) return true;
  if (b === "approveAndExecute" && (a === "approve" || a === "execute")) return true;
  return false;
}

function isValidSignature(sig: unknown): sig is Sig {
  if (typeof sig !== "string" || sig.length < 64 || sig.length > 96) return false;
  const bytes = decodeBase58(sig);
  return bytes !== null && bytes.length === 64 && bytes.some((b) => b !== 0);
}

function isSheetAction(value: unknown): value is SheetAction {
  return typeof value === "string" && (SHEET_ACTIONS as readonly string[]).includes(value);
}

export type ParseBucketResult =
  | { status: "ok"; records: PersistedPendingRecord[] }
  | { status: "corrupt"; reason: string };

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
    if (typeof r.multisig !== "string" || r.multisig !== expectedMultisig || !isAddress(r.multisig)) {
      return { status: "corrupt", reason: "Saved pending signing record has an invalid squadron address." };
    }
    if (typeof r.signer !== "string" || r.signer !== expectedSigner || !isAddress(r.signer)) {
      return { status: "corrupt", reason: "Saved pending signing record has an invalid member key." };
    }
    if (typeof r.index !== "string" || !/^\d+$/.test(r.index)) {
      return { status: "corrupt", reason: "Saved pending signing record has an invalid proposal index." };
    }
    if (!isSheetAction(r.action)) {
      return { status: "corrupt", reason: "Saved pending signing record has an invalid action." };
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
    records.push({
      v: 1,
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

/**
 * Durable record of verified signed transactions whose final status has not yet been decided
 * by both endpoints. Persists non-secret metadata in browser storage scoped by `(multisig, signer)`
 * and falls back to an in-memory lock when browser storage is unavailable.
 */
export class PendingStore {
  readonly #memory: PendingEntry[] = [];
  readonly #resolveStorage: () => PendingStorage | null;
  #storageVerified = false;
  #storageUnavailable = false;

  constructor(options: PendingStoreOptions = {}) {
    if (options.storage === undefined) {
      this.#resolveStorage = resolveBrowserStorage;
    } else if (typeof options.storage === "function") {
      this.#resolveStorage = options.storage;
    } else {
      const fixed = options.storage;
      this.#resolveStorage = () => fixed;
    }
  }

  #getStorage(): PendingStorage | null {
    try {
      return this.#resolveStorage();
    } catch {
      return null;
    }
  }

  #probeWritable(s: PendingStorage): boolean {
    if (this.#storageVerified && !this.#storageUnavailable) return true;
    try {
      s.setItem(PENDING_STORAGE_PROBE_KEY, "1");
      s.removeItem(PENDING_STORAGE_PROBE_KEY);
      this.#storageVerified = true;
      this.#storageUnavailable = false;
      return true;
    } catch {
      this.#storageVerified = false;
      this.#storageUnavailable = true;
      return false;
    }
  }

  storageMode(): PendingStorageMode {
    if (this.#storageUnavailable || this.#memory.some((e) => e.persisted === false)) return "memoryFallback";
    const s = this.#getStorage();
    if (!s) return "memoryFallback";
    if (!this.#storageVerified) {
      return this.#probeWritable(s) ? "persistent" : "memoryFallback";
    }
    return "persistent";
  }

  #findMemoryIndex(multisig: Address, index: U64, action: SheetAction, signer: Address): number {
    return this.#memory.findIndex(
      (e) => e.multisig === multisig && e.index === index && e.signer === signer && actionsConflict(e.action, action),
    );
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

  lookup(multisig: Address, index: U64, action: SheetAction, signer: Address): PendingLookup {
    const memIdx = this.#findMemoryIndex(multisig, index, action, signer);
    const memHit = memIdx >= 0 ? this.#memory[memIdx] : undefined;

    const s = this.#getStorage();
    if (!s) {
      this.#storageUnavailable = true;
      this.#storageVerified = false;
      return memHit
        ? { status: "found", entry: memHit, storageMode: "memoryFallback" }
        : { status: "none", storageMode: "memoryFallback" };
    }

    const key = pendingStorageKey(multisig, signer);
    let raw: string | null;
    try {
      raw = s.getItem(key);
    } catch {
      this.#storageUnavailable = true;
      this.#storageVerified = false;
      return memHit
        ? { status: "found", entry: memHit, storageMode: "memoryFallback" }
        : { status: "none", storageMode: "memoryFallback" };
    }

    const parsed = parsePendingBucket(raw, multisig, signer);
    if (parsed.status === "corrupt") {
      const mode = this.#probeWritable(s) ? "persistent" : "memoryFallback";
      return { status: "corrupt", reason: parsed.reason, storageMode: mode };
    }

    const probeOk = this.#probeWritable(s);
    const storageMode: PendingStorageMode =
      probeOk && !this.#memory.some((e) => e.persisted === false) ? "persistent" : "memoryFallback";
    const diskHit = parsed.records.find((r) => r.index === index && actionsConflict(r.action, action));

    if (diskHit) {
      if (memHit && memHit.action === diskHit.action && memHit.signature === diskHit.signature) {
        memHit.persisted = true;
        return { status: "found", entry: memHit, storageMode };
      }
      const hydrated: PendingEntry = {
        multisig: diskHit.multisig,
        index: diskHit.index,
        action: diskHit.action,
        signer: diskHit.signer,
        signature: diskHit.signature,
        lastValidBlockHeight: diskHit.lastValidBlockHeight,
        createdAt: diskHit.createdAt,
        persisted: true,
      };
      this.#upsertMemory(hydrated);
      return { status: "found", entry: hydrated, storageMode };
    }

    if (memHit) {
      // If another tab decided and cleared a persisted entry, drop the stale local mirror.
      if (storageMode === "persistent" && memHit.persisted === true && !memHit.active) {
        this.#memory.splice(memIdx, 1);
        return { status: "none", storageMode };
      }
      return { status: "found", entry: memHit, storageMode };
    }

    return { status: "none", storageMode };
  }

  find(multisig: Address, index: U64, action: SheetAction, signer: Address): PendingEntry | undefined {
    const res = this.lookup(multisig, index, action, signer);
    return res.status === "found" ? res.entry : undefined;
  }

  set(entry: PendingEntry): PendingStorageMode {
    this.#upsertMemory(entry);
    const s = this.#getStorage();
    if (!s) {
      entry.persisted = false;
      this.#storageUnavailable = true;
      this.#storageVerified = false;
      return "memoryFallback";
    }
    const key = pendingStorageKey(entry.multisig, entry.signer);
    try {
      const raw = s.getItem(key);
      const parsed = parsePendingBucket(raw, entry.multisig, entry.signer);
      if (parsed.status === "corrupt") {
        // Never overwrite an unreadable record in browser storage; keep the in-memory lock.
        entry.persisted = false;
        return this.storageMode();
      }
      const next = parsed.records.filter((r) => !(r.index === entry.index && r.action === entry.action));
      next.push(toPersisted(entry));
      s.setItem(key, JSON.stringify(next));
      entry.persisted = true;
      this.#storageVerified = true;
      this.#storageUnavailable = false;
      return "persistent";
    } catch {
      entry.persisted = false;
      this.#storageVerified = false;
      this.#storageUnavailable = true;
      return "memoryFallback";
    }
  }

  clear(entry: Pick<PendingEntry, "multisig" | "index" | "action" | "signer" | "signature">): void {
    for (let i = this.#memory.length - 1; i >= 0; i--) {
      const cur = this.#memory[i]!;
      if (
        cur.multisig === entry.multisig &&
        cur.index === entry.index &&
        cur.signer === entry.signer &&
        cur.action === entry.action &&
        cur.signature === entry.signature
      ) {
        this.#memory.splice(i, 1);
      }
    }
    const s = this.#getStorage();
    if (!s) return;
    const key = pendingStorageKey(entry.multisig, entry.signer);
    try {
      const raw = s.getItem(key);
      if (raw === null) return;
      const parsed = parsePendingBucket(raw, entry.multisig, entry.signer);
      if (parsed.status === "corrupt") return;
      const remaining = parsed.records.filter(
        (r) => !(r.index === entry.index && r.action === entry.action && r.signature === entry.signature),
      );
      if (remaining.length === 0) s.removeItem(key);
      else s.setItem(key, JSON.stringify(remaining));
    } catch {
      this.#storageVerified = false;
      this.#storageUnavailable = true;
    }
  }

  clearAll(): void {
    this.#memory.length = 0;
  }
}

export const defaultPendingStore = new PendingStore();
