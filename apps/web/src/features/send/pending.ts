/** Only the public signature, proposal index and expiry may survive a reload. */
import { U64Schema } from "@opensquadron/contracts";
import { decodeBase58 } from "../../app/address.ts";
import { verifiedSubmission } from "./engine.ts";
import type { PendingSend } from "./engine.ts";

export interface Submission {
  signature: string;
  index: string;
  lastValidBlockHeight: number;
}
export type Recovery = { kind: "empty" | "unavailable" | "invalid" } | { kind: "pending"; receipt: Submission };
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type Stores = { current: Store; legacy?: Store };

export function submissionKey(network: string, multisig: string): string {
  return `opensquadron.send.pending.v1:${network}:${multisig}`;
}

function stores(): Stores | null {
  try { return { current: window.localStorage, legacy: window.sessionStorage }; }
  catch { return null; }
}

function valid(r: Partial<Submission>): r is Submission {
  if (typeof r.signature !== "string" || r.signature.length < 64 || r.signature.length > 88 ||
      !U64Schema.safeParse(r.index).success || r.index === "0" ||
      !Number.isSafeInteger(r.lastValidBlockHeight) || (r.lastValidBlockHeight ?? 0) < 1) return false;
  const bytes = decodeBase58(r.signature);
  return bytes?.length === 64 && bytes.some(byte => byte !== 0);
}

function read(store: Store, key: string): Recovery {
  let text: string | null;
  try { text = store.getItem(key); } catch { return { kind: "unavailable" }; }
  if (text === null) return { kind: "empty" };
  if (text.length > 512) return { kind: "invalid" };
  try {
    const value = JSON.parse(text);
    if (value && typeof value === "object" && Object.keys(value).length === 3 && valid(value)) return { kind: "pending", receipt: value };
  } catch { /* Keep a damaged record intact. */ }
  return { kind: "invalid" };
}

/** Existing tabs can still watch their original session-scoped receipt. New writes survive across tabs. */
export function readSubmission(key: string, storage = stores()): Recovery {
  if (!storage) return { kind: "unavailable" };
  const current = read(storage.current, key);
  return current.kind === "empty" && storage.legacy ? read(storage.legacy, key) : current;
}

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
