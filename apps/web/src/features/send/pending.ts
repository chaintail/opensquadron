/** A tab can resume checking a previously submitted proposal after navigation or reload.
 * Persist only the public signature and expiry bound, never wallet bytes or a signing plan.
 */
import { SigSchema, U64Schema } from "@opensquadron/contracts";
import type { PendingSend } from "./engine.ts";

export interface Submission {
  signature: string;
  index: string;
  lastValidBlockHeight: number;
}

const unsettled = new Map<string, Submission>();

export function submissionKey(network: string, multisig: string): string {
  return `opensquadron.send.pending.v1:${network}:${multisig}`;
}

export function rememberSubmission(key: string, entry: PendingSend | null): void {
  const receipt = entry && {
    signature: entry.signature,
    index: entry.value.intent.transactionIndex!,
    lastValidBlockHeight: entry.value.prepared.lastValidBlockHeight,
  };
  if (receipt) unsettled.set(key, receipt);
  else unsettled.delete(key);
  try {
    if (receipt) sessionStorage.setItem(key, JSON.stringify(receipt));
    else sessionStorage.removeItem(key);
  } catch {
    // The in-memory receipt still protects this tab through client-side navigation.
  }
}

export function previousSubmission(key: string): Submission | null {
  const known = unsettled.get(key);
  if (known) return known;
  try {
    const text = sessionStorage.getItem(key);
    if (!text) return null;
    const value = JSON.parse(text);
    if (!value || !SigSchema.safeParse(value.signature).success || !U64Schema.safeParse(value.index).success ||
        !Number.isSafeInteger(value.lastValidBlockHeight) || value.lastValidBlockHeight <= 0) return null;
    return { signature: value.signature, index: value.index, lastValidBlockHeight: value.lastValidBlockHeight };
  } catch {
    return null;
  }
}
