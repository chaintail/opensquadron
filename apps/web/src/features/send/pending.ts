import { verifiedSubmission } from "./engine.ts";
import type { PendingSend } from "./engine.ts";
import { read, readSubmission, stores, valid } from "./receipt.ts";
import type { Recovery, Submission } from "./receipt.ts";

// Read-only screens can use receipt.ts directly without loading the signing stack.
export { readSubmission, submissionKey } from "./receipt.ts";
export type { Recovery, Submission } from "./receipt.ts";

export function previousSubmission(key: string): Submission | null {
  const result = readSubmission(key);
  return result.kind === "pending" ? result.receipt : null;
}

export function recoveryProblem(state: Recovery): string | null {
  return state.kind === "invalid" ? "The previous proposal receipt is unreadable. Check your proposals before retrying."
    : state.kind === "unavailable" ? "Allow site storage to save a recovery receipt before sending." : null;
}

export const RECEIPT_REQUIRED = "Couldn’t save a recovery receipt. Check pending proposals and site storage before trying again.";

/** A delayed answer for one proposal must never remove a newer receipt. */
export function forgetSubmission(key: string, signature: string, storage = stores()): void {
  if (!storage) return;
  for (const store of [storage.current, storage.legacy]) {
    if (!store) continue;
    const state = read(store, key);
    if (state.kind !== "pending" || state.receipt.signature !== signature) continue;
    try { store.removeItem(key); } catch { /* Keep watching until the receipt can be cleared. */ }
  }
}

export function rememberSubmission(key: string, entry: PendingSend | null, storage = stores()): boolean {
  if (!storage || !entry || !verifiedSubmission(entry) || readSubmission(key, storage).kind !== "empty") return false;
  const receipt = {
    signature: entry.signature,
    index: entry.value.intent.transactionIndex!,
    lastValidBlockHeight: entry.value.prepared.lastValidBlockHeight,
  };
  if (!valid(receipt)) return false;
  try {
    const text = JSON.stringify(receipt);
    storage.current.setItem(key, text);
    return storage.current.getItem(key) === text;
  } catch { return false; }
}

/** Serialize competing tabs where supported. An abandoned prompt can never hand off signed bytes. */
export async function reserveSubmission(key: string, entry: PendingSend, current: () => boolean): Promise<boolean> {
  const reserve = () => current() && rememberSubmission(key, entry);
  try {
    const saved = navigator.locks ? await navigator.locks.request(key, { ifAvailable: true }, lock => !!lock && reserve()) : reserve();
    if (saved && !current()) {
      forgetSubmission(key, entry.signature);
      return false;
    }
    return saved;
  } catch { return false; }
}
