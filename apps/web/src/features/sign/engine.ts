/**
 * The signing engine: everything the sign sheet does before, during and after a wallet request,
 * on this device, over the `Rpc` contract. The live chain and the local chain of development
 * builds run this same code; only the `Rpc` behind it differs.
 *
 * Order (PLAN 3.3): read the Multisig, Proposal and transaction account from both endpoints and
 * compare; read every lookup table the message names from the same pair and check each is a live
 * table of the lookup-table program at its own address; for a config transaction, read the
 * squadron's spending limits through both endpoints; read the Clock from both endpoints under the
 * Clock rule of `@opensquadron/solana`; decode the payload the transaction account stores and show
 * it; build the transaction on the device; check it with `verifyPrepared` against what was shown;
 * for an execute, the builder simulates the real execute and fails closed. Only then does the hold
 * unlock.
 */
import type { AddressLookupTableAccount } from "@solana/web3.js";
import type {
  AccountInfo, Address, DecodedAction, OuterPrelude, PreparedTx, ProposalStatus, ReadOptions, Rpc, RiskFlag, Sig, SignatureStatus,
  SpendingLimitView, SquadronSnapshot, U64,
} from "@opensquadron/contracts";
import { isTransactionExpiredError, RpcError, signingLookupTable } from "@opensquadron/solana";
import type { BlockhashExpiryDecision, ClockRead } from "@opensquadron/solana";
import {
  createSquadsConfigBuilders,
  createSquadsWriteBuilders,
  decodeSquadsAccount,
  loadSpendingLimitsVerified,
  proposalStatus,
  squadronSnapshot,
  TimeLockNotReleased,
} from "@opensquadron/squads";
import { decodeTransactionAccount, proposalPda, transactionPda, vaultPda } from "@opensquadron/txcheck";
import type { TransactionAccount } from "@opensquadron/txcheck";

export const CLOCK_SYSVAR: Address = "SysvarC1ock11111111111111111111111111111111";

/** What the person can choose in the sheet. Each has its own intent (contracts `SignAction`). */
export type SheetAction = "approve" | "reject" | "cancel" | "execute" | "approveAndExecute";

export const SHEET_ACTIONS: readonly SheetAction[] = ["approve", "reject", "cancel", "execute", "approveAndExecute"];

/**
 * The decoder the sheet renders with. It receives exactly the bytes the intent hashes. `rpc` and
 * `minContextSlot` let it read token mints and accounts from both endpoints for exact amounts.
 */
export type PayloadDecoder = (
  tx: TransactionAccount,
  tables: readonly AddressLookupTableAccount[],
  context: {
    transaction: AccountInfo;
    snapshot: SquadronSnapshot;
    rpc: Rpc;
    minContextSlot: number;
    /** True only when the squadron's spending limits were enumerated and verified across both endpoints. */
    spendingLimitsVerified?: boolean;
  },
) => { actions: DecodedAction[]; flags: RiskFlag[] } | Promise<{ actions: DecodedAction[]; flags: RiskFlag[] }>;

/** The Clock from both endpoints under the Clock rule (`SolanaRpc.readClock`). */
export type ClockReader = { readClock(o?: ReadOptions): Promise<ClockRead> };

/** The signing client: the two-endpoint `Rpc` and its Clock read. */
export type SigningRpc = Rpc & ClockReader;

/** The proposal as this device read it from both endpoints, and the payload it decoded. */
export interface SigningRead {
  kind: "read";
  endpoints: [string, string];
  slot: number;
  multisig: Address;
  index: U64;
  txKind: "vault" | "config";
  status: ProposalStatus;
  stale: boolean;
  statusAt: number;
  executableAt?: number;
  threshold: number;
  timeLockSec: number;
  rejectCutoff: number;
  voters: Address[];
  executors: Address[];
  approved: Address[];
  rejected: Address[];
  cancelled: Address[];
  /** Vault the payload runs as; null for a config transaction. */
  vaultIndex: number | null;
  vault: Address | null;
  actions: DecodedAction[];
  flags: RiskFlag[];
  /** The bytes that were decoded and shown: what the intent's payload hash covers. */
  payload: Uint8Array;
  /** The transaction account as read: evidence for `verifyPrepared`. */
  transactionAccount: Uint8Array;
  /** Chain time from the verified Clock, in ms, and the local time it was read at. */
  chainNow: number;
  readAt: number;
}

export interface EndpointMismatch {
  kind: "mismatch";
  endpoints: [string, string];
}

export type PrepareFailure =
  | { kind: "mismatch" }
  | { kind: "executeCheck"; message: string }
  | { kind: "locked"; releaseAt: number }
  | { kind: "error"; message: string };

export class PrepareError extends Error {
  readonly failure: PrepareFailure;
  constructor(failure: PrepareFailure) {
    super("message" in failure ? failure.message : failure.kind);
    this.name = "PrepareError";
    this.failure = failure;
  }
}

/** Maximum block-height or slot gap allowed between both endpoints when agreeing on expiry. */
export const MAX_EXPIRY_HEIGHT_GAP = 150;

/**
 * Bounded interval between re-sends of the identical signed transaction bytes while awaiting
 * confirmation. Solana leaders hold 4 consecutive slots (~1.6 s), so 2 s targets a fresh leader
 * window on each attempt while staying well below RPC proxy and public endpoint rate limits.
 */
export const DEFAULT_RESEND_INTERVAL_MS = 2_000;

/**
 * Default confirmation ceiling across both endpoints (120 s). A Solana blockhash lasts ~150 blocks
 * (~60–90 s normally, up to ~110 s under skip-rate variance), so 120 s allows the two-endpoint
 * expiry rule to observe `lastValidBlockHeight` passing rather than timing out prematurely.
 */
export const DEFAULT_CONFIRM_TIMEOUT_MS = 120_000;

/** Default poll interval for live two-endpoint signature status checks (2 s). */
export const LIVE_POLL_INTERVAL_MS = 2_000;

/** Default interval between live two-endpoint block-height expiry checks (4 s). */
export const LIVE_EXPIRY_POLL_INTERVAL_MS = 4_000;

/** Per-request timeout for live broadcast and signature/expiry status checks (8 s). */
export const LIVE_SEND_POLL_RPC_TIMEOUT_MS = 8_000;

export interface BroadcastStats {
  /** Number of re-send rounds attempted while awaiting confirmation (after the first send). */
  resendRounds: number;
  /** Number of individual endpoint re-send attempts accepted after the first send. */
  resendAccepted: number;
  /** Number of re-send errors ignored after the first send (counted, never shown). */
  resendErrors: number;
  /** True when the secondary endpoint refused `sendTransaction` as unsupported and was skipped thereafter. */
  secondaryUnsupported: boolean;
}

export interface DecideSignatureOptions {
  /** Identical signed wire transaction bytes (base64) to re-send at `resendIntervalMs` until decided. */
  signedB64?: string;
}

export type SignatureDecision =
  | { state: "confirmed"; status: SignatureStatus; broadcast?: BroadcastStats }
  | { state: "failed"; status: SignatureStatus; broadcast?: BroadcastStats }
  | { state: "expired"; blockHeight?: number; slot?: number; broadcast?: BroadcastStats }
  | { state: "undecided"; message: string; broadcast?: BroadcastStats };

export interface SignEngine {
  /** A fresh two-endpoint read of one proposal. */
  read(multisig: Address, index: U64): Promise<SigningRead | EndpointMismatch>;
  /** Builds the transaction for an action on this device. Never signs or sends. */
  prepare(action: SheetAction, read: SigningRead, member: Address): Promise<PreparedTx>;
  /** Sends signed bytes to the primary endpoint and, when it accepts `sendTransaction`, to the secondary. */
  send(signedB64: string): Promise<Sig>;
  /** Polls until confirmed, failed, or the blockhash expires; re-sending identical signed bytes runs alongside `decideSignature`. */
  confirm(signature: Sig, lastValidBlockHeight: number): Promise<SignatureStatus>;
  /** Decides signature status from both endpoints: confirmed, failed, expired, or still undecided. Re-sends `options.signedB64` at a bounded interval until decided. */
  decideSignature?(signature: Sig, lastValidBlockHeight: number, options?: DecideSignatureOptions): Promise<SignatureDecision>;
}

function bytes(info: AccountInfo): Uint8Array {
  return Uint8Array.from(atob(info.dataB64), (c) => c.charCodeAt(0));
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export interface EngineOptions {
  rpc: SigningRpc;
  decode: PayloadDecoder;
  /**
   * One reader per endpoint of `rpc`'s pair, for spending-limit discovery and two-endpoint
   * signature status checks. A config proposal is decoded and built only with them.
   */
  readers?: readonly [Rpc, Rpc];
  /** Optional dedicated single-attempt status readers per endpoint for bounded confirmation polling. */
  statusReaders?: readonly [Rpc, Rpc];
  /** Optional two-endpoint blockhash expiry checker; defaults to `rpc.checkBlockhashExpiry` when present. */
  checkBlockhashExpiry?: (lastValidBlockHeight: number) => Promise<BlockhashExpiryDecision>;
  /** The permissionless outer prelude a venue needs before `vault_transaction_execute`, if any. */
  prelude?: (read: SigningRead) => Promise<OuterPrelude | undefined>;
  /** Primary single-attempt broadcast transport; defaults to `rpc.send(signedB64, { maxRetries: 0 })` while the engine handles bounded re-sending. */
  send?: (signedB64: string) => Promise<Sig>;
  /** Secondary single-attempt broadcast transport; tried alongside primary when it accepts `sendTransaction`. */
  sendSecondary?: (signedB64: string) => Promise<Sig>;
  /** Confirmation; defaults to polling signature statuses. */
  confirm?: (signature: Sig, lastValidBlockHeight: number) => Promise<SignatureStatus>;
  /** Max time to poll signature statuses before returning `undecided`. Defaults to 120 s. */
  confirmTimeoutMs?: number;
  /** Interval between signature status polls. Defaults to 500 ms (live engine uses 2 s). */
  pollIntervalMs?: number;
  /** Interval between two-endpoint block-height expiry checks. Defaults to `pollIntervalMs * 2`. */
  expiryPollIntervalMs?: number;
  /** Interval between re-sends of identical signed bytes while awaiting confirmation. Defaults to 2 s. */
  resendIntervalMs?: number;
  now?: () => number;
}

function sameEndpoints(a: readonly string[], b: readonly string[]): boolean {
  const norm = (list: readonly string[]) => list.map((e) => e.replace(/\/+$/, "")).sort().join("\n");
  return norm(a) === norm(b);
}

/** True for a two-endpoint disagreement raised by a read after the first one. */
export function isEndpointDisagreement(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  if (e.name === "SigningReadError" || (e as { code?: unknown }).code === "ENDPOINT_MISMATCH") return true;
  return /two independent endpoints must agree|endpoints did not match/i.test(e.message);
}

/** Combines signature-status outcomes from both independent endpoints; any disagreement, implausible height, or pending side stays undecided. */
export function combineSignatureDecisions(a: SignatureDecision, b: SignatureDecision): SignatureDecision {
  if (a.state === "confirmed" && b.state === "confirmed") return a;
  if (a.state === "failed" && b.state === "failed") return a;
  if (a.state === "expired" && b.state === "expired") {
    if (a.blockHeight !== undefined || b.blockHeight !== undefined) {
      if (
        !Number.isSafeInteger(a.blockHeight) ||
        !Number.isSafeInteger(b.blockHeight) ||
        (a.blockHeight as number) < 0 ||
        (b.blockHeight as number) < 0
      ) {
        return { state: "undecided", message: "Could not verify block height on both endpoints. Check status before trying again." };
      }
      if (Math.abs((a.blockHeight as number) - (b.blockHeight as number)) > MAX_EXPIRY_HEIGHT_GAP) {
        return { state: "undecided", message: "The two endpoints disagree on the current block height. Check status before trying again." };
      }
    }
    if (a.slot !== undefined || b.slot !== undefined) {
      if (
        !Number.isSafeInteger(a.slot) ||
        !Number.isSafeInteger(b.slot) ||
        (a.slot as number) < 0 ||
        (b.slot as number) < 0
      ) {
        return { state: "undecided", message: "Could not verify current slot on both endpoints. Check status before trying again." };
      }
      if (Math.abs((a.slot as number) - (b.slot as number)) > MAX_EXPIRY_HEIGHT_GAP) {
        return { state: "undecided", message: "The two endpoints disagree on the current slot. Check status before trying again." };
      }
      if (
        ((a.slot as number) > 0 && a.blockHeight !== undefined && a.blockHeight >= (a.slot as number)) ||
        ((b.slot as number) > 0 && b.blockHeight !== undefined && b.blockHeight >= (b.slot as number))
      ) {
        return { state: "undecided", message: "Reported block height is not plausible for the current slot. Check status before trying again." };
      }
    }
    return {
      state: "expired",
      ...(a.blockHeight !== undefined && b.blockHeight !== undefined ? { blockHeight: Math.min(a.blockHeight, b.blockHeight) } : {}),
      ...(a.slot !== undefined && b.slot !== undefined ? { slot: Math.min(a.slot, b.slot) } : {}),
    };
  }
  if (a.state !== "undecided" && b.state !== "undecided") {
    return { state: "undecided", message: "The two endpoints disagree on this transaction's status. Check again before taking action." };
  }
  return { state: "undecided", message: "Could not confirm this transaction on both endpoints yet. Check status before trying again." };
}

type ConfirmableRpc = Rpc & {
  confirm(signature: Sig, o?: { lastValidBlockHeight?: number; timeoutMs?: number; pollIntervalMs?: number }): Promise<SignatureStatus>;
};

type ExpiryCheckingRpc = Rpc & {
  checkBlockhashExpiry(lastValidBlockHeight: number, o?: ReadOptions): Promise<BlockhashExpiryDecision>;
};

function isConfirmable(rpc: Rpc): rpc is ConfirmableRpc {
  return typeof (rpc as Partial<ConfirmableRpc>).confirm === "function";
}

function hasExpiryCheck(rpc: Rpc): rpc is ExpiryCheckingRpc {
  return typeof (rpc as Partial<ExpiryCheckingRpc>).checkBlockhashExpiry === "function";
}

function isSendMethodUnsupported(e: unknown): boolean {
  if (e instanceof RpcError && e.code === -32601) return true;
  const status = (e as { status?: unknown } | null)?.status;
  if (typeof status === "number" && (status === 401 || status === 403 || status === 405)) return true;
  if (e instanceof Error && /method not (?:found|allowed)|sendTransaction.*(?:disabled|not supported|forbidden|refused)/i.test(e.message)) {
    return true;
  }
  return false;
}

function isDefiniteSendRefusal(e: unknown): boolean {
  if (!(e instanceof RpcError)) return false;
  if (e.retryable) return false;
  if (e.code !== -32002 && e.code !== -32003 && e.code !== -32602 && e.code !== -32601) return false;
  if (/already\s+been\s+processed/i.test(e.message)) return false;
  return true;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function classifySingleStatus(status: SignatureStatus | null): "confirmed" | "failed" | "pending" | "missing" {
  if (status === null) return "missing";
  if (status.err !== null) return "failed";
  if (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized") return "confirmed";
  return "pending";
}

export function createSignEngine({
  rpc,
  decode,
  readers,
  statusReaders,
  checkBlockhashExpiry,
  prelude,
  send,
  sendSecondary,
  confirm,
  confirmTimeoutMs = DEFAULT_CONFIRM_TIMEOUT_MS,
  pollIntervalMs = 500,
  expiryPollIntervalMs = pollIntervalMs * 2,
  resendIntervalMs = DEFAULT_RESEND_INTERVAL_MS,
  now = Date.now,
}: EngineOptions): SignEngine {
  const primarySender = send ?? ((signedB64: string) => rpc.send(signedB64, { maxRetries: 0 }));
  const secondarySender = sendSecondary;
  let secondaryUnsupported = false;

  async function broadcastFirstRound(signedB64: string): Promise<Sig> {
    if (!secondarySender || secondaryUnsupported) {
      return primarySender(signedB64);
    }
    const [primaryRes, secondaryRes] = await Promise.allSettled([
      primarySender(signedB64),
      secondarySender(signedB64),
    ]);
    if (secondaryRes.status === "rejected" && isSendMethodUnsupported(secondaryRes.reason)) {
      secondaryUnsupported = true;
    }
    if (primaryRes.status === "fulfilled") return primaryRes.value;
    if (secondaryRes.status === "fulfilled") return secondaryRes.value;
    const primaryErr = primaryRes.reason;
    const secondaryErr = secondaryRes.reason;
    const primaryDefinite = isDefiniteSendRefusal(primaryErr) || isSendMethodUnsupported(primaryErr);
    const secondaryDefinite = isDefiniteSendRefusal(secondaryErr) || isSendMethodUnsupported(secondaryErr);
    if (primaryDefinite && secondaryDefinite) {
      if (isDefiniteSendRefusal(primaryErr) && !(primaryErr instanceof RpcError && primaryErr.code === -32601)) throw primaryErr;
      if (isDefiniteSendRefusal(secondaryErr) && !(secondaryErr instanceof RpcError && secondaryErr.code === -32601)) throw secondaryErr;
      throw primaryErr;
    }
    throw !primaryDefinite ? primaryErr : secondaryErr;
  }
  async function read(multisig: Address, index: U64): Promise<SigningRead | EndpointMismatch> {
    try {
      return await readOnce(multisig, index);
    } catch (e) {
      if (!isEndpointDisagreement(e)) throw e;
      return { kind: "mismatch", endpoints: ["", ""] };
    }
  }

  async function readOnce(multisig: Address, index: U64): Promise<SigningRead | EndpointMismatch> {
    const i = BigInt(index);
    const proposal = proposalPda(multisig, i);
    const transaction = transactionPda(multisig, i);
    const result = await rpc.readVerified([multisig, proposal, transaction]);
    const endpoints: [string, string] = [result.read.endpoints[0] ?? "", result.read.endpoints[1] ?? ""];
    if (!result.read.match) return { kind: "mismatch", endpoints };
    if (!endpoints[0] || !endpoints[1] || endpoints[0] === endpoints[1]) throw new Error("The two endpoints are the same");
    const [mInfo, pInfo, tInfo] = result.accounts;
    if (!mInfo || !pInfo || !tInfo) throw new Error("The proposal was not found on both endpoints");
    if (mInfo.address !== multisig || pInfo.address !== proposal || tInfo.address !== transaction) {
      throw new Error("The endpoints answered for other accounts");
    }
    const minContextSlot = Math.min(...result.read.accounts.map((a) => a.slot));
    const tx = decodeTransactionAccount(bytes(tInfo));
    if (tx.multisig !== multisig || tx.index !== i) throw new Error("The transaction account belongs to another proposal");
    // A config proposal reads in the squadron's spending limits: removing a member or a limit is
    // worded from them. Both endpoints enumerate and read them; a mismatch stops everything, and
    // an enumeration failure keeps the baseline unverified so the decoder shows "Effect unknown"
    // and blocks approve/execute without inventing an empty limit list.
    let limits: SpendingLimitView[] = [];
    let spendingLimitsVerified = tx.kind !== "config";
    if (tx.kind === "config") {
      if (!readers) throw new Error("This build cannot read spending limits from both endpoints.");
      try {
        limits = await loadSpendingLimitsVerified(rpc, readers, multisig, Math.max(...result.read.accounts.map((a) => a.slot)));
        spendingLimitsVerified = true;
      } catch (e) {
        if (isEndpointDisagreement(e)) throw e;
        spendingLimitsVerified = false;
      }
    }
    const snapshot = squadronSnapshot(mInfo, limits);
    const p = decodeSquadsAccount(pInfo, "Proposal");
    if (p.multisig.toBase58() !== multisig || p.transactionIndex.toString() !== index) throw new Error("The proposal account belongs to another proposal");
    const status = proposalStatus(p, snapshot, tx.kind);
    const lookups = tx.kind === "vault" ? tx.message.addressTableLookups.map((l) => l.accountKey) : [];
    let tables: AddressLookupTableAccount[] = [];
    if (lookups.length > 0) {
      const t = await rpc.readVerified(lookups, { minContextSlot });
      if (!t.read.match) return { kind: "mismatch", endpoints };
      if (!sameEndpoints(t.read.endpoints, endpoints)) throw new Error("The lookup tables were read from another pair of endpoints");
      // Each table: the account read for its own address, owned by the lookup-table program, active.
      tables = lookups.map((address, k) => signingLookupTable(t.accounts[k], address));
    }
    const shown = await decode(tx, tables, { transaction: tInfo, snapshot, rpc, minContextSlot, spendingLimitsVerified });
    // The Clock changes every slot, so it is read from both endpoints under the Clock rule rather
    // than byte for byte; the earlier of the two times is used, so a countdown never ends early.
    const clockRead = await rpc.readClock({ minContextSlot });
    if (!sameEndpoints(clockRead.read.endpoints, endpoints)) throw new Error("The Clock was read from another pair of endpoints");
    if (!clockRead.clock) return { kind: "mismatch", endpoints };
    const vaultIndex = tx.kind === "vault" ? tx.vaultIndex : null;
    return {
      kind: "read",
      endpoints,
      slot: Math.max(...result.read.accounts.map((a) => a.slot)),
      multisig,
      index,
      txKind: tx.kind,
      ...status,
      voters: snapshot.members.filter((m) => m.vote).map((m) => m.key),
      executors: snapshot.members.filter((m) => m.execute).map((m) => m.key),
      timeLockSec: snapshot.timeLockSec,
      approved: p.approved.map((k) => k.toBase58()),
      rejected: p.rejected.map((k) => k.toBase58()),
      cancelled: p.cancelled.map((k) => k.toBase58()),
      vaultIndex,
      vault: vaultIndex === null ? null : vaultPda(multisig, vaultIndex),
      actions: shown.actions,
      flags: shown.flags,
      payload: tx.payload,
      transactionAccount: bytes(tInfo),
      chainNow: clockRead.clock.unixTimestamp * 1000,
      readAt: now(),
    };
  }

  async function prepare(action: SheetAction, r: SigningRead, member: Address): Promise<PreparedTx> {
    const builders = r.txKind === "vault" ? createSquadsWriteBuilders(rpc) : createSquadsConfigBuilders(rpc, readers);
    try {
      if (action === "execute") {
        const outer = r.txKind === "vault" ? await prelude?.(r) : undefined;
        return await builders.execute({ multisig: r.multisig, index: r.index, member, ...(outer ? { prelude: outer } : {}) });
      }
      if (action === "approveAndExecute") {
        // An approve-and-execute transaction carries no venue prelude; such a proposal runs by Execute.
        const outer = r.txKind === "vault" ? await prelude?.(r) : undefined;
        if (outer && outer.instructions.length > 0) throw new Error("This proposal needs its venue's step before it runs. Approve, then execute.");
        return await builders.vote({ multisig: r.multisig, index: r.index, member, vote: "approve", andExecute: true });
      }
      return await builders.vote({ multisig: r.multisig, index: r.index, member, vote: action });
    } catch (e) {
      throw new PrepareError(classify(e));
    }
  }

  async function poll(signature: Sig, lastValidBlockHeight: number): Promise<SignatureStatus> {
    const deadline = now() + 90_000;
    void lastValidBlockHeight;
    while (now() < deadline) {
      const [status] = await rpc.getSignatureStatuses([signature]);
      if (status?.err) return status;
      if (status && (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized")) return status;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error("Confirmation timed out");
  }

  async function verifyExpiredPlausibility(
    reader: Rpc,
    signature: Sig,
    lastValidBlockHeight: number,
    error: { signature: Sig; lastValidBlockHeight: number; blockHeight: number },
  ): Promise<SignatureDecision> {
    if (
      error.signature !== signature ||
      error.lastValidBlockHeight !== lastValidBlockHeight ||
      !Number.isSafeInteger(error.blockHeight) ||
      error.blockHeight <= lastValidBlockHeight
    ) {
      return { state: "undecided", message: "Reported expiry could not be verified. Check status before trying again." };
    }
    let latest;
    try {
      latest = await reader.getLatestBlockhash();
    } catch {
      return { state: "undecided", message: "Could not verify current slot for expiry. Check status before trying again." };
    }
    if (!Number.isSafeInteger(latest.slot) || latest.slot < 0) {
      return { state: "undecided", message: "Could not verify current slot for expiry. Check status before trying again." };
    }
    // Reject endpoints returning slot as blockHeight (or blockHeight above slot).
    if (latest.slot > 0 && error.blockHeight >= latest.slot) {
      return { state: "undecided", message: "Reported block height is not plausible for the current slot. Check status before trying again." };
    }
    return { state: "expired", blockHeight: error.blockHeight, slot: latest.slot };
  }

  async function decideOnEndpoint(reader: Rpc, signature: Sig, lastValidBlockHeight: number): Promise<SignatureDecision> {
    if (!Number.isSafeInteger(lastValidBlockHeight) || lastValidBlockHeight < 0) {
      return { state: "undecided", message: "Invalid block height expiry bound." };
    }
    if (isConfirmable(reader)) {
      try {
        const status = await reader.confirm(signature, { lastValidBlockHeight, timeoutMs: confirmTimeoutMs, pollIntervalMs });
        if (status.err) return { state: "failed", status };
        if (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized") return { state: "confirmed", status };
        return { state: "undecided", message: "Transaction status is not yet confirmed." };
      } catch (e) {
        if (isTransactionExpiredError(e)) {
          return verifyExpiredPlausibility(reader, signature, lastValidBlockHeight, e);
        }
        const text = message(e);
        if (/^Transaction failed:/i.test(text)) {
          return { state: "failed", status: { signature, slot: 0, confirmationStatus: "confirmed", err: text.replace(/^Transaction failed:\s*/i, "") } };
        }
        return { state: "undecided", message: text };
      }
    }
    const deadline = now() + confirmTimeoutMs;
    try {
      for (;;) {
        const [status] = await reader.getSignatureStatuses([signature]);
        if (status?.err) return { state: "failed", status };
        if (status && (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized")) {
          return { state: "confirmed", status };
        }
        if (now() >= deadline) return { state: "undecided", message: "Confirmation timed out" };
        await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, Math.max(0, deadline - now()))));
      }
    } catch (e) {
      return { state: "undecided", message: message(e) };
    }
  }

  const expiryChecker: ((lastValidBlockHeight: number) => Promise<BlockhashExpiryDecision>) | null =
    checkBlockhashExpiry ?? (hasExpiryCheck(rpc) ? (lvbh) => rpc.checkBlockhashExpiry(lvbh) : null);

  async function decideTwoEndpointWithExpiry(
    pairReaders: readonly [Rpc, Rpc],
    signature: Sig,
    lastValidBlockHeight: number,
    checkExpiry: (lvbh: number) => Promise<BlockhashExpiryDecision>,
  ): Promise<SignatureDecision> {
    const deadline = now() + confirmTimeoutMs;
    let everConfirmedOrFailed = false;
    let lastExpiryCheckAt = -Infinity;

    const readOne = async (
      reader: Rpc,
    ): Promise<{ ok: true; status: SignatureStatus | null } | { ok: false; message: string }> => {
      try {
        const [status] = await reader.getSignatureStatuses([signature]);
        return { ok: true, status: status ?? null };
      } catch (e) {
        return { ok: false, message: message(e) };
      }
    };

    const readPair = () => Promise.all([readOne(pairReaders[0]), readOne(pairReaders[1])]);

    const evaluatePair = (
      r0: { ok: true; status: SignatureStatus | null } | { ok: false; message: string },
      r1: { ok: true; status: SignatureStatus | null } | { ok: false; message: string },
    ): SignatureDecision | null => {
      const c0 = r0.ok ? classifySingleStatus(r0.status) : null;
      const c1 = r1.ok ? classifySingleStatus(r1.status) : null;
      if (c0 === "confirmed" || c0 === "failed" || c1 === "confirmed" || c1 === "failed") {
        everConfirmedOrFailed = true;
      }
      if (!r0.ok || !r1.ok) return null;
      if (c0 === "confirmed" && c1 === "confirmed") return { state: "confirmed", status: r0.status! };
      if (c0 === "failed" && c1 === "failed") return { state: "failed", status: r0.status! };
      if ((c0 === "confirmed" && c1 === "failed") || (c0 === "failed" && c1 === "confirmed")) {
        return { state: "undecided", message: "The two endpoints disagree on this transaction's status. Check again before taking action." };
      }
      return null;
    };

    const checkExpiredAndRecheck = async (): Promise<SignatureDecision | null> => {
      let expiry: BlockhashExpiryDecision;
      try {
        expiry = await checkExpiry(lastValidBlockHeight);
      } catch {
        return null;
      }
      if (expiry.state !== "expired") return null;
      // Recheck signature history on both endpoints AFTER confirming blockHeight > lastValidBlockHeight
      // so a transaction that landed at the boundary is never misclassified as expired.
      const [re0, re1] = await readPair();
      const reDecided = evaluatePair(re0, re1);
      if (reDecided) return reDecided;
      if (!everConfirmedOrFailed && re0.ok && re0.status === null && re1.ok && re1.status === null) {
        return {
          state: "expired",
          blockHeight: expiry.blockHeight,
          slot: Math.min(expiry.slots[0], expiry.slots[1]),
        };
      }
      return null;
    };

    for (;;) {
      const [r0, r1] = await readPair();
      const decided = evaluatePair(r0, r1);
      if (decided) return decided;

      const currentNow = now();
      const bothMissing = r0.ok && r0.status === null && r1.ok && r1.status === null;
      if (!everConfirmedOrFailed && bothMissing && currentNow - lastExpiryCheckAt >= expiryPollIntervalMs) {
        lastExpiryCheckAt = currentNow;
        const expiredDecision = await checkExpiredAndRecheck();
        if (expiredDecision) return expiredDecision;
      }

      if (now() >= deadline) {
        if (!everConfirmedOrFailed && now() - lastExpiryCheckAt > 0) {
          const expiredDecision = await checkExpiredAndRecheck();
          if (expiredDecision) return expiredDecision;
        }
        return {
          state: "undecided",
          message: "Could not confirm this transaction on both endpoints yet. Check status before trying again.",
        };
      }

      const remaining = Math.max(0, deadline - now());
      await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, remaining)));
    }
  }

  async function decideCore(signature: Sig, lastValidBlockHeight: number): Promise<SignatureDecision> {
    if (!Number.isSafeInteger(lastValidBlockHeight) || lastValidBlockHeight < 0) {
      return { state: "undecided", message: "Invalid block height expiry bound." };
    }
    const pairReaders = statusReaders ?? readers;
    if (pairReaders && expiryChecker) {
      return decideTwoEndpointWithExpiry(pairReaders, signature, lastValidBlockHeight, expiryChecker);
    }
    if (pairReaders) {
      const [first, second] = await Promise.all([
        decideOnEndpoint(pairReaders[0], signature, lastValidBlockHeight),
        decideOnEndpoint(pairReaders[1], signature, lastValidBlockHeight),
      ]);
      return combineSignatureDecisions(first, second);
    }
    if (confirm) {
      try {
        const status = await confirm(signature, lastValidBlockHeight);
        if (status.err) return { state: "failed", status };
        if (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized") return { state: "confirmed", status };
        return { state: "undecided", message: "Transaction status is not yet confirmed." };
      } catch (e) {
        if (isTransactionExpiredError(e)) {
          return verifyExpiredPlausibility(rpc, signature, lastValidBlockHeight, e);
        }
        const text = message(e);
        if (/^Transaction failed:/i.test(text)) {
          return { state: "failed", status: { signature, slot: 0, confirmationStatus: "confirmed", err: text.replace(/^Transaction failed:\s*/i, "") } };
        }
        return { state: "undecided", message: text };
      }
    }
    return decideOnEndpoint(rpc, signature, lastValidBlockHeight);
  }

  async function decideSignature(
    signature: Sig,
    lastValidBlockHeight: number,
    options?: DecideSignatureOptions,
  ): Promise<SignatureDecision> {
    const signedB64 = options?.signedB64;
    if (!signedB64) {
      return decideCore(signature, lastValidBlockHeight);
    }
    const stopRebroadcast = new AbortController();
    const stats: BroadcastStats = {
      resendRounds: 0,
      resendAccepted: 0,
      resendErrors: 0,
      secondaryUnsupported,
    };
    const rebroadcastLoop = (async () => {
      while (!stopRebroadcast.signal.aborted) {
        await abortableSleep(resendIntervalMs, stopRebroadcast.signal);
        if (stopRebroadcast.signal.aborted) break;
        stats.resendRounds += 1;
        const trySecondary = Boolean(secondarySender) && !secondaryUnsupported;
        const calls: Promise<Sig>[] = [primarySender(signedB64)];
        if (trySecondary) calls.push(secondarySender!(signedB64));
        const results = await Promise.allSettled(calls);
        if (results[0]?.status === "fulfilled") {
          stats.resendAccepted += 1;
        } else if (results[0]?.status === "rejected") {
          stats.resendErrors += 1;
        }
        if (trySecondary && results[1]) {
          if (results[1].status === "fulfilled") {
            stats.resendAccepted += 1;
          } else {
            stats.resendErrors += 1;
            if (isSendMethodUnsupported(results[1].reason)) {
              secondaryUnsupported = true;
              stats.secondaryUnsupported = true;
            }
          }
        }
      }
    })();

    try {
      const decision = await decideCore(signature, lastValidBlockHeight);
      stopRebroadcast.abort();
      // Do not block settlement on a slow in-flight resend; swallow completion safely.
      void rebroadcastLoop;
      return { ...decision, broadcast: { ...stats, secondaryUnsupported } };
    } catch (e) {
      stopRebroadcast.abort();
      void rebroadcastLoop;
      throw e;
    }
  }

  return {
    read,
    prepare,
    send: broadcastFirstRound,
    confirm: confirm ?? poll,
    decideSignature,
  };
}

/** Maps a builder failure to what the sheet shows. */
export function classify(e: unknown): PrepareFailure {
  if (e instanceof TimeLockNotReleased) return { kind: "locked", releaseAt: Number(BigInt(e.releaseTime)) * 1000 };
  const text = message(e);
  if (/two independent endpoints must agree|did not match/i.test(text)) return { kind: "mismatch" };
  if (/^Simulation failed/i.test(text)) return { kind: "executeCheck", message: text.replace(/^Simulation failed:\s*/i, "") };
  return { kind: "error", message: text };
}
