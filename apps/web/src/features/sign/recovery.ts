/** Bounded, local discovery. No signing controller, ledger scans or storage writes. */
import { U64Schema } from "@opensquadron/contracts";
import type { Address, U64 } from "@opensquadron/contracts";
import { isAddress } from "../../app/address.ts";
import type { Network } from "../../app/settings.ts";
import {
  DEFAULT_TOMBSTONE_TTL_MS, defaultPendingStore, entryConflicts, parseExecuteBucket, parsePendingBucket,
  parseTombstoneBucket, pendingExecuteStorageKey, pendingExecuteTombstoneStorageKey, pendingStorageKey,
  pendingTombstoneStorageKey, sameSavedReceipt,
  type PendingStore, type PersistedPendingRecord, type SettlementTombstone,
} from "./pending.ts";

export interface RecoveryScope {
  readonly multisig: Address;
  readonly signer: Address;
  readonly network: Network;
}

export interface SigningReceipts {
  readonly records: readonly PersistedPendingRecord[];
  readonly legacy: boolean;
  readonly damaged: boolean;
  readonly unavailable: boolean;
}

export function proposalNumber(value: string): value is U64 {
  return typeof value === "string" && value.length <= 20 && /^[1-9]\d*$/.test(value) && U64Schema.safeParse(value).success;
}

// The signer bucket also supplies the exact index for combined votes. Execute-only
// entries have no signer index. Use the visible proposal head or one explicit number.
export const EXECUTION_HINTS = 24;
const MAX_BUCKET = 64;
const MAX_CHARS = 32_768;

type Scope = { kind: "signer"; multisig: Address; signer: Address } | { kind: "execute"; multisig: Address; index: U64 };
type Bucket = { records: PersistedPendingRecord[]; tombstones: SettlementTombstone[] };

function bounded(raw: string | null, settled = false): boolean {
  if (raw === null) return true;
  if (raw.length > MAX_CHARS) return false;
  try {
    const list: unknown = JSON.parse(raw);
    return Array.isArray(list) && list.length <= MAX_BUCKET && list.every(item =>
      item && typeof item === "object" && !Array.isArray(item) && proposalNumber(item.index) &&
      // The sheet parsers project known fields. Recovery must never rewrite unknown fields.
      Object.keys(item).length === (!settled && Object.hasOwn(item, "network") ? 9 : 8));
  } catch { return false; }
}

function bucket(store: PendingStore, scope: Scope): Bucket | null {
  const raw = store.savedItem(scope.kind === "signer" ? pendingStorageKey(scope.multisig, scope.signer)
    : pendingExecuteStorageKey(scope.multisig, scope.index));
  if (!bounded(raw)) return null;
  const parsed = scope.kind === "signer" ? parsePendingBucket(raw, scope.multisig, scope.signer)
    : parseExecuteBucket(raw, scope.multisig, scope.index);
  if (parsed.status !== "ok" || (scope.kind === "execute" && parsed.records.length > 1) ||
    parsed.records.some(r => r.lastValidBlockHeight < 1 ||
    (scope.kind === "signer" && r.action === "execute"))) return null;
  const settled = store.savedItem(scope.kind === "signer" ? pendingTombstoneStorageKey(scope.multisig, scope.signer)
    : pendingExecuteTombstoneStorageKey(scope.multisig, scope.index));
  if (!bounded(settled, true)) return null;
  const history = parseTombstoneBucket(settled, scope);
  if (history.status !== "ok") return null;
  return { records: parsed.records, tombstones: history.tombstones };
}

const empty: SigningReceipts = { records: [], legacy: false, damaged: false, unavailable: false };

export function signingReceipts(
  { multisig, signer, network }: RecoveryScope,
  hints: readonly string[] = [],
  store = defaultPendingStore,
  now = Date.now(),
): SigningReceipts {
  if (!isAddress(multisig) || !isAddress(signer) || (network !== "devnet" && network !== "mainnet-beta")) return empty;
  try {
    const owner = bucket(store, { kind: "signer", multisig, signer });
    let damaged = !owner;
    let legacy = false;
    const indexes = new Set(hints.slice(0, EXECUTION_HINTS).filter(proposalNumber));
    for (const item of owner?.records ?? []) {
      if (item.action === "approveAndExecute" && item.network === network) indexes.add(item.index);
    }
    const executions = new Map<U64, Bucket | null>();
    const candidates = [...(owner?.records ?? [])];
    for (const index of indexes) {
      const group = bucket(store, { kind: "execute", multisig, index });
      executions.set(index, group);
      if (!group) damaged = true;
      else candidates.push(...group.records.filter(record => record.signer === signer));
    }

    const records = new Map<string, PersistedPendingRecord>();
    for (const item of candidates) {
      if (!item.network) { legacy = true; continue; }
      if (item.network !== network) continue;
      const sources = item.action === "approveAndExecute" ? [owner, executions.get(item.index)]
        : item.action === "execute" ? [executions.get(item.index)] : [owner];
      if (sources.some(source => !source || source.records.some(other =>
        entryConflicts(other, multisig, item.index, item.action, signer) && !sameSavedReceipt(item, other))) ||
        candidates.some(other => other.signature === item.signature && !sameSavedReceipt(item, other))) {
        damaged = true;
        continue;
      }
      // A concurrent settlement is a stop signal, never evidence of an outcome.
      if (sources.some(source => source?.tombstones.some(t => t.signature === item.signature && t.signer === signer &&
        t.action === item.action && t.index === item.index && now - t.settledAt < DEFAULT_TOMBSTONE_TTL_MS))) {
        damaged = true;
        continue;
      }
      records.set(item.signature, item);
    }
    return { records: [...records.values()].sort((a, b) => b.createdAt - a.createdAt), legacy, damaged, unavailable: false };
  } catch { return { ...empty, unavailable: true }; }
}
