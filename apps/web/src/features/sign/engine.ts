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
  AccountInfo, Address, ConfigAction, DecodedAction, OuterPrelude, PreparedTx, ProposalStatus, ReadOptions, Rpc, RiskFlag, Sig, SignatureStatus,
  SpendingLimitView, SquadronSnapshot, U64, VerifiedRead,
} from "@opensquadron/contracts";
import { VerifiedReadSchema, verifiedDataHash } from "@opensquadron/contracts";
import { signingLookupTable } from "@opensquadron/solana";
import type { BlockhashExpiryDecision, ClockRead } from "@opensquadron/solana";
import {
  BROADCAST_CONFIRM_TIMEOUT_MS,
  BROADCAST_EXPIRY_POLL_INTERVAL_MS,
  BROADCAST_POLL_INTERVAL_MS,
  BROADCAST_RESEND_INTERVAL_MS,
  BROADCAST_RPC_TIMEOUT_MS,
  combineEndpointDecisions,
  createBroadcaster,
  MAX_EXPIRY_HEIGHT_GAP,
} from "../../data/live/broadcast.ts";
import type { BroadcastPairClients, BroadcastStats as SharedBroadcastStats } from "../../data/live/broadcast.ts";
import {
  batchCancellationNeedsResize,
  BatchCancellationResizeRequired,
  prepareBatchStopVote,
  createSquadsConfigBuilders,
  createSquadsWriteBuilders,
  decodeSquadsAccount,
  loadSpendingLimitsVerified,
  proposalStatus,
  squadronSnapshot,
  TimeLockNotReleased,
} from "@opensquadron/squads";
import { decodeBatchStopAccount, isBatchAccount, decodeTransactionAccount, proposalPda, transactionPda, vaultPda } from "@opensquadron/txcheck";
import type { TransactionAccount } from "@opensquadron/txcheck";
import type { TokenPayments } from "./tokenPayments.ts";
import type { StoredSwap } from "./swap.ts";
import { errorMessage } from "../../app/readError.ts";

export const CLOCK_SYSVAR: Address = "SysvarC1ock11111111111111111111111111111111";

/** What the person can choose in the sheet. Each has its own intent (contracts `SignAction`). */
export type SheetAction = "approve" | "reject" | "cancel" | "execute" | "approveAndExecute";

export const SHEET_ACTIONS: readonly SheetAction[] = ["approve", "reject", "cancel", "execute", "approveAndExecute"];

/**
 * The decoder the sheet renders with. It receives exactly the bytes the intent hashes. `rpc` and
 * `minContextSlot` let it read token mints and accounts from both endpoints for exact amounts.
 */
interface DecodedPayload {
  actions: DecodedAction[];
  flags: RiskFlag[];
  configActions?: readonly ConfigAction[];
  swap?: StoredSwap;
  tokenPayments?: TokenPayments;
}
export type PayloadDecoder = (
  tx: TransactionAccount,
  tables: readonly AddressLookupTableAccount[],
  context: {
    transaction: AccountInfo;
    snapshot: SquadronSnapshot;
    rpc: Rpc;
    minContextSlot: number;
    endpoints?: readonly [string, string];
    /** True only when the squadron's spending limits were enumerated and verified across both endpoints. */
    spendingLimitsVerified?: boolean;
  },
) => DecodedPayload | Promise<DecodedPayload>;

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
  txKind: "vault" | "config" | "batch";
  /** A protective vote targets only the parent. Child messages are never imported into signing. */
  batch?: { size: number; executed: number; creator: Address; needsResize: boolean; reviewed: VerifiedRead };
  status: ProposalStatus;
  stale: boolean;
  statusAt: number;
  executableAt?: number;
  threshold: number;
  timeLockSec: number;
  rejectCutoff: number;
  /** All current members. Squads retains earlier cancellation votes by membership. */
  members: Address[];
  /** Configuration review also covers a change in who can initiate proposals. */
  initiators?: Address[];
  voters: Address[];
  executors: Address[];
  approved: Address[];
  rejected: Address[];
  cancelled: Address[];
  /** Vault the payload runs as; null for a config transaction. */
  vaultIndex: number | null;
  vault: Address | null;
  /** Typed settings from the exact stored account. Display strings never determine permissions. */
  configActions?: readonly ConfigAction[];
  actions: DecodedAction[];
  flags: RiskFlag[];
  swap?: StoredSwap;
  tokenPayments?: TokenPayments;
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
export { MAX_EXPIRY_HEIGHT_GAP };

/**
 * Bounded interval between re-sends of the identical signed transaction bytes while awaiting
 * confirmation. Solana leaders hold 4 consecutive slots (~1.6 s), so 2 s targets a fresh leader
 * window on each attempt while staying well below RPC proxy and public endpoint rate limits.
 */
export const DEFAULT_RESEND_INTERVAL_MS = BROADCAST_RESEND_INTERVAL_MS;

/**
 * Default confirmation ceiling across both endpoints (120 s). A Solana blockhash lasts ~150 blocks
 * (~60–90 s normally, up to ~110 s under skip-rate variance), so 120 s allows the two-endpoint
 * expiry rule to observe `lastValidBlockHeight` passing rather than timing out prematurely.
 */
export const DEFAULT_CONFIRM_TIMEOUT_MS = BROADCAST_CONFIRM_TIMEOUT_MS;

/** Default poll interval for live two-endpoint signature status checks (2 s). */
export const LIVE_POLL_INTERVAL_MS = BROADCAST_POLL_INTERVAL_MS;

/** Default interval between live two-endpoint block-height expiry checks (4 s). */
export const LIVE_EXPIRY_POLL_INTERVAL_MS = BROADCAST_EXPIRY_POLL_INTERVAL_MS;

/** Per-request timeout for live broadcast and signature/expiry status checks (8 s). */
export const LIVE_SEND_POLL_RPC_TIMEOUT_MS = BROADCAST_RPC_TIMEOUT_MS;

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
  /** Cancellation signal when the signing view goes away. */
  signal?: AbortSignal;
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
  /** Recheck expiry and simulate the exact unsigned wire without releasing any signature. */
  checkSwap?(read: SigningRead, prepared: PreparedTx): Promise<void>;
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
  return errorMessage(e);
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
  /** Optional shared broadcaster pair clients (`createBroadcastPair`) for live two-endpoint sends and expiry checks. */
  broadcastPair?: BroadcastPairClients;
  /** Optional two-endpoint blockhash expiry checker; defaults to `rpc.checkBlockhashExpiry` when present. */
  checkBlockhashExpiry?: (lastValidBlockHeight: number) => Promise<BlockhashExpiryDecision>;
  /** The permissionless outer prelude a venue needs before `vault_transaction_execute`, if any. */
  prelude?: (read: SigningRead) => Promise<OuterPrelude | undefined>;
  /** Primary single-attempt broadcast transport; defaults to the shared broadcaster over `broadcastPair` or `rpc`. */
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
  return combineEndpointDecisions(a, b);
}

function toSignBroadcastStats(stats: SharedBroadcastStats): BroadcastStats {
  return {
    resendRounds: stats.resendRounds,
    resendAccepted: stats.resendAccepted,
    resendErrors: stats.resendErrors,
    secondaryUnsupported: stats.secondaryUnsupported,
  };
}

export function createSignEngine({
  rpc,
  decode,
  readers,
  statusReaders,
  broadcastPair,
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
  const broadcaster = createBroadcaster({
    rpc,
    ...(broadcastPair ? { endpoints: broadcastPair.endpoints } : {}),
    ...(statusReaders ? { statusReaders } : broadcastPair ? { statusReaders: broadcastPair.endpoints } : readers ? { statusReaders: readers } : {}),
    ...(checkBlockhashExpiry ? { checkBlockhashExpiry } : broadcastPair ? { checkBlockhashExpiry: broadcastPair.checkBlockhashExpiry } : {}),
    ...(send ? { sendPrimary: (signedB64) => send(signedB64) } : {}),
    ...(sendSecondary ? { sendSecondary: (signedB64) => sendSecondary(signedB64) } : {}),
    ...(confirm ? { confirm } : {}),
    confirmTimeoutMs,
    pollIntervalMs,
    expiryPollIntervalMs,
    resendIntervalMs,
    now,
  });

  async function broadcastFirstRound(signedB64: string): Promise<Sig> {
    const first = await broadcaster.sendFirstRound(signedB64);
    if (first.accepted && first.signature !== undefined) return first.signature;
    throw first.error ?? new Error(first.message ?? "Not sent");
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
    const raw = bytes(tInfo);
    const tx = isBatchAccount(raw) ? decodeBatchStopAccount(raw) : decodeTransactionAccount(raw);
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
    let batch: SigningRead["batch"];
    if (tx.kind === "batch") {
      // Bind the displayed counts to the same three addresses, bytes and read receipts the
      // builder checks again around simulation. The parent is all a stop vote can affect.
      const header = decodeSquadsAccount(tInfo, "Batch");
      const reviewed = VerifiedReadSchema.parse(result.read);
      if (reviewed.accounts.length !== 3 || result.accounts.length !== 3 ||
          new Set(reviewed.endpoints.map(url => new URL(url).hostname.toLowerCase().replace(/\.$/, ""))).size !== 2 ||
          header.size !== tx.size || header.executedTransactionIndex !== tx.executed ||
          header.vaultIndex !== tx.vaultIndex || i > BigInt(snapshot.transactionIndex) ||
          (tx.size > 0 && (status.status === "executed") !== (tx.executed === tx.size))) {
        throw new Error("The batch progress could not be verified. Refresh the proposal.");
      }
      for (const [n, info] of [mInfo, pInfo, tInfo].entries()) {
        const evidence = reviewed.accounts[n]!;
        if (info.address !== evidence.address || info.slot !== evidence.slot || evidence.dataHash !== await verifiedDataHash(bytes(info))) {
          throw new Error("The batch receipt changed. Refresh the proposal.");
        }
      }
      batch = {
        size: tx.size, executed: tx.executed, creator: tx.creator, reviewed,
        needsResize: batchCancellationNeedsResize(bytes(pInfo).length, snapshot.members.length),
      };
    }
    const shown: DecodedPayload = tx.kind === "batch" ? { actions: [], flags: [] }
      : await decode(tx, tables, { transaction: tInfo, snapshot, rpc, endpoints, minContextSlot, spendingLimitsVerified });
    // The Clock changes every slot, so it is read from both endpoints under the Clock rule rather
    // than byte for byte; the earlier of the two times is used, so a countdown never ends early.
    const clockRead = await rpc.readClock({ minContextSlot });
    if (!sameEndpoints(clockRead.read.endpoints, endpoints)) throw new Error("The Clock was read from another pair of endpoints");
    if (!clockRead.clock) return { kind: "mismatch", endpoints };
    const vaultIndex = tx.kind === "config" ? null : tx.vaultIndex;
    return {
      kind: "read",
      endpoints,
      slot: Math.max(...result.read.accounts.map((a) => a.slot)),
      multisig,
      index,
      txKind: tx.kind,
      ...(batch ? { batch } : {}),
      ...status,
      members: snapshot.members.map(m => m.key),
      ...(tx.kind === "config" ? { initiators: snapshot.members.filter(m => m.initiate).map(m => m.key) } : {}),
      voters: snapshot.members.filter((m) => m.vote).map((m) => m.key),
      executors: snapshot.members.filter((m) => m.execute).map((m) => m.key),
      timeLockSec: snapshot.timeLockSec,
      approved: p.approved.map((k) => k.toBase58()),
      rejected: p.rejected.map((k) => k.toBase58()),
      cancelled: p.cancelled.map((k) => k.toBase58()),
      vaultIndex,
      vault: vaultIndex === null ? null : vaultPda(multisig, vaultIndex),
      ...(tx.kind === "config" && shown.configActions ? { configActions: shown.configActions } : {}),
      actions: shown.actions,
      flags: shown.flags,
      ...(shown.swap ? { swap: shown.swap } : {}),
      ...(shown.tokenPayments ? { tokenPayments: shown.tokenPayments } : {}),
      payload: tx.payload,
      transactionAccount: raw,
      chainNow: clockRead.clock.unixTimestamp * 1000,
      readAt: now(),
    };
  }

  async function prepare(action: SheetAction, r: SigningRead, member: Address): Promise<PreparedTx> {
    try {
      if (r.txKind === "batch") {
        if ((action !== "reject" && action !== "cancel") || !r.batch) {
          throw new Error("Only rejection and cancellation votes are available for batches.");
        }
        return await prepareBatchStopVote(rpc, { multisig: r.multisig, index: r.index, member,
          vote: action, reviewed: r.batch.reviewed });
      }
      const builders = r.txKind === "vault" ? createSquadsWriteBuilders(rpc) : createSquadsConfigBuilders(rpc, readers);
      if (r.swap && action !== "reject" && action !== "cancel") await r.swap.simulate(member);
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

  async function decideSignature(
    signature: Sig,
    lastValidBlockHeight: number,
    options?: DecideSignatureOptions,
  ): Promise<SignatureDecision> {
    const result = await broadcaster.decide(signature, lastValidBlockHeight, {
      ...(options?.signedB64 !== undefined ? { signed: options.signedB64 } : {}),
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    });
    const broadcast = options?.signedB64 !== undefined ? toSignBroadcastStats(result.stats) : undefined;
    switch (result.state) {
      case "confirmed":
        return broadcast ? { state: "confirmed", status: result.status, broadcast } : { state: "confirmed", status: result.status };
      case "failed":
        return broadcast ? { state: "failed", status: result.status, broadcast } : { state: "failed", status: result.status };
      case "expired":
        return {
          state: "expired",
          ...(result.blockHeight !== undefined ? { blockHeight: result.blockHeight } : {}),
          ...(result.slot !== undefined ? { slot: result.slot } : {}),
          ...(broadcast ? { broadcast } : {}),
        };
      case "undecided":
        return broadcast ? { state: "undecided", message: result.message, broadcast } : { state: "undecided", message: result.message };
      case "cancelled":
        return {
          state: "undecided",
          message: "Could not confirm this transaction on both endpoints yet. Check status before trying again.",
          ...(broadcast ? { broadcast } : {}),
        };
      case "notSent":
        return {
          state: "undecided",
          message: result.message,
          ...(broadcast ? { broadcast } : {}),
        };
    }
  }

  return {
    read,
    prepare,
    async checkSwap(read, prepared) {
      const expiry = checkBlockhashExpiry ?? broadcastPair?.checkBlockhashExpiry;
      if (!read.swap || !expiry) throw new Error("Cannot verify swap expiry.");
      const validity = await expiry(prepared.lastValidBlockHeight);
      if (validity.state !== "valid" || !sameEndpoints(validity.endpoints, read.endpoints)) {
        throw new Error("The swap transaction may have expired. Review it again.");
      }
      const result = await rpc.simulate(prepared.txB64, {
        sigVerify: false, replaceRecentBlockhash: false, commitment: "confirmed",
      });
      if (result.err !== null || !Number.isSafeInteger(result.slot) ||
          result.slot < Math.max(read.swap.slot, ...validity.slots)) {
        throw new Error("The swap no longer simulates successfully. Review it again.");
      }
    },
    send: broadcastFirstRound,
    confirm: confirm ?? poll,
    decideSignature,
  };
}

/** Maps a builder failure to what the sheet shows. */
export function classify(e: unknown): PrepareFailure {
  if (e instanceof BatchCancellationResizeRequired) return {
    kind: "error", message: "This cancellation could also charge your wallet for extra account space. Review the rent cost before continuing in another Squads client.",
  };
  if (e instanceof TimeLockNotReleased) return { kind: "locked", releaseAt: Number(BigInt(e.releaseTime)) * 1000 };
  const text = message(e);
  if (/two independent endpoints must agree|did not match/i.test(text)) return { kind: "mismatch" };
  if (/^Simulation failed/i.test(text)) return { kind: "executeCheck", message: text.replace(/^Simulation failed:\s*/i, "") };
  return { kind: "error", message: text };
}
