/** A pending transaction survives sheet dismissal, navigation and refresh. No instructions,
 * wallet identities, endpoints, signatures of other members or signed wires are persisted. */
import { SigSchema, U64Schema, type Rpc } from "@opensquadron/contracts";
import { decodeBase58 } from "../../../app/address.ts";
import { SigningNetworkError, verifySigningNetwork } from "../../../app/cluster.ts";
import type { Settings } from "../../../app/settings.ts";
import type { BroadcastPairClients, BroadcastResult } from "../../../data/live/broadcast.ts";
import { ReceiptError, terminalFor } from "../../send/settlement.ts";

export type Step = "open" | "close" | "deposit" | "return" | "register";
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
const UNAVAILABLE = "storage blocked";
const busy = new Set<string>();
const DUPLICATE = "A transaction is already in progress. Check its status before signing again.";
const CHANGED = "The receipt changed. Check the latest status again.";
const STORAGE = "Couldn’t save the receipt. Allow site storage and try again.";
const notify = () => { if (typeof window !== "undefined") window.dispatchEvent(new Event(CHANGED_RECEIPT)); };

export function rawReceipt(key: string): string | null {
  try {
    const text = localStorage.getItem(key);
    return text && text.length > 500 ? "invalid" : text;
  } catch { return UNAVAILABLE; }
}

export function receiptProblem(raw: string | null) {
  return raw === UNAVAILABLE ? "Allow site storage so this browser can check for earlier transactions." :
    "The saved receipt is unreadable. Check wallet history and the proposal list before continuing.";
}

export function parseReceipt(raw: string | null, key?: string): Receipt | null {
  if (!raw || raw.length > 500) return null;
  try {
    const value = JSON.parse(raw);
    const { signature, index, venue, step, lastValidBlockHeight } = value;
    if (Object.keys(value).length !== 5 || !SigSchema.safeParse(signature).success) return null;
    const bytes = decodeBase58(signature);
    if ((venue === "jupiter" || venue === "phoenix") &&
        (step === "open" || step === "close" || (venue === "phoenix" && (step === "deposit" || step === "return" || step === "register"))) &&
        (!key || key.endsWith(".setup") === (step === "register")) &&
        bytes?.length === 64 && bytes.some(b => b !== 0) &&
        U64Schema.safeParse(index).success && (step === "register") === (index === "0") &&
        Number.isSafeInteger(lastValidBlockHeight) && lastValidBlockHeight > 0) {
      return Object.freeze({ signature, index, step, venue, lastValidBlockHeight });
    }
  } catch { /* A corrupt value never gets sent to an RPC. */ }
  return null;
}

export function matchesReceipt(key: string, expected: Receipt): boolean {
  const saved = parseReceipt(rawReceipt(key), key);
  return !!saved && saved.signature === expected.signature && saved.lastValidBlockHeight === expected.lastValidBlockHeight &&
    saved.index === expected.index && saved.step === expected.step && saved.venue === expected.venue;
}

export function saveReceipt(key: string, { signature, index, step, venue, lastValidBlockHeight }: Receipt) {
  const value = JSON.stringify({ signature, index, step, venue, lastValidBlockHeight });
  if (!parseReceipt(value, key)) throw new ReceiptError("Invalid receipt.");
  if (rawReceipt(key) !== null) throw new ReceiptError(DUPLICATE);
  try {
    localStorage.setItem(key, value);
    if (localStorage.getItem(key) !== value) throw new Error();
  } catch { throw new ReceiptError(STORAGE); }
  notify();
}

export function clearReceipt(key: string, expected: Receipt): boolean {
  if (!matchesReceipt(key, expected)) return false;
  try { localStorage.removeItem(key); }
  catch { return false; }
  notify();
  return rawReceipt(key) === null;
}

/** Hold the same lock through signing or status-only recovery, including retirement. */
export async function withReceiptLock<T>(key: string, run: () => Promise<T>, expected?: Receipt): Promise<T> {
  if (busy.has(key)) throw new ReceiptError(DUPLICATE);
  const exclusive = async () => {
    if (expected) {
      if (!matchesReceipt(key, expected)) throw new ReceiptError(CHANGED);
    } else {
      const raw = rawReceipt(key);
      if (raw !== null) throw new ReceiptError(parseReceipt(raw, key) ? DUPLICATE : receiptProblem(raw));
    }
    return run();
  };
  busy.add(key);
  try {
    if (globalThis.navigator?.locks) {
      return await navigator.locks.request(key, { ifAvailable: true }, async lock => {
        if (!lock) throw new ReceiptError(DUPLICATE);
        return exclusive();
      });
    }
    return await exclusive();
  } finally { busy.delete(key); }
}

export interface ReceiptSession {
  settings: Settings;
  signal?: AbortSignal;
  current?: () => boolean;
}

export async function verifyPerpNetwork({ settings, signal, current }: ReceiptSession): Promise<void> {
  function requireCurrent() {
    if (signal?.aborted || (current && !current())) throw new SigningNetworkError("session", settings.network);
  }
  requireCurrent();
  if (settings.network !== "mainnet-beta") throw new ReceiptError("Switch to Mainnet to check this transaction.");
  await verifySigningNetwork(settings);
  requireCurrent();
}

export async function verifyOutcome(session: ReceiptSession, result: BroadcastResult, signature: string, resumeOnly: boolean) {
  if (result.state === "cancelled" || result.state === "undecided") return;
  if (!terminalFor(result, signature, resumeOnly)) throw new ReceiptError("Couldn’t verify the signature. Check its status again.");
  await verifyPerpNetwork(session);
}

export async function checkReceipt(source: ReceiptSource, entry: Receipt, session: ReceiptSession) {
  const { broadcastTransaction } = await import("../../../data/live/broadcast.ts");
  await verifyPerpNetwork(session);
  const result = await broadcastTransaction({
    rpc: source.rpc(), ...source.broadcastPair?.(), resumeOnly: true, signed: "", signal: session.signal,
    signature: entry.signature, lastValidBlockHeight: entry.lastValidBlockHeight, confirmTimeoutMs: 15_000,
  });
  await verifyOutcome(session, result, entry.signature, true);
  return result.state;
}
