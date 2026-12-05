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
import { isTransactionExpiredError, signingLookupTable } from "@opensquadron/solana";
import type { ClockRead } from "@opensquadron/solana";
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

export type SignatureDecision =
  | { state: "confirmed"; status: SignatureStatus }
  | { state: "failed"; status: SignatureStatus }
  | { state: "expired"; blockHeight?: number; slot?: number }
  | { state: "undecided"; message: string };

export interface SignEngine {
  /** A fresh two-endpoint read of one proposal. */
  read(multisig: Address, index: U64): Promise<SigningRead | EndpointMismatch>;
  /** Builds the transaction for an action on this device. Never signs or sends. */
  prepare(action: SheetAction, read: SigningRead, member: Address): Promise<PreparedTx>;
  /** Sends signed bytes through the read-path RPC. */
  send(signedB64: string): Promise<Sig>;
  /** Polls until confirmed, failed, or the blockhash expires. Never rebroadcasts. */
  confirm(signature: Sig, lastValidBlockHeight: number): Promise<SignatureStatus>;
  /** Decides signature status from both endpoints: confirmed, failed, expired, or still undecided. */
  decideSignature?(signature: Sig, lastValidBlockHeight: number): Promise<SignatureDecision>;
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
  /** The permissionless outer prelude a venue needs before `vault_transaction_execute`, if any. */
  prelude?: (read: SigningRead) => Promise<OuterPrelude | undefined>;
  /** Broadcast transport; defaults to `rpc.send(signedB64, { maxRetries: 0 })`. */
  send?: (signedB64: string) => Promise<Sig>;
  /** Confirmation; defaults to polling signature statuses. */
  confirm?: (signature: Sig, lastValidBlockHeight: number) => Promise<SignatureStatus>;
  /** Max time to poll signature statuses before returning `undecided`. Defaults to 60 s. */
  confirmTimeoutMs?: number;
  /** Interval between signature status polls. Defaults to 500 ms. */
  pollIntervalMs?: number;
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

function isConfirmable(rpc: Rpc): rpc is ConfirmableRpc {
  return typeof (rpc as Partial<ConfirmableRpc>).confirm === "function";
}

export function createSignEngine({
  rpc,
  decode,
  readers,
  prelude,
  send,
  confirm,
  confirmTimeoutMs = 60_000,
  pollIntervalMs = 500,
  now = Date.now,
}: EngineOptions): SignEngine {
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

  async function decideSignature(signature: Sig, lastValidBlockHeight: number): Promise<SignatureDecision> {
    if (!Number.isSafeInteger(lastValidBlockHeight) || lastValidBlockHeight < 0) {
      return { state: "undecided", message: "Invalid block height expiry bound." };
    }
    if (readers) {
      const [first, second] = await Promise.all([
        decideOnEndpoint(readers[0], signature, lastValidBlockHeight),
        decideOnEndpoint(readers[1], signature, lastValidBlockHeight),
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

  return {
    read,
    prepare,
    send: send ?? ((signedB64) => rpc.send(signedB64, { maxRetries: 0 })),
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
