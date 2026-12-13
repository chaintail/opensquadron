import { isAddress } from "../../app/address.ts";
import type { Network } from "../../app/settings.ts";

/**
 * A v4 vault index is a hint for finding an account. We only remember indices.
 * The address is always derived again from the verified squadron on this device.
 */
export interface VaultScope { network: Network; multisig: string }
type VaultStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type Listing = { indexes: number[]; status: "ok" | "invalid" | "unavailable" };
type Change = { index: number; include: boolean } | { resetInvalid: true };

const prefix = "opensquadron.vaults.v1.";
const listeners = new Set<(key: string | null) => void>();

function namespace(network: Network) { return prefix + network + "."; }

export function vaultKey(scope: VaultScope) {
  return namespace(scope.network) + scope.multisig;
}

function valid(scope: VaultScope) {
  return (scope.network === "mainnet-beta" || scope.network === "devnet") && isAddress(scope.multisig);
}

/** Exact canonical decimal text, including vault zero when opening an existing one. */
export function vaultIndex(value: string): number | null {
  return /^(?:0|[1-9][0-9]{0,2})$/.test(value) && Number(value) <= 255 ? Number(value) : null;
}

function additional(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 255;
}

function browserStore(): VaultStore | null {
  try { return window.localStorage; } catch { return null; }
}

export function trackedVaults(scope: VaultScope, store = browserStore()): Listing {
  if (!store) return { indexes: [], status: "unavailable" };
  const invalid: Listing = { indexes: [], status: "invalid" };
  if (!valid(scope)) return invalid;
  let raw: string | null;
  try { raw = store.getItem(vaultKey(scope)); }
  catch { return { indexes: [], status: "unavailable" }; }
  if (raw === null) return { indexes: [], status: "ok" };
  if (raw.length > 2048) return invalid;
  try {
    const item = JSON.parse(raw);
    if (item?.version !== 1 || item.network !== scope.network || item.multisig !== scope.multisig ||
        !Array.isArray(item.indexes) || item.indexes.length > 255 || !item.indexes.every(additional) ||
        new Set(item.indexes).size !== item.indexes.length) return invalid;
    return { indexes: (item.indexes as number[]).sort((a, b) => a - b), status: "ok" };
  } catch { return invalid; }
}

/** Serialize simultaneous edits across tabs where Web Locks are available.
 * Never replace unreadable data with an empty list as a side effect of opening a vault.
 */
export async function changeVaults(scope: VaultScope, change: Change, store = browserStore()): Promise<boolean> {
  if (!store || !valid(scope)) return false;
  const key = vaultKey(scope);
  const save = () => {
    const before = trackedVaults(scope, store);
    let indexes: number[];
    if ("resetInvalid" in change) {
      if (before.status !== "invalid" || change.resetInvalid !== true) return false;
      indexes = [];
    } else {
      if (before.status !== "ok" || !additional(change.index)) return false;
      if (before.indexes.includes(change.index) === change.include) return true;
      indexes = before.indexes.filter(i => i !== change.index);
      if (change.include) indexes.push(change.index);
      indexes.sort((a, b) => a - b);
    }
    if (indexes.length) {
      store.setItem(key, JSON.stringify({ version: 1, network: scope.network, multisig: scope.multisig, indexes }));
    } else store.removeItem(key);
    const check = trackedVaults(scope, store);
    if (check.status !== "ok" || check.indexes.join(",") !== indexes.join(",")) return false;
    for (const listener of listeners) listener(key);
    return true;
  };
  try {
    if (typeof window !== "undefined" && window.navigator.locks) return await window.navigator.locks.request(key, save);
    return save();
  } catch { return false; }
}

/** Null denotes a storage-wide clear. Events only invalidate, never supply addresses. */
export function watchVaults(network: Network, changed: (multisig: string | null) => void) {
  const start = namespace(network);
  const notify = (key: string | null) => {
    if (key === null) return changed(null);
    if (!key.startsWith(start)) return;
    const multisig = key.slice(start.length);
    if (isAddress(multisig)) changed(multisig);
  };
  const storage = (event: StorageEvent) => {
    if (event.storageArea === browserStore()) notify(event.key);
  };
  listeners.add(notify);
  if (typeof window !== "undefined") window.addEventListener("storage", storage);
  return () => {
    listeners.delete(notify);
    if (typeof window !== "undefined") window.removeEventListener("storage", storage);
  };
}
