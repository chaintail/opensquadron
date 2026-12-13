import { verifiedSubmission } from "./engine.ts";
import type { PendingSend } from "./engine.ts";
import { read, readSubmission, stores } from "./receipt.ts";
import { reserveReceipt, saveReceipt } from "./settlement.ts";
import type { Recovery, Submission } from "./receipt.ts";

// Read-only screens can use receipt.ts directly without loading the signing stack.
export { readSubmission, submissionKey } from "./receipt.ts";
export type { Recovery, Submission } from "./receipt.ts";

export function previousSubmission(key: string): Submission | null {
  const result = readSubmission(key);
  return result.kind === "pending" ? result.receipt : null;
}

export function recoveryProblem(state: Recovery): string | null {
  return state.kind === "invalid" ? "The previous proposal receipt is unreadable. Check active and past proposals and wallet activity before proposing again."
    : state.kind === "unavailable" ? "Allow site storage and read the receipt again. Check for an earlier proposal before sending." : null;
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

export function transferReceipt(entry: Pick<PendingSend, "signature" | "value">): Submission {
  return { signature: entry.signature, index: entry.value.intent.transactionIndex!,
    lastValidBlockHeight: entry.value.prepared.lastValidBlockHeight };
}

export function rememberSubmission(key: string, entry: PendingSend | null, storage = stores()): boolean {
  return !!entry && verifiedSubmission(entry) && saveReceipt(key, transferReceipt(entry), storage);
}

export async function reserveSubmission(key: string, entry: PendingSend, current: () => boolean): Promise<boolean> {
  return verifiedSubmission(entry) && reserveReceipt(key, transferReceipt(entry), current);
}
