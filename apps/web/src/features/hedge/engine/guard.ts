/** Device-only checks shared by open, collateral and close proposals. Read projections from the
 * website or a hosted provider never identify the vault, permission, index or signing payload. */
import { VersionedTransaction } from "@solana/web3.js";
import type { Address, PreparedTx, Rpc, SignIntent } from "@opensquadron/contracts";
import { checkEndpointPair, forgetSharedReads } from "@opensquadron/solana";
import { squadronSnapshot } from "@opensquadron/squads";
import { proposalPda, sha256Hex, transactionPda, vaultPda, verifyPrepared } from "@opensquadron/txcheck";
import { verified } from "../../../data/live/verified.ts";
import type { BroadcastPairClients } from "../../../data/live/broadcast.ts";
import { verifySignedTransaction } from "../../sign/intent.ts";

export const CHANGED = "The wallet, vault or proposal changed. Review a fresh proposal.";
export const REFUSED = "The wallet returned an invalid signature or changed the transaction. Nothing was sent.";
export const MISMATCH = "The two independent endpoints did not match. Signing is blocked.";

export interface Authority {
  readonly multisig: Address;
  readonly vaultIndex: number;
  readonly vault: Address;
  readonly index: string;
  readonly timeLockSec: number;
  readonly fingerprint: string;
  readonly endpoints: readonly [string, string];
  readonly slot: number;
  readonly proposers: readonly Address[];
  readonly members: readonly Address[];
}

/** The reader checks the tagged account hash, identity and slot for every receipt, even an
 * absent account. A later slot is allowed, a different authority or index is not. */
export async function authority(
  rpc: Rpc, multisig: Address, vaultIndex: number, previous?: Authority, minSlot = 0,
): Promise<Authority> {
  if (!Number.isInteger(vaultIndex) || vaultIndex < 0 || vaultIndex > 255) throw new Error(CHANGED);
  const addresses = previous ? [multisig, transactionPda(multisig, BigInt(previous.index)), proposalPda(multisig, BigInt(previous.index))] : [multisig];
  const minContextSlot = Math.max(previous?.slot ?? 0, minSlot);
  forgetSharedReads();
  const { accounts, read } = await verified(rpc, addresses, { commitment: "confirmed", minContextSlot });
  if (!read || read.endpoints.length !== 2 || !checkEndpointPair(...read.endpoints).ok ||
      read.accounts.length !== addresses.length || read.accounts.some((r, i) => r.address !== addresses[i] ||
        !Number.isSafeInteger(r.slot) || r.slot < minContextSlot)) throw new Error(MISMATCH);
  const info = accounts[0];
  if (!info || info.executable || accounts.slice(1).some(a => a !== null)) throw new Error(CHANGED);
  const state = squadronSnapshot(info, [], [vaultIndex]);
  const index = (BigInt(state.transactionIndex) + 1n).toString();
  const fingerprint = read.accounts[0]!.dataHash;
  const vault = vaultPda(multisig, vaultIndex);
  if (previous && (previous.multisig !== multisig || previous.vault !== vault || previous.vaultIndex !== vaultIndex ||
      previous.index !== index || previous.fingerprint !== fingerprint ||
      read.endpoints.some((endpoint, i) => endpoint !== previous.endpoints[i]))) throw new Error(CHANGED);
  return Object.freeze({
    multisig, vaultIndex, vault, index, timeLockSec: state.timeLockSec, fingerprint, slot: info.slot,
    endpoints: Object.freeze([read.endpoints[0], read.endpoints[1]] as const),
    proposers: Object.freeze(state.members.filter(m => m.initiate).map(m => m.key)),
    members: Object.freeze(state.members.filter(m => m.initiate || m.vote || m.execute).map(m => m.key)),
  });
}

export function requireProposer(read: Authority, creator: Address): void {
  if (!read.proposers.includes(creator)) throw new Error("This wallet cannot propose for this squadron.");
}

export function proposalIntent(read: Authority, payload: Uint8Array): SignIntent {
  return Object.freeze({
    action: "vault.create", multisig: read.multisig, vaultIndex: read.vaultIndex,
    transactionIndex: read.index, payloadHash: sha256Hex(payload),
  });
}

export function ensureActive(signal?: AbortSignal, current?: () => boolean) {
  if (signal?.aborted || (current && !current())) throw new Error(CHANGED);
}

interface Release {
  rpc: Rpc;
  read: Authority;
  creator: Address;
  prepared: PreparedTx;
  intent: SignIntent;
  reviewedWireHash: string;
  reviewedHeight: number;
  sign(tx: VersionedTransaction): Promise<VersionedTransaction>;
  current?: () => boolean;
  signal?: AbortSignal;
  broadcast?: BroadcastPairClients;
  verifyPlan(): Promise<void>;
}

/** Repeat the complete venue and authority checks immediately before invoking the wallet and
 * again after it responds. Nothing leaves this function until the payer signature verifies. */
export async function releaseProposal(input: Release) {
  const { sign, intent, creator, rpc, signal, current, broadcast } = input;
  const active = () => ensureActive(signal, current);
  let state = input.read;
  requireProposer(state, creator);
  const wire = () => {
    const result = verifyPrepared(input.prepared, creator, intent);
    if (!result.ok || intent.action !== "vault.create" || intent.multisig !== state.multisig ||
        intent.vaultIndex !== state.vaultIndex || intent.transactionIndex !== state.index ||
        input.prepared.lastValidBlockHeight !== input.reviewedHeight ||
        sha256Hex(result.tx.bytes) !== input.reviewedWireHash) throw new Error(CHANGED);
    return Uint8Array.from(result.tx.bytes);
  };
  const check = async () => {
    active();
    forgetSharedReads();
    await input.verifyPlan();
    active();
    const expiry = await broadcast?.checkBlockhashExpiry(input.reviewedHeight);
    if (expiry && expiry.state !== "valid") throw new Error("The proposal may have expired. Refresh and review again.");
    state = await authority(rpc, state.multisig, state.vaultIndex, state, expiry ? Math.max(...expiry.slots) : 0);
    requireProposer(state, creator);
    active();
    return wire();
  };
  const unsigned = await check();
  const signed = Uint8Array.from((await sign(VersionedTransaction.deserialize(unsigned.slice()))).serialize());
  active();
  const verified = verifySignedTransaction(unsigned, signed, creator);
  if (!verified.ok) throw new Error(REFUSED);
  await check();
  active();
  return { signature: verified.signature, signed };
}
