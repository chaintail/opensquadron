/**
 * Framework-free state machine for S11 signing: two-endpoint read, eligibility & unknown-instruction
 * refusal, sign-only wallet enforcement, verifyPrepared, RFC 8032 Ed25519 verification of the
 * wallet's returned signature before broadcast, and a durable browser-storage pending lock that
 * prevents false "Not sent" outcomes or duplicate wallet requests across reloads and tabs until
 * both endpoints decide the signature.
 */
import { VersionedTransaction } from "@solana/web3.js";
import type { Address, PreparedTx, Sig, U64 } from "@opensquadron/contracts";
import { isTransactionExpiredError, RpcError } from "@opensquadron/solana";
import { TX_REFUSAL_MESSAGES } from "@opensquadron/txcheck";
import { PrepareError } from "./engine.ts";
import type { SheetAction, SignEngine, SignatureDecision, SigningRead } from "./engine.ts";
import { checkBeforeWallet, verifySignedTransaction } from "./intent.ts";
import type { Shown } from "./intent.ts";
import { blockFor, pendingCorruptBlock, sameShown, unsupportedWalletBlock } from "./model.ts";
import type { Block } from "./model.ts";
import {
  actionsConflict,
  defaultPendingStore,
  parsePendingBucket,
  PENDING_STORAGE_PREFIX,
  pendingStorageKey,
  PendingStore,
  STORAGE_UNAVAILABLE_NOTICE,
} from "./pending.ts";
import type {
  ParseBucketResult,
  PendingEntry,
  PendingLookup,
  PendingStorage,
  PendingStorageMode,
  PendingStoreOptions,
  PersistedPendingRecord,
  SettlementOutcome,
} from "./pending.ts";

export {
  actionsConflict,
  defaultPendingStore,
  parsePendingBucket,
  PENDING_STORAGE_PREFIX,
  pendingStorageKey,
  PendingStore,
  STORAGE_UNAVAILABLE_NOTICE,
};
export type {
  ParseBucketResult,
  PendingEntry,
  PendingLookup,
  PendingStorage,
  PendingStorageMode,
  PendingStoreOptions,
  PersistedPendingRecord,
  SettlementOutcome,
};

export interface StorageMeta {
  /** `"persistent"` when browser storage is writable; `"memoryFallback"` when storage is unavailable (e.g. private mode). */
  storageMode?: PendingStorageMode;
  /** Human-readable notice present when `storageMode` is `"memoryFallback"`. */
  storageNotice?: string;
}

type BasePhase =
  | { p: "checking"; read?: SigningRead }
  | { p: "error"; message: string }
  | { p: "blocked"; read?: SigningRead; block: Block }
  /** `changed`: a fresh read before the wallet differed from what was shown; it is shown now instead. */
  | { p: "ready"; read: SigningRead; changed?: boolean }
  | { p: "wallet"; read: SigningRead }
  | { p: "sending"; read?: SigningRead; signature: Sig }
  | { p: "unsettled"; read?: SigningRead; signature: Sig; message: string }
  | { p: "done"; read?: SigningRead; signature: Sig; at: number; after?: SigningRead }
  | { p: "failed"; read?: SigningRead; word: "Not sent" | "Failed"; message: string; signature?: Sig };

export type Phase = BasePhase & StorageMeta;

export const WALLET_CLOSED = "The wallet closed before signing.";
export const NETWORK_REFUSED = "The network refused the transaction.";
export const TRANSACTION_EXPIRED = "The transaction expired before it landed. You can try again.";
/** A prepared transaction older than this is built and checked again before the wallet opens. */
export const FRESH_MS = 20_000;

interface Prepared {
  read: SigningRead;
  prepared: PreparedTx;
  bytes: Uint8Array;
  at: number;
}

export type SignTransaction = (tx: VersionedTransaction) => Promise<VersionedTransaction>;

export interface FlowInput {
  engine: SignEngine | null;
  multisig: Address;
  index: U64;
  action: SheetAction;
  /** The connected key, or null when watching or not connected. */
  signer: Address | null;
  signTransaction: SignTransaction | undefined;
  onSettled?: () => void;
}

function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function walletClosed(e: unknown): boolean {
  const name = e instanceof Error ? e.name : "";
  const text = e instanceof Error ? e.message : String(e);
  return /reject|cancel|closed|denied|declined/i.test(`${name} ${text}`);
}

function plain(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  return text.length > 140 ? `${text.slice(0, 137)}…` : text;
}

/**
 * True only when the RPC returned an explicit non-retryable preflight/validation JSON-RPC error
 * proving the transaction was refused before broadcast (never timeouts, network drops, HTTP 5xx,
 * or "already been processed").
 */
export function isDefinitePreflightRefusal(e: unknown): boolean {
  if (!(e instanceof RpcError)) return false;
  if (e.retryable) return false;
  if (e.code !== -32002 && e.code !== -32003 && e.code !== -32602) return false;
  if (/already\s+been\s+processed/i.test(e.message)) return false;
  return true;
}

async function decideSignature(engine: SignEngine, signature: Sig, lastValidBlockHeight: number): Promise<SignatureDecision> {
  if (engine.decideSignature) {
    return engine.decideSignature(signature, lastValidBlockHeight);
  }
  try {
    const status = await engine.confirm(signature, lastValidBlockHeight);
    if (status.err) return { state: "failed", status };
    if (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized") {
      return { state: "confirmed", status };
    }
    return { state: "undecided", message: "Could not confirm this transaction on both endpoints yet. Check status before trying again." };
  } catch (e) {
    if (isTransactionExpiredError(e)) return { state: "expired" };
    return { state: "undecided", message: plain(e) };
  }
}

export interface ControllerOptions extends FlowInput {
  store?: PendingStore;
  now?: () => number;
  onPhase: (phase: Phase) => void;
}

export interface SignFlowController {
  phase(): Phase;
  start(): Promise<void>;
  confirm(): Promise<void>;
  retry(): Promise<void>;
  dispose(): void;
}

export function createSignFlowController(options: ControllerOptions): SignFlowController {
  const { engine, multisig, index, action, signer, signTransaction, onSettled, onPhase } = options;
  const store = options.store ?? defaultPendingStore;
  const now = options.now ?? Date.now;

  let current: Phase = { p: "checking" };
  let generation = 0;
  let ready: Prepared | null = null;
  let confirming = false;
  let alive = true;

  function setPhase(next: BasePhase): void {
    const mode = store.storageMode();
    const decorated: Phase =
      mode === "memoryFallback"
        ? { ...next, storageMode: "memoryFallback", storageNotice: STORAGE_UNAVAILABLE_NOTICE }
        : { ...next, storageMode: "persistent" };
    current = decorated;
    if (alive) onPhase(decorated);
  }

  function blockCorrupt(reason: string, read?: SigningRead): void {
    ready = null;
    setPhase({
      p: "blocked",
      read,
      block: pendingCorruptBlock(
        `${reason} Another wallet request is blocked until storage is readable again.`,
      ),
    });
  }

  async function applyOutcome(entry: PendingEntry, promise: Promise<SettlementOutcome>, gen: number): Promise<void> {
    const outcome = await promise;
    if (!alive || gen !== generation) return;
    switch (outcome.kind) {
      case "preflightRefused":
        setPhase({ p: "failed", read: entry.read, word: "Not sent", message: outcome.message });
        return;
      case "confirmed": {
        const at = now();
        setPhase({ p: "done", read: entry.read, signature: entry.signature, at });
        if (engine) {
          try {
            const after = await engine.read(multisig, index);
            if (alive && gen === generation && after.kind === "read") {
              setPhase({ p: "done", read: entry.read ?? after, signature: entry.signature, at, after });
            }
          } catch {
            // The confirmed result stands; the formation keeps the count it had.
          }
        }
        return;
      }
      case "failed":
        setPhase({ p: "failed", read: entry.read, word: "Failed", message: NETWORK_REFUSED, signature: entry.signature });
        return;
      case "expired":
        setPhase({ p: "failed", read: entry.read, word: "Failed", message: TRANSACTION_EXPIRED, signature: entry.signature });
        return;
      case "undecided":
        setPhase({ p: "unsettled", read: entry.read, signature: entry.signature, message: outcome.message });
        return;
    }
  }

  function startDecide(entry: PendingEntry, eng: SignEngine): Promise<SettlementOutcome> {
    const promise: Promise<SettlementOutcome> = (async () => {
      const decision = await decideSignature(eng, entry.signature, entry.lastValidBlockHeight);
      if (decision.state === "confirmed") {
        store.clear(entry);
        onSettled?.();
        return { kind: "confirmed", status: decision.status };
      }
      if (decision.state === "failed") {
        store.clear(entry);
        onSettled?.();
        return { kind: "failed", status: decision.status };
      }
      if (decision.state === "expired") {
        store.clear(entry);
        return { kind: "expired" };
      }
      entry.active = undefined;
      entry.message = decision.message;
      return { kind: "undecided", message: decision.message };
    })();
    entry.active = promise;
    return promise;
  }

  function startBroadcastAndDecide(entry: PendingEntry, eng: SignEngine, signedB64: string): Promise<SettlementOutcome> {
    const promise: Promise<SettlementOutcome> = (async () => {
      try {
        const returnedSig = await eng.send(signedB64);
        // Never trust an unrelated signature returned by an RPC; always decide the verified signature.
        void returnedSig;
      } catch (e) {
        if (isDefinitePreflightRefusal(e)) {
          store.clear(entry);
          return { kind: "preflightRefused", message: plain(e) };
        }
        // Ambiguous send failure (timeout, network error, HTTP 5xx, AlreadyProcessed): never say "Not sent".
      }
      const decision = await decideSignature(eng, entry.signature, entry.lastValidBlockHeight);
      if (decision.state === "confirmed") {
        store.clear(entry);
        onSettled?.();
        return { kind: "confirmed", status: decision.status };
      }
      if (decision.state === "failed") {
        store.clear(entry);
        onSettled?.();
        return { kind: "failed", status: decision.status };
      }
      if (decision.state === "expired") {
        store.clear(entry);
        return { kind: "expired" };
      }
      entry.active = undefined;
      entry.message = decision.message;
      return { kind: "undecided", message: decision.message };
    })();
    entry.active = promise;
    return promise;
  }

  async function checkPending(entry: PendingEntry, gen: number): Promise<void> {
    if (!engine) return;
    ready = null;
    setPhase({ p: "sending", read: entry.read, signature: entry.signature });
    const promise = entry.active ?? startDecide(entry, engine);
    await applyOutcome(entry, promise, gen);
  }

  async function check(gen: number): Promise<Prepared | null> {
    if (!engine || !signer) return null;
    const live = () => alive && gen === generation;
    let read: SigningRead;
    try {
      const r = await engine.read(multisig, index);
      if (!live()) return null;
      if (r.kind === "mismatch") {
        setPhase({ p: "blocked", block: { kind: "endpoints" } });
        return null;
      }
      read = r;
    } catch (e) {
      if (live()) setPhase({ p: "error", message: plain(e) });
      return null;
    }
    const block = blockFor(action, read, signer, now());
    if (block) {
      setPhase({ p: "blocked", read, block });
      return null;
    }
    if (!signTransaction) {
      setPhase({ p: "blocked", read, block: unsupportedWalletBlock(action) });
      return null;
    }
    let prepared: PreparedTx;
    try {
      prepared = await engine.prepare(action, read, signer);
    } catch (e) {
      if (!live()) return null;
      if (e instanceof PrepareError) {
        const f = e.failure;
        if (f.kind === "mismatch") setPhase({ p: "blocked", read, block: { kind: "endpoints" } });
        else if (f.kind === "executeCheck") setPhase({ p: "blocked", read, block: { kind: "executeCheck" } });
        else if (f.kind === "locked") setPhase({ p: "blocked", read, block: { kind: "locked", releaseAt: f.releaseAt - read.chainNow + read.readAt } });
        else setPhase({ p: "error", message: f.message });
      } else setPhase({ p: "error", message: plain(e) });
      return null;
    }
    if (!live()) return null;
    // The intent: only what this sheet showed. The route's multisig and index, the vault from the
    // device read, and the payload whose decode is on screen.
    const shown: Shown = { action, multisig, index, vaultIndex: read.vaultIndex, payload: read.payload };
    const verdict = checkBeforeWallet(prepared, signer, shown, read.transactionAccount);
    if (!verdict.ok) {
      setPhase({ p: "blocked", read, block: { kind: "refused", message: verdict.refusal.message } });
      return null;
    }
    return { read, prepared, bytes: verdict.bytes, at: now() };
  }

  async function start(): Promise<void> {
    if (!engine || !signer) return;
    if (current.p === "sending") return;
    const lookup = store.lookup(multisig, index, action, signer);
    if (lookup.status === "corrupt") {
      generation++;
      confirming = false;
      blockCorrupt(lookup.reason, "read" in current ? current.read : undefined);
      return;
    }
    if (lookup.status === "found") {
      const gen = ++generation;
      await checkPending(lookup.entry, gen);
      return;
    }
    const gen = ++generation;
    ready = null;
    confirming = false;
    setPhase({ p: "checking", read: "read" in current ? current.read : undefined });
    const r = await check(gen);
    if (!r || !alive || gen !== generation) return;
    ready = r;
    setPhase({ p: "ready", read: r.read });
  }

  async function confirm(): Promise<void> {
    if (confirming || !engine || !signer) return;
    const initialLookup = store.lookup(multisig, index, action, signer);
    if (initialLookup.status === "corrupt") {
      blockCorrupt(initialLookup.reason, ready?.read ?? ("read" in current ? current.read : undefined));
      return;
    }
    if (initialLookup.status === "found") {
      const gen = ++generation;
      await checkPending(initialLookup.entry, gen);
      return;
    }
    const gen = generation;
    let r = ready;
    if (!r) return;
    // Defense-in-depth: re-enforce eligibility (including unknown-instruction refusal) and sign-only
    // wallet capability before opening the wallet, even if state aged or changed.
    const preBlock = blockFor(action, r.read, signer, now());
    if (preBlock) {
      ready = null;
      setPhase({ p: "blocked", read: r.read, block: preBlock });
      return;
    }
    if (!signTransaction) {
      ready = null;
      setPhase({ p: "blocked", read: r.read, block: unsupportedWalletBlock(action) });
      return;
    }
    confirming = true;
    try {
      if (now() - r.at > FRESH_MS) {
        const shown = r.read;
        r = await check(gen);
        if (!r || !alive || gen !== generation) return;
        ready = r;
        const postBlock = blockFor(action, r.read, signer, now());
        if (postBlock) {
          ready = null;
          setPhase({ p: "blocked", read: r.read, block: postBlock });
          return;
        }
        // The person confirmed what the sheet showed. If the fresh read shows anything else, the
        // sheet shows it now, any acknowledgement starts over, and the wallet stays closed.
        if (!sameShown(shown, r.read)) {
          setPhase({ p: "ready", read: r.read, changed: true });
          return;
        }
      }
      const { read, prepared, bytes } = r;
      // Re-check browser storage right before opening the wallet so another tab that signed while
      // we were refreshing cannot be bypassed.
      const preWalletLookup = store.lookup(multisig, index, action, signer);
      if (preWalletLookup.status === "corrupt") {
        blockCorrupt(preWalletLookup.reason, read);
        return;
      }
      if (preWalletLookup.status === "found") {
        const nextGen = ++generation;
        await checkPending(preWalletLookup.entry, nextGen);
        return;
      }
      setPhase({ p: "wallet", read });
      let signed: Uint8Array;
      try {
        const out = await signTransaction(VersionedTransaction.deserialize(bytes));
        signed = out.serialize();
      } catch (e) {
        if (!alive || gen !== generation) return;
        setPhase({ p: "failed", read, word: "Not sent", message: walletClosed(e) ? WALLET_CLOSED : plain(e) });
        return;
      }
      if (!alive || gen !== generation) return;
      const verified = verifySignedTransaction(bytes, signed, signer);
      if (!verified.ok) {
        setPhase({ p: "failed", read, word: "Not sent", message: TX_REFUSAL_MESSAGES.declarationMismatch });
        return;
      }
      // A verified signature now exists: persist it to browser storage (falling back to memory if
      // storage is unavailable) and transition to `sending` BEFORE broadcasting so Back, close,
      // reload, another tab, or timeout can never produce "Not sent" or allow a second wallet
      // request until both endpoints decide this signature.
      ready = null;
      const entry: PendingEntry = {
        multisig,
        index,
        action,
        signer,
        signature: verified.signature,
        lastValidBlockHeight: prepared.lastValidBlockHeight,
        createdAt: now(),
        read,
      };
      store.set(entry);
      setPhase({ p: "sending", read, signature: entry.signature });
      const promise = startBroadcastAndDecide(entry, engine, b64(signed));
      await applyOutcome(entry, promise, gen);
    } finally {
      confirming = false;
    }
  }

  async function retry(): Promise<void> {
    if (current.p === "sending") return;
    await start();
  }

  const watchedKey = signer ? pendingStorageKey(multisig, signer) : null;
  const onStorage = (e: StorageEvent) => {
    if (!alive || !watchedKey || confirming) return;
    if (e.key !== null && e.key !== watchedKey) return;
    if (current.p === "ready" || (current.p === "blocked" && current.block.kind === "pendingCorrupt")) {
      void start();
    }
  };
  if (watchedKey && typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("storage", onStorage);
  }

  function dispose(): void {
    alive = false;
    generation++;
    if (watchedKey && typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("storage", onStorage);
    }
  }

  return {
    phase: () => current,
    start,
    confirm,
    retry,
    dispose,
  };
}
