/**
 * The signing-path half of S15: reclaiming the rent of a closed proposal. Everything here runs on
 * this device over the `Rpc` contract: read the Multisig, Proposal and transaction accounts from
 * both endpoints and compare them byte for byte, decide from those bytes whether the program will
 * close the proposal, build the close with the Squads close builder, and check the built bytes with
 * `verifyPrepared` against an intent made only from what the screen showed (PLAN section 3.3).
 *
 * Nothing in the intent comes from the prepared transaction. The route names the multisig and the
 * index, the device's own read names the vault, and the payload hash covers the bytes whose decode
 * the sheet puts on screen. No server is read, and the wallet is never asked before the check.
 */
import { AddressLookupTableAccount, PublicKey } from "@solana/web3.js";
import type {
  AccountInfo, Address, DecodedAction, PreparedTx, ProposalStatus, ReadOptions, Rpc, SignIntent, Sig, SignatureStatus, U64, VerifiedRead,
} from "@opensquadron/contracts";
import { decodeConfigTransaction, decodeInstructions, decompileStoredMessage } from "@opensquadron/decode";
import { SolanaRpc } from "@opensquadron/solana";
import { createSquadsCloseBuilders, decodeSquadsAccount, proposalStatus, squadronSnapshot } from "@opensquadron/squads";
import { decodeTransactionAccount, proposalPda, sha256Hex, transactionPda, verifyPrepared } from "@opensquadron/txcheck";
import type { TransactionAccount, TxRefusal } from "@opensquadron/txcheck";
import { decode as decodeJupiter } from "@opensquadron/venue-jupiter";
import { decode as decodePercolator } from "@opensquadron/venue-percolator";
import { broadcastTransaction, createBroadcaster, createBroadcastPair } from "../../data/live/broadcast.ts";
import type { BroadcasterConfig, BroadcastPairClients, BroadcastResult } from "../../data/live/broadcast.ts";
import { closeRule } from "./model.ts";
import type { BlockedReason } from "./model.ts";

/** The proposal as this device read it from both endpoints, and the payload it decoded. */
export interface ReclaimRead {
  kind: "read";
  endpoints: [string, string];
  multisig: Address;
  index: U64;
  txKind: "vault" | "config";
  status: ProposalStatus | "none";
  stale: boolean;
  /** Where the rent goes: the collector in the multisig account as both endpoints returned it. */
  collector: Address | null;
  /** Vault the payload runs as; null for a settings transaction. */
  vaultIndex: number | null;
  actions: DecodedAction[];
  /** The bytes that were decoded and shown: what the intent's payload hash covers. */
  payload: Uint8Array;
  /** The transaction account as read: evidence for `verifyPrepared`. */
  transactionAccount: Uint8Array;
  /** A fingerprint of the exact accounts behind the review. Slots advance even when the data agrees. */
  reviewHash: string;
  /** Null when the program will close it; otherwise why not. */
  blocked: BlockedReason | null;
}

export type ReclaimResult = ReclaimRead | { kind: "mismatch"; endpoints: [string, string] } | { kind: "gone" };

export interface ReclaimBroadcastOptions {
  readonly signature?: Sig;
  readonly resumeOnly?: boolean;
  readonly signal?: AbortSignal;
}

export interface ReclaimPort {
  /** A fresh two-endpoint read of one proposal. */
  read(multisig: Address, index: U64): Promise<ReclaimResult>;
  /** Builds the close on this device. Never signs or sends. */
  prepare(read: ReclaimRead, payer: Address): Promise<PreparedTx>;
  /** Sends signed bytes through the shared broadcaster's first round. */
  send(signedB64: string): Promise<Sig>;
  /** Polls until confirmed or failed. */
  confirm(signature: Sig, lastValidBlockHeight: number): Promise<SignatureStatus>;
  /** Broadcasts (or resumes watching) signed close bytes through the shared web broadcaster. */
  broadcast(signedB64: string, lastValidBlockHeight: number, options?: ReclaimBroadcastOptions): Promise<BroadcastResult>;
}

/** Decodes the payload the intent hashes. It receives exactly the bytes the intent covers. */
export type PayloadDecoder = (
  tx: TransactionAccount,
  tables: readonly AddressLookupTableAccount[],
  context: { transaction: AccountInfo; snapshot: ReturnType<typeof squadronSnapshot> },
) => DecodedAction[];

const VENUE_DECODERS = [decodeJupiter, decodePercolator];

/** The stored vault message through its lookup tables, then each venue decoder, then the registry. */
export const livePayloadDecoder: PayloadDecoder = (tx, tables, context) => {
  if (tx.kind === "config") return decodeConfigTransaction(context.transaction, context.snapshot).actions;
  const actions: DecodedAction[] = [];
  for (const ix of decompileStoredMessage(tx.payload, { encoding: "compact", lookupTables: tables })) {
    let venue: DecodedAction | null = null;
    for (const d of VENUE_DECODERS) {
      venue = d(ix);
      if (venue) break;
    }
    actions.push(...(venue ? [venue] : decodeInstructions([ix]).actions));
  }
  return actions;
};

function bytes(info: AccountInfo): Uint8Array {
  return Uint8Array.from(atob(info.dataB64), (c) => c.charCodeAt(0));
}

export interface PortOptions {
  rpc: Rpc;
  /** Optional single-attempt two-endpoint pair for the shared web broadcaster. */
  broadcast?: BroadcastPairClients;
  /** Optional broadcaster timing overrides (used by tests). */
  broadcastOptions?: Pick<BroadcasterConfig, "resendIntervalMs" | "pollIntervalMs" | "expiryPollIntervalMs" | "confirmTimeoutMs" | "now" | "sleep">;
  decode?: PayloadDecoder;
  confirm?: (signature: Sig, lastValidBlockHeight: number) => Promise<SignatureStatus>;
  now?: () => number;
}

export function createReclaimPort({ rpc, broadcast, broadcastOptions, decode = livePayloadDecoder, confirm, now = Date.now }: PortOptions): ReclaimPort {
  async function read(multisig: Address, index: U64): Promise<ReclaimResult> {
    const i = BigInt(index);
    const proposal = proposalPda(multisig, i);
    const transaction = transactionPda(multisig, i);
    const result = await rpc.readVerified([multisig, proposal, transaction]);
    const endpoints: [string, string] = [result.read.endpoints[0] ?? "", result.read.endpoints[1] ?? ""];
    if (!result.read.match) return { kind: "mismatch", endpoints };
    if (!endpoints[0] || !endpoints[1] || endpoints[0] === endpoints[1]) throw new Error("The two endpoints are the same");
    const [mInfo, pInfo, tInfo] = result.accounts;
    if (!mInfo) throw new Error("The squadron was not found on both endpoints");
    if (mInfo.address !== multisig) throw new Error("The endpoints answered for another squadron");
    // Closing leaves no transaction account behind: nothing is left to reclaim.
    if (!tInfo) return { kind: "gone" };
    if (tInfo.address !== transaction || (pInfo && pInfo.address !== proposal)) throw new Error("The endpoints answered for other accounts");
    const snapshot = squadronSnapshot(mInfo, []);
    const tx = decodeTransactionAccount(bytes(tInfo));
    if (tx.multisig !== multisig || tx.index !== i) throw new Error("The transaction account belongs to another proposal");
    let status: ProposalStatus | "none" = "none";
    let stale = i <= BigInt(snapshot.staleTransactionIndex);
    if (pInfo) {
      const p = decodeSquadsAccount(pInfo, "Proposal");
      if (p.multisig.toBase58() !== multisig || p.transactionIndex.toString() !== index) throw new Error("The proposal account belongs to another proposal");
      const s = proposalStatus(p, snapshot, tx.kind);
      status = s.status;
      stale = s.stale;
    }
    const lookups = tx.kind === "vault" ? tx.message.addressTableLookups.map((l) => l.accountKey) : [];
    const evidence = result.read.accounts.map(({ address, dataHash }) => [address, dataHash]);
    let tables: AddressLookupTableAccount[] = [];
    if (lookups.length > 0) {
      const t = await rpc.readVerified(lookups, { minContextSlot: Math.min(...result.read.accounts.map((a) => a.slot)) });
      if (!t.read.match) return { kind: "mismatch", endpoints };
      if (t.read.endpoints[0] !== endpoints[0] || t.read.endpoints[1] !== endpoints[1]) return { kind: "mismatch", endpoints };
      evidence.push(...t.read.accounts.map(({ address, dataHash }) => [address, dataHash]));
      tables = t.accounts.map((info, k) => {
        if (!info || info.address !== lookups[k]) throw new Error("A lookup table of this proposal was not found");
        return new AddressLookupTableAccount({ key: new PublicKey(lookups[k]!), state: AddressLookupTableAccount.deserialize(bytes(info)) });
      });
    }
    const rule = closeRule({ kind: tx.kind, status, stale, collector: snapshot.rentCollector });
    return {
      kind: "read",
      endpoints,
      multisig,
      index,
      txKind: tx.kind,
      status,
      stale,
      collector: snapshot.rentCollector,
      vaultIndex: tx.kind === "vault" ? tx.vaultIndex : null,
      actions: decode(tx, tables, { transaction: tInfo, snapshot }),
      payload: tx.payload,
      transactionAccount: bytes(tInfo),
      reviewHash: sha256Hex(new TextEncoder().encode(JSON.stringify(evidence))),
      blocked: rule.state === "closable" ? null : rule.reason,
    };
  }

  async function poll(signature: Sig): Promise<SignatureStatus> {
    const deadline = now() + 90_000;
    while (now() < deadline) {
      const [status] = await rpc.getSignatureStatuses([signature]);
      if (status?.err) return status;
      if (status && (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized")) return status;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error("Confirmation timed out");
  }

  const firstRoundBroadcaster = createBroadcaster({
    rpc,
    ...(broadcast ? { endpoints: broadcast.endpoints, checkBlockhashExpiry: broadcast.checkBlockhashExpiry } : {}),
    ...broadcastOptions,
    ...(confirm ? { confirm } : {}),
    now,
  });

  async function sendFirstRound(signedB64: string): Promise<Sig> {
    const first = await firstRoundBroadcaster.sendFirstRound(signedB64);
    if (first.accepted && first.signature !== undefined) return first.signature;
    throw first.error ?? new Error(first.message ?? "Not sent");
  }

  function broadcastClose(
    signedB64: string,
    lastValidBlockHeight: number,
    options: ReclaimBroadcastOptions = {},
  ): Promise<BroadcastResult> {
    return broadcastTransaction({
      rpc,
      ...(broadcast ? { endpoints: broadcast.endpoints, checkBlockhashExpiry: broadcast.checkBlockhashExpiry } : {}),
      ...broadcastOptions,
      ...(confirm && !broadcast ? { confirm } : {}),
      signed: signedB64,
      ...(options.signature ? { signature: options.signature } : {}),
      lastValidBlockHeight,
      resumeOnly: options.resumeOnly ?? false,
      ...(options.signal ? { signal: options.signal } : {}),
      now,
    });
  }

  return {
    read,
    prepare: (r, payer) => createSquadsCloseBuilders(rpc).close({ multisig: r.multisig, index: r.index, payer }),
    send: sendFirstRound,
    confirm: confirm ?? poll,
    broadcast: broadcastClose,
  };
}

/**
 * The intent of a close: only what the screen showed. The route's multisig and index, the vault
 * from the device read, and the hash of the payload whose decode is on screen.
 */
export function intentOf(read: Pick<ReclaimRead, "multisig" | "index" | "vaultIndex" | "payload">): SignIntent {
  return { action: "close", multisig: read.multisig, vaultIndex: read.vaultIndex, transactionIndex: read.index, payloadHash: sha256Hex(read.payload) };
}

export type CheckResult = { ok: true; bytes: Uint8Array } | { ok: false; refusal: TxRefusal };

/** The last check before the wallet opens. Nothing here comes from `prepared` except the bytes under check. */
export function checkBeforeWallet(prepared: PreparedTx, payer: Address, read: ReclaimRead): CheckResult {
  const r = verifyPrepared(prepared, payer, intentOf(read), { transactionAccount: read.transactionAccount });
  if (!r.ok) return { ok: false, refusal: r.refusal };
  // The program enforces the current collector. Independently bind the account in
  // the actual instruction to the destination the member saw before holding.
  if (read.blocked || !read.collector || r.tx.squads.length !== 1 || r.tx.squads[0]?.accounts.rentCollector !== read.collector) {
    return { ok: false, refusal: { code: "declarationMismatch", message: "The rent destination changed. Check the proposal again." } };
  }
  return { ok: true, bytes: r.tx.bytes };
}

/** Compare the review again at the hold and on wallet return. */
export function sameReclaim(shown: ReclaimRead, next: ReclaimResult): boolean {
  return next.kind === "read" && next.blocked === null && shown.blocked === null &&
    shown.multisig === next.multisig && shown.index === next.index &&
    shown.status === next.status && shown.stale === next.stale &&
    shown.collector !== null && shown.collector === next.collector &&
    shown.txKind === next.txKind && shown.vaultIndex === next.vaultIndex &&
    shown.endpoints[0] === next.endpoints[0] && shown.endpoints[1] === next.endpoints[1] &&
    shown.reviewHash === next.reviewHash && sha256Hex(shown.transactionAccount) === sha256Hex(next.transactionAccount) &&
    sha256Hex(shown.payload) === sha256Hex(next.payload);
}

function messageOf(wire: Uint8Array): Uint8Array {
  // A transaction is a compact-u16 signature count, the signatures, then the message.
  let count = 0;
  let shift = 0;
  let i = 0;
  for (;;) {
    const b = wire[i++];
    if (b === undefined) throw new Error("The transaction is empty");
    count |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  return wire.subarray(i + 64 * count);
}

/** True when the wallet returned the same message it was asked to sign, byte for byte. */
export function sameMessage(checked: Uint8Array, signed: Uint8Array): boolean {
  const a = messageOf(checked);
  const b = messageOf(signed);
  return a.length === b.length && a.every((x, k) => x === b[k]);
}

/** True when the fee payer's signature slot holds a signature (not all zero). */
export function payerSigned(signed: Uint8Array): boolean {
  let i = 0;
  while ((signed[i] ?? 0) & 0x80) i++;
  const first = signed.subarray(i + 1, i + 65);
  return first.length === 64 && first.some((x) => x !== 0);
}

/**
 * `readVerified` with no accounts has nothing to compare; the Squads builders ask for it when a
 * message names no lookup table. Answer it here without a network call; every other read goes to
 * both endpoints unchanged.
 */
function emptyReadsAgree(rpc: SolanaRpc, pair: readonly [string, string]): Rpc {
  return new Proxy(rpc, {
    get(target, prop, receiver) {
      if (prop === "readVerified") {
        return async (addresses: Address[], o?: ReadOptions): Promise<{ accounts: (AccountInfo | null)[]; read: VerifiedRead }> => {
          if (addresses.length === 0) return { accounts: [], read: { match: true, endpoints: [pair[0], pair[1]], accounts: [] } };
          return target.readVerified(addresses, o);
        };
      }
      const value = Reflect.get(target, prop, receiver) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  }) as Rpc;
}

/** Release builds: the settings' two endpoints, the Squads close builder and the decoders, on this device. */
export function createLivePort(pair: readonly [string, string]): ReclaimPort {
  const rpc = new SolanaRpc([pair[0], pair[1]]);
  return createReclaimPort({
    rpc: emptyReadsAgree(rpc, pair),
    broadcast: createBroadcastPair(pair),
    confirm: (signature, lastValidBlockHeight) => rpc.confirm(signature, { lastValidBlockHeight }),
  });
}
