/** Only the public signature, proposal index and expiry may survive a reload. */
import { U64Schema } from "@opensquadron/contracts";
import { decodeBase58 } from "../../app/address.ts";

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

export function stores(): Stores | null {
  try { return { current: window.localStorage, legacy: window.sessionStorage }; }
  catch { return null; }
}

export function valid(r: Partial<Submission>): r is Submission {
  if (typeof r.signature !== "string" || r.signature.length < 64 || r.signature.length > 88 ||
      !U64Schema.safeParse(r.index).success || r.index === "0" ||
      !Number.isSafeInteger(r.lastValidBlockHeight) || (r.lastValidBlockHeight ?? 0) < 1) return false;
  const bytes = decodeBase58(r.signature);
  return bytes?.length === 64 && bytes.some(byte => byte !== 0);
}

export function read(store: Store, key: string): Recovery {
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
