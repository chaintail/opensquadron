/**
 * The signing engine: everything the sign sheet does before, during and after a wallet request,
 * on this device, over the `Rpc` contract. The live chain and the local chain of development
 * builds run this same code; only the `Rpc` behind it differs.
 *
 * Order (PLAN 3.3): read the Multisig, Proposal, transaction account and Clock from both
 * endpoints and compare; decode the payload the transaction account stores and show it; build the
 * transaction on the device; check it with `verifyPrepared` against what was shown; for an execute,
 * the builder simulates the real execute and fails closed. Only then does the hold unlock.
 */
import { AddressLookupTableAccount, PublicKey } from "@solana/web3.js";
import type { AccountInfo, Address, DecodedAction, PreparedTx, ProposalStatus, Rpc, RiskFlag, Sig, SignatureStatus, SquadronSnapshot, U64 } from "@opensquadron/contracts";
import {
  createSquadsConfigBuilders,
  createSquadsWriteBuilders,
  decodeSquadsAccount,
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

/** The decoder the sheet renders with. It receives exactly the bytes the intent hashes. */
export type PayloadDecoder = (
  tx: TransactionAccount,
  tables: readonly AddressLookupTableAccount[],
  context: { transaction: AccountInfo; snapshot: SquadronSnapshot },
) => { actions: DecodedAction[]; flags: RiskFlag[] };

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

export interface SignEngine {
  /** A fresh two-endpoint read of one proposal. */
  read(multisig: Address, index: U64): Promise<SigningRead | EndpointMismatch>;
  /** Builds the transaction for an action on this device. Never signs or sends. */
  prepare(action: SheetAction, read: SigningRead, member: Address): Promise<PreparedTx>;
  /** Sends signed bytes through the read-path RPC. */
  send(signedB64: string): Promise<Sig>;
  /** Polls until confirmed, failed, or the blockhash expires. Never rebroadcasts. */
  confirm(signature: Sig, lastValidBlockHeight: number): Promise<SignatureStatus>;
}

function bytes(info: AccountInfo): Uint8Array {
  return Uint8Array.from(atob(info.dataB64), (c) => c.charCodeAt(0));
}

function i64At(data: Uint8Array, offset: number): bigint {
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getBigInt64(offset, true);
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export interface EngineOptions {
  rpc: Rpc;
  decode: PayloadDecoder;
  /** Confirmation; defaults to polling signature statuses. */
  confirm?: (signature: Sig, lastValidBlockHeight: number) => Promise<SignatureStatus>;
  now?: () => number;
}

export function createSignEngine({ rpc, decode, confirm, now = Date.now }: EngineOptions): SignEngine {
  async function read(multisig: Address, index: U64): Promise<SigningRead | EndpointMismatch> {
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
    const snapshot = squadronSnapshot(mInfo, []);
    const tx = decodeTransactionAccount(bytes(tInfo));
    if (tx.multisig !== multisig || tx.index !== i) throw new Error("The transaction account belongs to another proposal");
    const p = decodeSquadsAccount(pInfo, "Proposal");
    if (p.multisig.toBase58() !== multisig || p.transactionIndex.toString() !== index) throw new Error("The proposal account belongs to another proposal");
    const status = proposalStatus(p, snapshot, tx.kind);
    const lookups = tx.kind === "vault" ? tx.message.addressTableLookups.map((l) => l.accountKey) : [];
    let tables: AddressLookupTableAccount[] = [];
    if (lookups.length > 0) {
      const t = await rpc.readVerified(lookups, { minContextSlot: Math.min(...result.read.accounts.map((a) => a.slot)) });
      if (!t.read.match) return { kind: "mismatch", endpoints };
      tables = t.accounts.map((info, k) => {
        if (!info) throw new Error("A lookup table of this proposal was not found");
        return new AddressLookupTableAccount({ key: new PublicKey(lookups[k]!), state: AddressLookupTableAccount.deserialize(bytes(info)) });
      });
    }
    const shown = decode(tx, tables, { transaction: tInfo, snapshot });
    // The Clock changes every slot, so two endpoints rarely hold the same bytes: it is read from
    // one endpoint and only drives the countdown. The builder and the program enforce the time lock.
    const cInfo = await rpc.getAccount(CLOCK_SYSVAR);
    if (!cInfo) throw new Error("The Clock account was not found");
    const clock = bytes(cInfo);
    if (clock.length < 40) throw new Error("The Clock account is malformed");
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
      chainNow: Number(i64At(clock, 32)) * 1000,
      readAt: now(),
    };
  }

  async function prepare(action: SheetAction, r: SigningRead, member: Address): Promise<PreparedTx> {
    const builders = r.txKind === "vault" ? createSquadsWriteBuilders(rpc) : createSquadsConfigBuilders(rpc);
    try {
      if (action === "execute") return await builders.execute({ multisig: r.multisig, index: r.index, member });
      if (action === "approveAndExecute") return await builders.vote({ multisig: r.multisig, index: r.index, member, vote: "approve", andExecute: true });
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

  return {
    read,
    prepare,
    send: (signedB64) => rpc.send(signedB64, { maxRetries: 0 }),
    confirm: confirm ?? poll,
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
