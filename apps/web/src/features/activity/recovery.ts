/** Keep a public receipt only. A page opening later may check status, never replay a signed close. */
import { decodeBase58, isAddress } from "../../app/address.ts";
import type { Network } from "../../app/settings.ts";
import { sha256Hex } from "@opensquadron/txcheck";

export interface Receipt {
  signature: string;
  lastValidBlockHeight: number;
  collector: string;
}

export type ReceiptStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export type ReceiptState = { kind: "empty" } | { kind: "unavailable" } | { kind: "invalid" } | { kind: "pending"; receipt: Receipt };

export function receiptKey(network: Network, multisig: string, index: string, signer: string) {
  return "opensquadron.reclaim.v1." + sha256Hex(new TextEncoder().encode(JSON.stringify([network, multisig, index, signer])));
}

export function receiptStorage(): ReceiptStore | null {
  try { return window.localStorage; } catch { return null; }
}

function valid(r: Partial<Receipt>): r is Receipt {
  const sig = r.signature;
  if (typeof sig !== "string" || sig.length < 64 || sig.length > 88 || !Number.isSafeInteger(r.lastValidBlockHeight)
    || (r.lastValidBlockHeight ?? 0) < 1 || typeof r.collector !== "string" || !isAddress(r.collector)) return false;
  const bytes = decodeBase58(sig);
  return bytes?.length === 64 && bytes.some((b) => b !== 0);
}

export function readReceipt(storage: ReceiptStore | null, key: string): ReceiptState {
  if (!storage) return { kind: "unavailable" };
  let raw: string | null;
  try { raw = storage.getItem(key); } catch { return { kind: "unavailable" }; }
  if (raw === null) return { kind: "empty" };
  if (!raw.length || raw.length > 512) return { kind: "invalid" };
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === "object" && Object.keys(value).length === 3 && valid(value)) {
      return { kind: "pending", receipt: value };
    }
  } catch { /* Keep the original data for recovery. */ }
  return { kind: "invalid" };
}

export function reserveReceipt(storage: ReceiptStore | null, key: string, entry: Receipt): boolean {
  if (!storage || !valid(entry) || readReceipt(storage, key).kind !== "empty") return false;
  const { signature, lastValidBlockHeight, collector } = entry;
  const value = JSON.stringify({ signature, lastValidBlockHeight, collector });
  try {
    storage.setItem(key, value);
    return storage.getItem(key) === value;
  } catch { return false; }
}

export function matchesReceipt(saved: ReceiptState, expected: Receipt): boolean {
  return saved.kind === "pending" && saved.receipt.signature === expected.signature &&
    saved.receipt.collector === expected.collector && saved.receipt.lastValidBlockHeight === expected.lastValidBlockHeight;
}

/** Serialize both initial reservation and exact removal against other tabs. */
export async function changeReceipt(key: string, write: () => boolean): Promise<boolean> {
  if (!globalThis.navigator?.locks) return write();
  try {
    return await navigator.locks.request(key, { ifAvailable: true }, async lock => lock !== null && write());
  } catch { return false; }
}

export function removeReceipt(storage: ReceiptStore | null, key: string, expected: Receipt): boolean {
  if (!storage || !matchesReceipt(readReceipt(storage, key), expected)) return false;
  try {
    storage.removeItem(key);
    return readReceipt(storage, key).kind === "empty";
  } catch { return false; }
}
