/**
 * Framework-free state machine for S11 signing: two-endpoint read, eligibility & unknown-instruction
 * refusal, sign-only wallet enforcement, verifyPrepared, RFC 8032 Ed25519 verification of the
 * wallet's returned signature before broadcast, exclusive cross-tab locking across read-through-
 * persist, durable pending locks (signer-scoped for votes, proposal-scoped for executes), explicit
 * settlement tombstones, and unconditional pre-wallet two-endpoint proposal re-reads.
 */
import type { Network } from "../../app/settings.ts";
import { bindTransactionGuard } from "../../app/transactionGuard.ts";
import { accessProblem, grantKeys } from "./authority.ts";
import type { GrantReview } from "./authority.ts";
import { VersionedTransaction } from "@solana/web3.js";
import type { Address, PreparedTx, Sig, U64 } from "@opensquadron/contracts";
import { forgetSharedReads, isTransactionExpiredError } from "@opensquadron/solana";
import { TX_REFUSAL_MESSAGES } from "@opensquadron/txcheck";
import { previousAgents } from "../../data/live/agentAuthority.ts";
import { isDefinitePreflightRefusal } from "../../data/live/broadcast.ts";
import { BEHIND_RECHECK_DELAYS_MS, isEndpointBehindError } from "../../data/live/index.ts";
import { PrepareError } from "./engine.ts";
import type { SheetAction, SignEngine, SignatureDecision, SigningRead } from "./engine.ts";
import { checkBeforeWallet, verifySignedTransaction } from "./intent.ts";
import type { Shown } from "./intent.ts";
import {
  blockFor,
  CLOSED,
  pendingCorruptBlock,
  pendingPersistBlock,
  sameShown,
  signingInOtherTabBlock,
  unsupportedWalletBlock,
} from "./model.ts";
import type { Block } from "./model.ts";
import {
  actionsConflict,
  crossTabLockNames,
  DEFAULT_LOCK_LEASE_MS,
  DEFAULT_TOMBSTONE_TTL_MS,
  defaultPendingStore,
  entryConflicts,
  isExecutionAction,
  parseExecuteBucket,
  parsePendingBucket,
  parseTombstoneBucket,
  PENDING_LOCK_PREFIX,
  PENDING_STORAGE_PREFIX,
  PENDING_TOMBSTONE_PREFIX,
  pendingExecuteStorageKey,
  pendingExecuteTombstoneStorageKey,
  pendingStorageKey,
  pendingTombstoneStorageKey,
  PendingStore,
  STORAGE_UNAVAILABLE_NOTICE,
  watchedStorageKeys,
} from "./pending.ts";
import type {
  CrossTabLockResult,
  ParseBucketResult,
  ParseTombstoneBucketResult,
  PendingEntry,
  PendingLookup,
  PendingStorage,
  PendingStorageMode,
  PendingStoreOptions,
  PendingWriteResult,
  PersistedPendingRecord,
  PreflightWriteResult,
  SettlementDecisionKind,
  SettlementOutcome,
  SettlementTombstone,
  WebLockManager,
} from "./pending.ts";
import { errorMessage } from "../../app/readError.ts";

export {
  actionsConflict,
  crossTabLockNames,
  DEFAULT_LOCK_LEASE_MS,
  DEFAULT_TOMBSTONE_TTL_MS,
  defaultPendingStore,
  entryConflicts,
  isExecutionAction,
  parseExecuteBucket,
  parsePendingBucket,
  parseTombstoneBucket,
  PENDING_LOCK_PREFIX,
  PENDING_STORAGE_PREFIX,
  PENDING_TOMBSTONE_PREFIX,
  pendingExecuteStorageKey,
  pendingExecuteTombstoneStorageKey,
  pendingStorageKey,
  pendingTombstoneStorageKey,
  PendingStore,
  STORAGE_UNAVAILABLE_NOTICE,
  watchedStorageKeys,
};
export type {
  CrossTabLockResult,
  ParseBucketResult,
  ParseTombstoneBucketResult,
  PendingEntry,
  PendingLookup,
  PendingStorage,
  PendingStorageMode,
  PendingStoreOptions,
  PendingWriteResult,
  PersistedPendingRecord,
  PreflightWriteResult,
  SettlementDecisionKind,
  SettlementOutcome,
  SettlementTombstone,
  WebLockManager,
};

export interface StorageMeta {
  /** `"persistent"` when browser storage is writable; `"memoryFallback"` when running in memory-only mode. */
  storageMode?: PendingStorageMode;
  /** Human-readable notice present when `storageMode` is `"memoryFallback"`. */
  storageNotice?: string;
}

type BasePhase =
  | { p: "checking"; read?: SigningRead }
  | { p: "error"; message: string }
  | { p: "blocked"; read?: SigningRead; block: Block }
  /** `changed`: a fresh read before the wallet differed from what was shown; it is shown now instead. */
  | { p: "ready"; read: SigningRead; changed?: boolean; priceChanged?: boolean }
  | { p: "wallet"; read: SigningRead }
  | { p: "sending"; read?: SigningRead; signature: Sig; otherSigner?: Address }
  | { p: "unsettled"; read?: SigningRead; signature: Sig; message: string; otherSigner?: Address }
  | { p: "done"; read?: SigningRead; signature: Sig; at: number; after?: SigningRead; refreshing?: boolean }
  | { p: "failed"; read?: SigningRead; word: "Not sent" | "Failed"; message: string; signature?: Sig; otherSigner?: Address };

export type Phase = BasePhase & StorageMeta;

export const WALLET_CLOSED = "The wallet closed before signing.";
export const NETWORK_REFUSED = "The network refused the transaction.";
export const TRANSACTION_EXPIRED = "The transaction expired before it landed. You can try again.";
export const OTHER_EXECUTE_FAILED = "Another member's execute was refused by the network. You can try again.";
export const OTHER_EXECUTE_EXPIRED = "Another member's execute expired before it landed. You can try again.";
/** A prepared transaction older than this is built and checked again before the wallet opens. */
export const FRESH_MS = 20_000;
/** Bounded delays (ms) when a post-landing read hits a lagging endpoint or pre-landing slot. */
export const POST_LANDING_DELAYS_MS: readonly number[] = [1_000, 2_000, 3_000, 5_000];

interface Prepared {
  read: SigningRead;
  prepared: PreparedTx;
  bytes: Uint8Array;
  at: number;
}

export type SignTransaction = (tx: VersionedTransaction) => Promise<VersionedTransaction>;

export interface FlowInput {
  /** Live recovery is bound to settings and both providers. Test engines can run without a network. */
  recovery?: { network: Network; verify: () => Promise<void> };
  engine: SignEngine | null;
  multisig: Address;
  index: U64;
  action: SheetAction;
  /** The connected key, or null when watching or not connected. */
  signer: Address | null;
  signTransaction: SignTransaction | undefined;
  /** Synchronous, local check after the final signing read and immediately before the wallet handoff. */
  beforeWallet?: (read: SigningRead) => boolean;
  /** Bound to one open review. A status-only lookup never needs this capability. */
  reviewCurrent?: () => boolean;
  /** Only a synchronous, local restriction on a typed configuration grant. */
  grantReview?: GrantReview;
  /** Swap-only, async market, active policy and network refresh on both sides of the wallet. */
  validateSwap?: (read: SigningRead) => Promise<boolean>;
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
  const text = errorMessage(e);
  return text.length > 140 ? `${text.slice(0, 137)}…` : text;
}

/**
 * True only when the RPC returned an explicit non-retryable preflight/validation JSON-RPC error
 * proving the transaction was refused before broadcast (never timeouts, network drops, HTTP 5xx,
 * "already been processed", or "blockhash not found").
 */
export { isDefinitePreflightRefusal };

async function decideSignature(
  engine: SignEngine,
  signature: Sig,
  lastValidBlockHeight: number,
  options?: { signedB64?: string; signal?: AbortSignal },
): Promise<SignatureDecision> {
  if (engine.decideSignature) {
    return options ? engine.decideSignature(signature, lastValidBlockHeight, options) : engine.decideSignature(signature, lastValidBlockHeight);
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
  /** Delays (ms) between automatic re-checks when a two-endpoint read hits a lagging endpoint. */
  behindRecheckDelaysMs?: readonly number[];
  /** Delays (ms) between automatic post-landing refreshes when an endpoint is behind the confirmed slot. */
  postLandingDelaysMs?: readonly number[];
}

export interface SignFlowController {
  phase(): Phase;
  start(): Promise<void>;
  confirm(): Promise<void>;
  retry(): Promise<void>;
  continueMemoryOnly(): Promise<void>;
  dispose(): void;
}

export function createSignFlowController(options: ControllerOptions): SignFlowController {
  const { engine, multisig, index, action, signer, signTransaction, onSettled, onPhase } = options;
  const store = options.store ?? defaultPendingStore;
  const now = options.now ?? Date.now;
  const behindRecheckDelaysMs = options.behindRecheckDelaysMs ?? BEHIND_RECHECK_DELAYS_MS;
  const postLandingDelaysMs = options.postLandingDelaysMs ?? POST_LANDING_DELAYS_MS;

  let current: Phase = { p: "checking" };
  let generation = 0;
  let ready: Prepared | null = null;
  let confirming = false;
  let holdingLock = false;
  let memoryOnlyOptIn = false;
  let alive = true;
  let awaitingStorage: PendingEntry | null = null;
  const statusController = new AbortController();
  let recheckTimer: ReturnType<typeof setTimeout> | undefined;

  function clearRecheckTimer(): void {
    if (recheckTimer !== undefined) {
      clearTimeout(recheckTimer);
      recheckTimer = undefined;
    }
  }

  function setPhase(next: BasePhase): void {
    const mode = store.storageMode({ memoryOnlyOptIn });
    const decorated: Phase =
      mode === "memoryFallback"
        ? { ...next, storageMode: "memoryFallback", storageNotice: STORAGE_UNAVAILABLE_NOTICE }
        : { ...next, storageMode: "persistent" };
    current = decorated;
    if (alive) onPhase(decorated);
  }

  function otherSignerFor(entry: PendingEntry): Address | undefined {
    return signer && entry.signer !== signer ? entry.signer : undefined;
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

  function showPersistBlocked(entry: PendingEntry, detail?: string): void {
    ready = null;
    setPhase({
      p: "blocked",
      read: entry.read ?? ("read" in current ? current.read : undefined),
      block: pendingPersistBlock({
        hasSignedTx: true,
        signature: entry.signature,
        detail,
      }),
    });
  }

  async function applyOutcome(entry: PendingEntry, promise: Promise<SettlementOutcome>, gen: number): Promise<void> {
    let outcome = await promise;
    if (entry.active === promise) entry.active = undefined;
    if (!alive || gen !== generation) return;
    // Only an open controller for this receipt may retire it. A second sheet
    // joining the same in-flight check can still display its verified result.
    if (outcome.kind !== "undecided" && !entry.settled) {
      if (!store.matchesReceipt(entry)) {
        outcome = { kind: "undecided", message: RECEIPT_CHANGED };
      } else {
        store.clear(entry, outcome.kind, now());
        entry.settled = true;
        if (outcome.kind === "confirmed" || outcome.kind === "failed") onSettled?.();
      }
    }
    if (outcome.kind === "undecided") entry.message = outcome.message;
    const otherSigner = otherSignerFor(entry);
    switch (outcome.kind) {
      case "preflightRefused":
        setPhase({
          p: "failed",
          read: entry.read,
          word: "Not sent",
          message: outcome.message,
          ...(otherSigner ? { otherSigner } : {}),
        });
        return;
      case "confirmed": {
        const confirmedSlot = outcome.status.slot;
        const at = now();
        const tryRefresh = async (attempt: number): Promise<void> => {
          if (!engine || !alive || gen !== generation) return;
          let retry = false;
          try {
            // Kept answers may predate the landing; each attempt reads the chain.
            forgetSharedReads();
            const after = await engine.read(multisig, index);
            if (!alive || gen !== generation) return;
            if (after.kind === "read") {
              // A matching slot can still carry a pre-vote account. Never show that
              // tally alongside a confirmed signature for the missing vote.
              const missingVote = (entry.action === "approve" && after.status === "active" && !after.approved.includes(entry.signer)) ||
                (entry.action === "reject" && after.status === "active" && !after.rejected.includes(entry.signer)) ||
                (entry.action === "cancel" && after.status === "approved" && !after.cancelled.includes(entry.signer));
              if (missingVote || (confirmedSlot > 0 && after.slot < confirmedSlot)) {
                retry = true;
              } else {
                if (otherSigner) {
                  setPhase({ p: "blocked", read: after, block: { kind: "closed", text: CLOSED.executed } });
                } else {
                  setPhase({ p: "done", read: entry.read ?? after, signature: entry.signature, at, after, refreshing: false });
                }
                if (attempt > 0) onSettled?.();
                return;
              }
            }
          } catch (e) {
            if (!alive || gen !== generation) return;
            retry = isEndpointBehindError(e);
          }
          if (!alive || gen !== generation) return;
          if (retry && attempt < postLandingDelaysMs.length) {
            if (!otherSigner) {
              setPhase({ p: "done", read: entry.read, signature: entry.signature, at, refreshing: true });
            }
            const delay = postLandingDelaysMs[attempt]!;
            clearRecheckTimer();
            recheckTimer = setTimeout(() => {
              recheckTimer = undefined;
              void tryRefresh(attempt + 1);
            }, delay);
            return;
          }
          if (!otherSigner && attempt > 0) {
            setPhase({ p: "done", read: entry.read, signature: entry.signature, at, refreshing: false });
          }
        };

        if (otherSigner) {
          setPhase({ p: "blocked", read: entry.read, block: { kind: "closed", text: CLOSED.executed } });
          if (engine) await tryRefresh(0);
          return;
        }
        setPhase({ p: "done", read: entry.read, signature: entry.signature, at });
        if (engine) await tryRefresh(0);
        return;
      }
      case "failed":
        setPhase({
          p: "failed",
          read: entry.read,
          word: "Failed",
          message: otherSigner ? OTHER_EXECUTE_FAILED : NETWORK_REFUSED,
          signature: entry.signature,
          ...(otherSigner ? { otherSigner } : {}),
        });
        return;
      case "expired":
        setPhase({
          p: "failed",
          read: entry.read,
          word: "Failed",
          message: otherSigner ? OTHER_EXECUTE_EXPIRED : TRANSACTION_EXPIRED,
          signature: entry.signature,
          ...(otherSigner ? { otherSigner } : {}),
        });
        return;
      case "undecided":
        setPhase({
          p: "unsettled",
          read: entry.read,
          signature: entry.signature,
          message: otherSigner
            ? `Another member's execute is still unsettled. ${outcome.message}`
            : outcome.message,
          ...(otherSigner ? { otherSigner } : {}),
        });
        return;
    }
  }

  const RECEIPT_CHANGED = "The saved receipt changed or is unavailable. Check site storage and reopen the proposal status.";
  const NETWORK_PENDING = "Couldn’t verify the network. Check both providers in Settings, then check this signature again.";
  const STATUS_PENDING = "Couldn’t verify this signature. Check its status again before trying another transaction.";

  /** Recovery only reads a signature. Only a newly authorized send may resubmit
   * its identical verified bytes during the bounded confirmation loop. */
  function startDecide(entry: PendingEntry, eng: SignEngine, signedB64?: string): Promise<SettlementOutcome> {
    const promise: Promise<SettlementOutcome> = (async () => {
      if (!store.matchesReceipt(entry)) return { kind: "undecided", message: RECEIPT_CHANGED };
      if (signedB64 !== undefined) {
        if (options.reviewCurrent && !options.reviewCurrent()) {
          return { kind: "preflightRefused", message: "Your wallet connection changed. Nothing was sent. Review the proposal again." };
        }
        // The lock release is asynchronous. A change while it resolves must
        // still stop this first send. Receipt recovery never takes this path.
        const problem = entry.read && releaseProblem(entry.read);
        if (problem) return { kind: "preflightRefused", message: problem };
        let refused: string | undefined;
        try {
          // An RPC response cannot replace the signature the wallet actually signed.
          await eng.send(signedB64);
        } catch (e) {
          if (isDefinitePreflightRefusal(e)) refused = plain(e);
          // A timeout or ambiguous response still needs a status lookup.
        }
        // A provider can change clusters during the initial send.
        if (options.recovery) {
          try { await options.recovery.verify(); }
          catch { return { kind: "undecided", message: NETWORK_PENDING }; }
        }
        if (!alive || !store.matchesReceipt(entry)) return { kind: "undecided", message: RECEIPT_CHANGED };
        if (refused !== undefined) return { kind: "preflightRefused", message: refused };
      }
      let decision: SignatureDecision;
      try {
        decision = await decideSignature(eng, entry.signature, entry.lastValidBlockHeight,
          { ...(signedB64 !== undefined ? { signedB64 } : {}), signal: statusController.signal });
      } catch { return { kind: "undecided", message: STATUS_PENDING }; }
      if (decision.state === "undecided") return { kind: "undecided", message: decision.message };
      if (decision.state !== "expired") {
        const status = decision.status;
        if (status.signature !== entry.signature ||
            (status.confirmationStatus !== "confirmed" && status.confirmationStatus !== "finalized") ||
            (decision.state === "confirmed" ? status.err !== null : !status.err)) {
          return { kind: "undecided", message: STATUS_PENDING };
        }
      }
      // Height, failure and success are meaningful only on the original network.
      if (options.recovery) {
        try { await options.recovery.verify(); }
        catch { return { kind: "undecided", message: NETWORK_PENDING }; }
      }
      return decision.state === "expired" ? { kind: "expired" } : { kind: decision.state, status: decision.status };
    })();
    entry.active = promise;
    return promise;
  }

  async function checkPending(entry: PendingEntry, gen: number): Promise<void> {
    if (!engine) return;
    ready = null;
    const otherSigner = otherSignerFor(entry);
    setPhase({
      p: "sending",
      read: entry.read,
      signature: entry.signature,
      ...(otherSigner ? { otherSigner } : {}),
    });
    const promise = entry.active ?? startDecide(entry, engine);
    await applyOutcome(entry, promise, gen);
  }

  // Storage keys stay shared with older tabs. A height check is only meaningful on the
  // original cluster, even if the same key, proposal index and member exist on both.
  let legacyChoice: Sig | undefined;
  function recoveryAllowed(entry: PendingEntry): boolean {
    const scope = options.recovery;
    const label = (network: Network) => network === "devnet" ? "Devnet" : "Mainnet";
    ready = null;
    if (entry.network && entry.network !== scope?.network) {
      setPhase({ p: "blocked", block: {
        kind: "pendingNetwork", title: "Check the original network",
        detail: `This proposal has a pending signature on ${label(entry.network)}. Switch to ${label(entry.network)} in Settings to check it.`,
      } });
      return false;
    }
    if (entry.unsentSignedB64 !== undefined && (otherSignerFor(entry) || entry.action !== action)) {
      setPhase({ p: "blocked", block: {
        kind: "pendingNetwork", title: "Return to the original review",
        detail: "A different wallet or action has a signature waiting in this tab. Reopen the original review to continue.",
      } });
      return false;
    }
    if (!entry.network && scope && legacyChoice !== entry.signature) {
      const name = label(scope.network);
      setPhase({ p: "blocked", block: {
        kind: "pendingNetwork", title: "Which network was used?",
        detail: `This older receipt has no network label. Only check it here if it was signed on ${name}. Otherwise switch networks in Settings. This check sends no transaction.`,
        choice: { signature: entry.signature, label: `Signed on ${name} · Check status` },
      } });
      return false;
    }
    return true;
  }

  async function verifyRecovery(gen: number): Promise<boolean> {
    if (options.recovery) {
      try {
        await options.recovery.verify();
      } catch {
        if (alive && gen === generation) {
          setPhase({ p: "blocked", block: {
            kind: "pendingNetwork", title: "Couldn’t verify the network",
            detail: "Check both providers in Settings. Your signature is still pending.",
          } });
        }
        return false;
      }
    }
    return alive && gen === generation;
  }

  async function showPendingEntry(entry: PendingEntry, gen: number): Promise<void> {
    if (!recoveryAllowed(entry)) return;
    if (entry.unsentSignedB64 !== undefined) {
      showPersistBlocked(entry);
      return;
    }
    // Reopening an active send joins its original network check without starting another.
    if (!entry.active && options.recovery) {
      setPhase({ p: "checking" });
      if (!await verifyRecovery(gen)) return;
    }
    await checkPending(entry, gen);
  }

  function scheduleCheckRecheck(gen: number, behindAttempt: number, read?: SigningRead): void {
    ready = null;
    setPhase({ p: "checking", read });
    const delay = behindRecheckDelaysMs[behindAttempt]!;
    clearRecheckTimer();
    recheckTimer = setTimeout(() => {
      recheckTimer = undefined;
      if (!alive || gen !== generation) return;
      void check(gen, behindAttempt + 1).then((r) => {
        if (!r || !alive || gen !== generation) return;
        ready = r;
        setPhase({ p: "ready", read: r.read });
      });
    }, delay);
  }

  async function check(gen: number, behindAttempt = 0): Promise<Prepared | null> {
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
      if (!live()) return null;
      if (isEndpointBehindError(e) && behindAttempt < behindRecheckDelaysMs.length) {
        scheduleCheckRecheck(gen, behindAttempt, "read" in current ? current.read : undefined);
        return null;
      }
      setPhase({ p: "error", message: plain(e) });
      return null;
    }
    const batchProblem = read.txKind === "batch" && releaseProblem(read);
    if (batchProblem) {
      setPhase({ p: "blocked", read, block: { kind: "closed", text: batchProblem } });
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
      if (isEndpointBehindError(e) && behindAttempt < behindRecheckDelaysMs.length) {
        scheduleCheckRecheck(gen, behindAttempt, read);
        return null;
      }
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
    clearRecheckTimer();
    const lookup = store.lookup(multisig, index, action, signer, now());
    if (lookup.status === "corrupt") {
      generation++;
      if (!holdingLock) confirming = false;
      blockCorrupt(lookup.reason, "read" in current ? current.read : undefined);
      return;
    }
    if (lookup.status === "found") {
      const gen = ++generation;
      await showPendingEntry(lookup.entry, gen);
      return;
    }
    const gen = ++generation;
    ready = null;
    if (!holdingLock) confirming = false;
    const prevRead = "read" in current ? current.read : undefined;
    setPhase({ p: "checking", read: prevRead });
    if (!holdingLock && (await store.isLockedElsewhere(multisig, index, action, signer, now()))) {
      if (!alive || gen !== generation) return;
      setPhase({ p: "blocked", read: prevRead, block: signingInOtherTabBlock() });
      return;
    }
    if (!alive || gen !== generation) return;
    const r = await check(gen);
    if (!r || !alive || gen !== generation) return;
    ready = r;
    setPhase({ p: "ready", read: r.read });
  }

  type LockedAction =
    | { kind: "none" }
    | { kind: "checkPending"; entry: PendingEntry }
    | { kind: "broadcast"; entry: PendingEntry; signedB64: string; read?: SigningRead };

  // Every signed instruction refers to the particular proposal we showed.
  // Recheck it before sending, including a retry after storage was unavailable.
  async function proposalCurrent(read: SigningRead | undefined, stillOwned: () => boolean): Promise<boolean> {
    if (!read || !engine || !signer) return false;
    try {
      const latest = await engine.read(multisig, index);
      return latest.kind === "read" && !blockFor(action, latest, signer, now()) &&
        sameShown(action, read, latest) && stillOwned();
    } catch {
      return false;
    }
  }

  function releaseProblem(read: SigningRead) {
    if (read.txKind === "batch") {
      // The registry can only rule a signer out. On-chain voter permissions and
      // the active wallet are checked independently, including after handoff.
      const observed = options.recovery ? previousAgents({ network: options.recovery.network, multisig }) : [];
      try {
        if (!signer || observed.includes(signer) || options.grantReview?.(read)?.known.includes(signer)) {
          return "Only a human voting member can reject or cancel a batch. Switch wallets to continue.";
        }
      } catch { return "Couldn’t verify the current wallet. Review the batch again."; }
    }
    return accessProblem(action, read, current => {
      const review = options.grantReview?.(current);
      if (!review || !options.recovery) return review ?? null;
      // A registration observed elsewhere in this tab can predate the
      // screen's next render. This check only adds to the local deny list.
      const observed = previousAgents({ network: options.recovery.network, multisig });
      return { ...review, known: [...review.known, ...observed] };
    });
  }

  function accessChanged(read: SigningRead) {
    const message = releaseProblem(read);
    if (!message) return false;
    ready = null;
    setPhase({ p: "failed", read, word: "Not sent", message });
    return true;
  }

  function reviewChanged(read?: SigningRead) {
    ready = null;
    setPhase({ p: "failed", read, word: "Not sent",
      message: "The proposal or signing details changed, or could not be verified. Review the proposal again." });
  }

  async function retryPersistAndBroadcast(entry: PendingEntry, opts: { allowMemoryOnly: boolean }): Promise<void> {
    if (confirming || !engine || !signer) return;
    const signedB64 = entry.unsentSignedB64;
    if (!signedB64 || !recoveryAllowed(entry)) return;
    clearRecheckTimer();
    const gen = ++generation;
    confirming = true;

    try {
      const lockResult = await store.withCrossTabLock<LockedAction>(
        multisig,
        index,
        action,
        signer,
        { allowMemoryOnly: opts.allowMemoryOnly, nowMs: now() },
        async (stillOwned): Promise<LockedAction> => {
          holdingLock = true;
          try {
            if (!alive || gen !== generation) return { kind: "none" };
            const lockedLookup = store.lookup(multisig, index, action, signer, now());
            if (lockedLookup.status === "corrupt") {
              blockCorrupt(lockedLookup.reason, entry.read);
              return { kind: "none" };
            }
            if (lockedLookup.status === "found" && lockedLookup.entry.signature !== entry.signature) {
              store.discardUnsent(entry);
              return { kind: "checkPending", entry: lockedLookup.entry };
            }
            // Never revive a previous wallet prompt's consent to grant authority.
            if (entry.read && (entry.read.txKind === "batch" || grantKeys(action, entry.read)?.length !== 0)) {
              store.discardUnsent(entry);
              entry.unsentSignedB64 = undefined;
              reviewChanged(entry.read);
              return { kind: "none" };
            }
            const stable = await proposalCurrent(entry.read, stillOwned);
            if (!await verifyRecovery(gen)) return { kind: "none" };
            if (!alive || gen !== generation) return { kind: "none" };
            if (!stable || !stillOwned()) {
              store.discardUnsent(entry);
              entry.unsentSignedB64 = undefined;
              reviewChanged(entry.read);
              return { kind: "none" };
            }

            if (opts.allowMemoryOnly) {
              memoryOnlyOptIn = true;
              entry.persisted = false;
              entry.unsentSignedB64 = undefined;
              return { kind: "broadcast", entry, signedB64, read: entry.read };
            }

            const writeRes = store.set(entry, { allowMemoryOnly: false });
            if (writeRes.status === "conflict") {
              return { kind: "checkPending", entry: writeRes.existing };
            }
            if (writeRes.status === "failed") {
              showPersistBlocked(
                entry,
                writeRes.corrupt
                  ? `${writeRes.reason} Your signed transaction was not sent and is held in memory. Restore storage and retry saving, or continue in memory-only mode.`
                  : `Browser storage failed to save the lock (${writeRes.reason}). Your signed transaction was not sent and is held in memory. Retry saving to send it, or continue in memory-only mode.`,
              );
              return { kind: "none" };
            }
            entry.unsentSignedB64 = undefined;
            return { kind: "broadcast", entry, signedB64, read: entry.read };
          } finally {
            holdingLock = false;
          }
        },
      );

      if (!alive || gen !== generation) return;
      if (lockResult.status === "contended") {
        setPhase({ p: "blocked", read: entry.read, block: signingInOtherTabBlock() });
        return;
      }
      if (lockResult.status === "storageError") {
        showPersistBlocked(
          entry,
          `Browser storage failed to acquire the signing lock (${lockResult.reason}). Your signed transaction was not sent and is held in memory. Retry saving to send it, or continue in memory-only mode.`,
        );
        return;
      }
      if (lockResult.value.kind === "checkPending") {
        const nextGen = ++generation;
        await showPendingEntry(lockResult.value.entry, nextGen);
        return;
      }
      if (lockResult.value.kind === "broadcast") {
        const { entry: readyEntry, signedB64: rawB64, read } = lockResult.value;
        setPhase({ p: "sending", read, signature: readyEntry.signature });
        const promise = startDecide(readyEntry, engine, rawB64);
        await applyOutcome(readyEntry, promise, gen);
      }
    } finally {
      confirming = false;
    }
  }

  async function confirm(): Promise<void> {
    if (confirming || !engine || !signer) return;
    const initialLookup = store.lookup(multisig, index, action, signer, now());
    if (initialLookup.status === "corrupt") {
      blockCorrupt(initialLookup.reason, ready?.read ?? ("read" in current ? current.read : undefined));
      return;
    }
    if (initialLookup.status === "found") {
      const gen = ++generation;
      await showPendingEntry(initialLookup.entry, gen);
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
    const trading = !!r.read.swap && action !== "reject" && action !== "cancel";
    const allowMemoryOnly = memoryOnlyOptIn || store.storageMode({ memoryOnlyOptIn }) === "memoryFallback";

    try {
      const lockResult = await store.withCrossTabLock<LockedAction>(
        multisig,
        index,
        action,
        signer,
        { allowMemoryOnly, nowMs: now() },
        async (stillOwned): Promise<LockedAction> => {
          holdingLock = true;
          try {
            if (!alive || gen !== generation) return { kind: "none" };

            // 1. Inside the exclusive cross-tab lock, read browser storage first.
            const lockedLookup = store.lookup(multisig, index, action, signer, now());
            if (lockedLookup.status === "corrupt") {
              blockCorrupt(lockedLookup.reason, r!.read);
              return { kind: "none" };
            }
            if (lockedLookup.status === "found") {
              return { kind: "checkPending", entry: lockedLookup.entry };
            }

            // 2. Before ANY wallet request, unconditionally re-read the proposal from both endpoints
            //    and refuse when the chain already shows this member's approval, execution, mismatch,
            //    unknown instruction, or any change from what was shown.
            if (trading || now() - r!.at > FRESH_MS) {
              const shown = r!.read;
              r = await check(gen);
              if (!r || !alive || gen !== generation) return { kind: "none" };
              ready = r;
              const postBlock = blockFor(action, r.read, signer, now());
              if (postBlock) {
                ready = null;
                setPhase({ p: "blocked", read: r.read, block: postBlock });
                return { kind: "none" };
              }
              if (!sameShown(action, shown, r.read)) {
                setPhase({ p: "ready", read: r.read, changed: true });
                return { kind: "none" };
              }
            } else {
              let fresh: SigningRead;
              try {
                const freshResult = await engine.read(multisig, index);
                if (!alive || gen !== generation) return { kind: "none" };
                if (freshResult.kind === "mismatch") {
                  ready = null;
                  setPhase({ p: "blocked", block: { kind: "endpoints" } });
                  return { kind: "none" };
                }
                fresh = freshResult;
              } catch (e) {
                if (alive && gen === generation) {
                  if (isEndpointBehindError(e) && behindRecheckDelaysMs.length > 0) {
                    scheduleCheckRecheck(gen, 0, r!.read);
                  } else {
                    setPhase({ p: "error", message: plain(e) });
                  }
                }
                return { kind: "none" };
              }
              const freshBlock = blockFor(action, fresh, signer, now());
              if (freshBlock) {
                ready = null;
                setPhase({ p: "blocked", read: fresh, block: freshBlock });
                return { kind: "none" };
              }
              if (!sameShown(action, r!.read, fresh)) {
                const rebuilt = await check(gen);
                if (!rebuilt || !alive || gen !== generation) return { kind: "none" };
                ready = rebuilt;
                setPhase({ p: "ready", read: rebuilt.read, changed: true });
                return { kind: "none" };
              }
              r = { ...r!, read: fresh };
            }

            const { read, prepared, bytes } = r;

            // Only the original, locally built, unsigned packet goes to simulation. Never send
            // a wallet signature to an endpoint until every final check and the durable lock pass.
            const swapIsCurrent = async (afterWallet: boolean) => {
              try {
                if (!engine.checkSwap || !options.validateSwap) return false;
                const candidate = afterWallet ? await engine.read(multisig, index) : read;
                if (candidate.kind !== "read" || !candidate.swap || !sameShown(action, read, candidate) ||
                    blockFor(action, candidate, signer, now()) || !alive || gen !== generation) return false;
                if (afterWallet) await candidate.swap.simulate(signer);
                await engine.checkSwap(candidate, prepared);
                return alive && gen === generation && await options.validateSwap(candidate) &&
                  alive && gen === generation && stillOwned();
              } catch { return false; }
            };
            const stopSwap = () => {
              if (!alive || gen !== generation) return;
              ready = null;
              setPhase({ p: "failed", read, word: "Not sent",
                message: "The swap, market, or network could not be verified. Review the proposal again." });
            };
            if (trading && !await swapIsCurrent(false)) {
              stopSwap();
              return { kind: "none" };
            }

            // 3. Re-verify cross-tab lock ownership (after async RPC read) and verify persistent
            //    storage can accept a pending record BEFORE opening the wallet.
            if (!stillOwned()) {
              ready = null;
              setPhase({ p: "blocked", read, block: signingInOtherTabBlock() });
              return { kind: "none" };
            }
            if (!allowMemoryOnly) {
              const preWrite = store.preflightWrite(action, { memoryOnlyOptIn });
              if (!preWrite.ok) {
                setPhase({
                  p: "blocked",
                  read,
                  block: pendingPersistBlock({
                    hasSignedTx: false,
                    detail: `Could not write to browser storage (${preWrite.reason}). Free storage space and try again, or continue in memory-only mode.`,
                  }),
                });
                return { kind: "none" };
              }
            }

            const grantsAccess = grantKeys(action, read)?.length !== 0;
            const guardAccess = grantsAccess || read.txKind === "batch";
            if (guardAccess && accessChanged(read)) return { kind: "none" };

            // A changed price warning must be reviewed again. This check never supplies transaction bytes.
            if (options.beforeWallet && !options.beforeWallet(read)) {
              ready = r;
              setPhase({ p: "ready", read, priceChanged: true });
              return { kind: "none" };
            }

            // 4. Open wallet while holding the exclusive cross-tab lock.
            setPhase({ p: "wallet", read });
            let signed: Uint8Array;
            try {
              const transaction = VersionedTransaction.deserialize(bytes);
              // The wallet boundary verifies both networks asynchronously. Guard every
              // signing handoff so an expired, superseded, or newly flagged review
              // stops the exact packet at handoff.
              bindTransactionGuard(transaction, () => alive && generation === gen &&
                stillOwned() && (!guardAccess || !releaseProblem(read)) && (options.beforeWallet?.(read) ?? true));
              const out = await signTransaction(transaction);
              signed = out.serialize();
            } catch (e) {
              if (!alive || gen !== generation) return { kind: "none" };
              setPhase({ p: "failed", read, word: "Not sent", message: walletClosed(e) ? WALLET_CLOSED : plain(e) });
              return { kind: "none" };
            }
            if (!alive || gen !== generation) return { kind: "none" };

            // 5. Verify signed transaction before persisting or broadcasting.
            const verified = verifySignedTransaction(bytes, signed, signer);
            if (!verified.ok) {
              setPhase({ p: "failed", read, word: "Not sent", message: TX_REFUSAL_MESSAGES.declarationMismatch });
              return { kind: "none" };
            }

            if (trading && (!await swapIsCurrent(true) || options.beforeWallet && !options.beforeWallet(read))) {
              stopSwap();
              return { kind: "none" };
            }

            if (!trading) {
              const stable = await proposalCurrent(read, stillOwned);
              if (!alive || gen !== generation) return { kind: "none" };
              // Swap review already verifies both providers in validateSwap.
              if (stable && options.recovery) {
                try { await options.recovery.verify(); }
                catch {
                  if (alive && gen === generation) {
                    ready = null;
                    setPhase({ p: "failed", read, word: "Not sent",
                      message: "Couldn’t verify the network. Check both providers in Settings and review the proposal again." });
                  }
                  return { kind: "none" };
                }
              }
              if (!alive || gen !== generation) return { kind: "none" };
              if (guardAccess && accessChanged(read)) return { kind: "none" };
              if (!stable || !stillOwned() || options.beforeWallet && !options.beforeWallet(read)) {
                reviewChanged(read);
                return { kind: "none" };
              }
            }

            // 6. Persist verified pending record BEFORE releasing the cross-tab lock and BEFORE broadcast.
            ready = null;
            const signedB64 = b64(signed);
            const entry: PendingEntry = {
              multisig,
              index,
              action,
              signer,
              signature: verified.signature,
              lastValidBlockHeight: prepared.lastValidBlockHeight,
              createdAt: now(),
              ...(options.recovery ? { network: options.recovery.network } : {}),
              read,
              unsentSignedB64: signedB64,
            };
            const writeRes = store.set(entry, { allowMemoryOnly });
            if (writeRes.status === "failed" && (trading || guardAccess)) {
              // A delayed storage retry must not release a signature after its market, policy or grant check.
              store.discardUnsent(entry);
              entry.unsentSignedB64 = undefined;
              setPhase({ p: "blocked", read, block: pendingPersistBlock({
                hasSignedTx: false, detail: read.txKind === "batch"
                  ? "Storage could not save your vote. Nothing was sent. Review the batch again."
                  : grantsAccess
                  ? "Storage could not save this permission change. Nothing was sent. Review the proposal again."
                  : "Storage could not save the swap. Nothing was sent. Review it again to retry.",
              }) });
              return { kind: "none" };
            }
            if (writeRes.status === "conflict") {
              return { kind: "checkPending", entry: writeRes.existing };
            }
            if (writeRes.status === "failed") {
              if (options.reviewCurrent) awaitingStorage = entry;
              showPersistBlocked(
                entry,
                writeRes.corrupt
                  ? `${writeRes.reason} Your signed transaction was not sent and is held in memory. Restore storage and retry saving, or continue in memory-only mode.`
                  : `Browser storage failed to save the lock (${writeRes.reason}). Your signed transaction was not sent and is held in memory. Retry saving to send it, or continue in memory-only mode.`,
              );
              return { kind: "none" };
            }
            entry.unsentSignedB64 = undefined;
            return { kind: "broadcast", entry, signedB64, read };
          } finally {
            holdingLock = false;
          }
        },
      );

      if (!alive || gen !== generation) return;

      if (lockResult.status === "contended") {
        ready = null;
        setPhase({ p: "blocked", read: r.read, block: signingInOtherTabBlock() });
        return;
      }
      if (lockResult.status === "storageError") {
        setPhase({
          p: "blocked",
          read: r.read,
          block: pendingPersistBlock({
            hasSignedTx: false,
            detail: `Could not acquire signing lock in browser storage (${lockResult.reason}). Free storage space and try again, or continue in memory-only mode.`,
          }),
        });
        return;
      }

      if (lockResult.value.kind === "checkPending") {
        const nextGen = ++generation;
        await showPendingEntry(lockResult.value.entry, nextGen);
        return;
      }

      if (lockResult.value.kind === "broadcast") {
        const { entry, signedB64, read } = lockResult.value;
        setPhase({ p: "sending", read, signature: entry.signature });
        const promise = startDecide(entry, engine, signedB64);
        await applyOutcome(entry, promise, gen);
      }
    } finally {
      confirming = false;
    }
  }

  async function retry(): Promise<void> {
    if (current.p === "sending") return;
    // The user's choice applies to this particular older signature and this controller only.
    if (current.p === "blocked" && current.block.kind === "pendingNetwork" && current.block.choice) {
      legacyChoice = current.block.choice.signature;
      await start();
      return;
    }
    if (engine && signer) {
      const lookup = store.lookup(multisig, index, action, signer, now());
      if (lookup.status === "found" && lookup.entry.unsentSignedB64 !== undefined) {
        await retryPersistAndBroadcast(lookup.entry, { allowMemoryOnly: false });
        return;
      }
    }
    await start();
  }

  async function continueMemoryOnly(): Promise<void> {
    if (current.p === "sending" || !engine || !signer) return;
    const lookup = store.lookup(multisig, index, action, signer, now());
    if (lookup.status === "found" && lookup.entry.unsentSignedB64 !== undefined) {
      await retryPersistAndBroadcast(lookup.entry, { allowMemoryOnly: true });
      return;
    }
    memoryOnlyOptIn = true;
    await start();
  }

  const watched = signer ? watchedStorageKeys(multisig, index, action, signer) : null;
  const onStorage = (e: StorageEvent) => {
    if (!alive || !watched || confirming) return;
    if (e.key !== null && !watched.has(e.key)) return;
    if (
      current.p === "ready" ||
      (current.p === "blocked" &&
        (current.block.kind === "pendingCorrupt" || current.block.kind === "pendingNetwork" ||
          current.block.kind === "signingInOtherTab"))
    ) {
      void start();
    }
  };
  if (watched && typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("storage", onStorage);
  }

  function dispose(): void {
    // A storage retry can reuse an unsent response only in its original review.
    // An accepted or uncertain submission has no unsent bytes and keeps its receipt.
    if (awaitingStorage?.unsentSignedB64) {
      store.discardUnsent(awaitingStorage);
      awaitingStorage.unsentSignedB64 = undefined;
    }
    alive = false;
    statusController.abort();
    generation++;
    clearRecheckTimer();
    if (watched && typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("storage", onStorage);
    }
  }

  return {
    phase: () => current,
    start,
    confirm,
    retry,
    continueMemoryOnly,
    dispose,
  };
}
