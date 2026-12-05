/**
 * Framework-free state machine for S11 signing: two-endpoint read, eligibility & unknown-instruction
 * refusal, sign-only wallet enforcement, verifyPrepared, RFC 8032 Ed25519 verification of the
 * wallet's returned signature before broadcast, and a process-local pending lock that prevents
 * false "Not sent" outcomes or duplicate wallet requests until both endpoints decide the signature.
 */
import { VersionedTransaction } from "@solana/web3.js";
import type { Address, PreparedTx, Sig, SignatureStatus, U64 } from "@opensquadron/contracts";
import { isTransactionExpiredError, RpcError } from "@opensquadron/solana";
import { TX_REFUSAL_MESSAGES } from "@opensquadron/txcheck";
import { PrepareError } from "./engine.ts";
import type { SheetAction, SignEngine, SignatureDecision, SigningRead } from "./engine.ts";
import { checkBeforeWallet, verifySignedTransaction } from "./intent.ts";
import type { Shown } from "./intent.ts";
import { blockFor, sameShown, unsupportedWalletBlock } from "./model.ts";
import type { Block } from "./model.ts";

export type Phase =
  | { p: "checking"; read?: SigningRead }
  | { p: "error"; message: string }
  | { p: "blocked"; read?: SigningRead; block: Block }
  /** `changed`: a fresh read before the wallet differed from what was shown; it is shown now instead. */
  | { p: "ready"; read: SigningRead; changed?: boolean }
  | { p: "wallet"; read: SigningRead }
  | { p: "sending"; read: SigningRead; signature: Sig }
  | { p: "unsettled"; read: SigningRead; signature: Sig; message: string }
  | { p: "done"; read: SigningRead; signature: Sig; at: number; after?: SigningRead }
  | { p: "failed"; read: SigningRead; word: "Not sent" | "Failed"; message: string; signature?: Sig };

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

export type SettlementOutcome =
  | { kind: "preflightRefused"; message: string }
  | { kind: "confirmed"; status: SignatureStatus }
  | { kind: "failed"; status: SignatureStatus }
  | { kind: "expired" }
  | { kind: "undecided"; message: string };

export interface PendingEntry {
  multisig: Address;
  index: U64;
  action: SheetAction;
  signer: Address;
  signature: Sig;
  lastValidBlockHeight: number;
  read: SigningRead;
  /** Present while the broadcast or dual-endpoint status check is actively running. */
  active?: Promise<SettlementOutcome>;
  /** Last status message when undecided. */
  message?: string;
}

function actionsConflict(a: SheetAction, b: SheetAction): boolean {
  if (a === b) return true;
  if (a === "approveAndExecute" && (b === "approve" || b === "execute")) return true;
  if (b === "approveAndExecute" && (a === "approve" || a === "execute")) return true;
  return false;
}

/**
 * Process-local record of verified signed transactions whose final status has not yet been decided
 * by both endpoints. Survives closing and reopening the sheet so a second wallet request cannot
 * be issued for the same action while the first transaction may still land.
 */
export class PendingStore {
  readonly #entries: PendingEntry[] = [];

  find(multisig: Address, index: U64, action: SheetAction, signer: Address): PendingEntry | undefined {
    return this.#entries.find(
      (e) => e.multisig === multisig && e.index === index && e.signer === signer && actionsConflict(e.action, action),
    );
  }

  set(entry: PendingEntry): void {
    const idx = this.#entries.findIndex(
      (e) =>
        e.multisig === entry.multisig &&
        e.index === entry.index &&
        e.signer === entry.signer &&
        e.action === entry.action,
    );
    if (idx >= 0) this.#entries[idx] = entry;
    else this.#entries.push(entry);
  }

  clear(entry: Pick<PendingEntry, "multisig" | "index" | "action" | "signer" | "signature">): void {
    for (let i = this.#entries.length - 1; i >= 0; i--) {
      const cur = this.#entries[i]!;
      if (
        cur.multisig === entry.multisig &&
        cur.index === entry.index &&
        cur.signer === entry.signer &&
        cur.action === entry.action &&
        cur.signature === entry.signature
      ) {
        this.#entries.splice(i, 1);
      }
    }
  }

  clearAll(): void {
    this.#entries.length = 0;
  }
}

export const defaultPendingStore = new PendingStore();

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

  function setPhase(next: Phase): void {
    current = next;
    if (alive) onPhase(next);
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
              setPhase({ p: "done", read: entry.read, signature: entry.signature, at, after });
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
    const pending = store.find(multisig, index, action, signer);
    if (pending) {
      const gen = ++generation;
      await checkPending(pending, gen);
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
    const pending = store.find(multisig, index, action, signer);
    if (pending) {
      const gen = ++generation;
      await checkPending(pending, gen);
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
      // A verified signature now exists: record it in the pending store and transition to `sending`
      // BEFORE broadcasting so Back/close/timeout can never produce "Not sent" or allow a second
      // wallet request until both endpoints decide this signature.
      ready = null;
      const entry: PendingEntry = {
        multisig,
        index,
        action,
        signer,
        signature: verified.signature,
        lastValidBlockHeight: prepared.lastValidBlockHeight,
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

  function dispose(): void {
    alive = false;
    generation++;
  }

  return {
    phase: () => current,
    start,
    confirm,
    retry,
    dispose,
  };
}
