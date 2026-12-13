/** Shared public status checks for single-transaction proposal receipts. */
import { SigningNetworkError, verifySigningNetwork } from "../../app/cluster.ts";
import type { Settings } from "../../app/settings.ts";
import type { BroadcastResult } from "../../data/live/broadcast.ts";
import { read, readSubmission, stores, valid } from "./receipt.ts";
import type { Recovery, Submission } from "./receipt.ts";

export class ReceiptError extends Error {}
const changed = "This receipt changed or is unavailable. Reopen the proposal status before trying again.";

export function matchSubmission(state: Recovery, expected: Submission): boolean {
  return state.kind === "pending" && state.receipt.signature === expected.signature &&
    state.receipt.index === expected.index && state.receipt.lastValidBlockHeight === expected.lastValidBlockHeight;
}

/** Caller owns the receipt lock. Never remove a replacement or another tab's legacy entry. */
export function clearReceipt(key: string, expected: Submission, storage = stores()): boolean {
  if (!storage || !matchSubmission(readSubmission(key, storage), expected)) return false;
  try {
    for (const store of [storage.current, storage.legacy]) {
      if (store && matchSubmission(read(store, key), expected)) store.removeItem(key);
    }
    return readSubmission(key, storage).kind === "empty";
  } catch { return false; }
}

export function saveReceipt(key: string, receipt: Submission, storage = stores()): boolean {
  if (!storage || !valid(receipt) || readSubmission(key, storage).kind !== "empty") return false;
  const { signature, index, lastValidBlockHeight } = receipt;
  try {
    const encoded = JSON.stringify({ signature, index, lastValidBlockHeight });
    storage.current.setItem(key, encoded);
    return storage.current.getItem(key) === encoded;
  } catch { return false; }
}

async function locked<T>(key: string, action: () => T): Promise<T> {
  if (!globalThis.navigator?.locks) return action();
  // Reject through the returned promise even when storage throws synchronously.
  return navigator.locks.request(key, { ifAvailable: true }, async lock => {
    if (!lock) throw new ReceiptError("Another tab is checking this receipt. Try again in a moment.");
    return action();
  });
}

export async function reserveReceipt(key: string, receipt: Submission, current: () => boolean, storage = stores()): Promise<boolean> {
  try {
    return await locked(key, () => {
      if (!current() || !saveReceipt(key, receipt, storage)) return false;
      if (current()) return true;
      clearReceipt(key, receipt, storage);
      return false;
    });
  } catch { return false; }
}

/** A status reader may return a different signature inside its response. */
export function terminalFor(result: BroadcastResult, signature: string, resumeOnly: boolean): boolean {
  if (result.state === "notSent") return !resumeOnly;
  if (result.signature !== signature) return false;
  if (result.state === "expired") return true;
  if (result.state !== "confirmed" && result.state !== "failed") return false;
  const status = result.status;
  return status.signature === signature &&
    (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized") &&
    (result.state === "confirmed" ? status.err === null : !!status.err);
}

interface Settlement {
  key: string;
  receipt: Submission;
  settings: Settings;
  current: () => boolean;
  resumeOnly: boolean;
  broadcast: () => Promise<BroadcastResult>;
}

/** A fresh broadcast follows the wallet's network recheck. Recovery has no wallet step.
 * Both must recheck the same providers after a terminal answer and before retiring a receipt.
 */
export async function settleReceipt({ key, receipt, settings, current, resumeOnly, broadcast }: Settlement, storage = stores()): Promise<BroadcastResult> {
  function requireCurrent() {
    if (!current()) throw new SigningNetworkError("session", settings.network);
    if (!matchSubmission(readSubmission(key, storage), receipt)) throw new ReceiptError(changed);
  }
  requireCurrent();
  if (resumeOnly) {
    await verifySigningNetwork(settings);
    requireCurrent();
  }
  const result = await broadcast();
  requireCurrent();
  if (result.state === "cancelled" || result.state === "undecided") return result;
  if (!terminalFor(result, receipt.signature, resumeOnly)) {
    throw new ReceiptError("Couldn’t verify this signature. Check its status again.");
  }
  await verifySigningNetwork(settings);
  return locked(key, () => {
    requireCurrent();
    if (!clearReceipt(key, receipt, storage)) throw new ReceiptError("Couldn’t clear the saved receipt. Check site storage and retry.");
    return result;
  });
}
