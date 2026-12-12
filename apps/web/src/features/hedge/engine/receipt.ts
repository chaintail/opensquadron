/** A pending transaction survives sheet dismissal, navigation and refresh. No instructions,
 * wallet identities, endpoints, signatures of other members or signed wires are persisted. */
import { SigSchema, U64Schema, type Rpc } from "@opensquadron/contracts";
import type { BroadcastPairClients } from "../../../data/live/broadcast.ts";

export type Step = "open" | "close" | "deposit" | "register";
export interface Receipt {
  readonly step: Step;
  readonly venue: "jupiter" | "phoenix";
  readonly signature: string;
  readonly lastValidBlockHeight: number;
  readonly index: string;
}
export interface ReceiptSource {
  rpc(): Rpc;
  broadcastPair?(): BroadcastPairClients;
}

export const receiptKey = (multisig: string, registration = false) =>
  `opensquadron.mainnet.perps.v1.${multisig}.${registration ? "setup" : "proposal"}`;
export const CHANGED_RECEIPT = "osq:perps:receipt";
const memory = new Map<string, string>();
const busy = new Set<string>();

export function rawReceipt(key: string) {
  try { return memory.get(key) ?? localStorage.getItem(key); }
  catch { return memory.get(key) ?? null; }
}
export function parseReceipt(raw: string | null): Receipt | null {
  if (!raw || raw.length > 500) return null;
  try {
    const { signature, index, venue, step, lastValidBlockHeight } = JSON.parse(raw);
    if ((venue === "jupiter" || venue === "phoenix") &&
        (step === "open" || step === "close" || (venue === "phoenix" && (step === "deposit" || step === "register"))) &&
        SigSchema.safeParse(signature).success && U64Schema.safeParse(index).success && (step === "register") === (index === "0") &&
        Number.isSafeInteger(lastValidBlockHeight) && lastValidBlockHeight > 0) {
      return Object.freeze({ signature, index, step, venue, lastValidBlockHeight });
    }
  } catch { /* A corrupt value never gets sent to an RPC. */ }
  return null;
}

const notify = () => { if (typeof window !== "undefined") window.dispatchEvent(new Event(CHANGED_RECEIPT)); };
const DUPLICATE = "A transaction is already in progress. Check its status before signing again.";
export function saveReceipt(key: string, receipt: Receipt) {
  const publicReceipt = parseReceipt(JSON.stringify(receipt));
  if (!publicReceipt || key.endsWith(".setup") !== (receipt.step === "register")) throw new Error("Invalid receipt.");
  if (parseReceipt(rawReceipt(key))) throw new Error(DUPLICATE);
  const value = JSON.stringify(publicReceipt);
  try { localStorage.setItem(key, value); }
  catch { memory.set(key, value); }
  notify();
}
export function clearReceipt(key: string, signature: string) {
  if (parseReceipt(rawReceipt(key))?.signature !== signature) return;
  memory.delete(key);
  try {
    if (parseReceipt(localStorage.getItem(key))?.signature === signature) localStorage.removeItem(key);
  } catch { /* A remaining receipt only allows a status check. */ }
  notify();
}

/** A second tab cannot ask its wallet while this tab is checking, signing or broadcasting. */
export async function withReceiptLock<T>(key: string, run: () => Promise<T>): Promise<T> {
  if (busy.has(key)) throw new Error(DUPLICATE);
  const exclusive = async () => {
    if (parseReceipt(rawReceipt(key))) throw new Error(DUPLICATE);
    return run();
  };
  busy.add(key);
  try {
    if (typeof navigator !== "undefined" && navigator.locks) {
      return await navigator.locks.request(key, { ifAvailable: true }, lock => {
        if (!lock) throw new Error(DUPLICATE);
        return exclusive();
      });
    }
    return await exclusive();
  } finally { busy.delete(key); }
}

export async function checkReceipt(source: ReceiptSource, entry: Receipt, signal: AbortSignal) {
  const { broadcastTransaction } = await import("../../../data/live/broadcast.ts");
  const result = await broadcastTransaction({
    rpc: source.rpc(), ...source.broadcastPair?.(), resumeOnly: true, signed: "", signal,
    signature: entry.signature, lastValidBlockHeight: entry.lastValidBlockHeight, confirmTimeoutMs: 15_000,
  });
  if ((result.state === "confirmed" || result.state === "failed") &&
      result.status.signature !== entry.signature) return "undecided";
  return result.state;
}
