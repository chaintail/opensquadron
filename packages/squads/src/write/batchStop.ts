import { PublicKey } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import { AccountInfoSchema, VerifiedReadSchema, VoteArgsSchema, verifiedDataHash } from '@opensquadron/contracts';
import type { Address, PreparedTx, Rpc, U64, VerifiedRead, WriteBuilderOptions } from '@opensquadron/contracts';
import { checkEndpointPair, normalizePriorityFeeOptions } from '@opensquadron/solana';
import { DEFAULT_MAX_PRIORITY_FEE_LAMPORTS } from '@opensquadron/txcheck';
import { Buffer } from './bytes.ts';
import { prepare, SigningReadError, squadsBytes } from './wire.ts';

type StopVote = { multisig: Address; index: U64; member: Address; vote: 'reject' | 'cancel'; reviewed: VerifiedRead };
const receipt = VerifiedReadSchema.extend({
  accounts: VerifiedReadSchema.shape.accounts.element.strict().array().length(3),
}).strict();
const stopVote = VoteArgsSchema.omit({ andExecute: true }).extend({
  vote: VoteArgsSchema.shape.vote.exclude(['approve']), reviewed: receipt,
}).strict();

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new SigningReadError(message);
}

/** Squads v4 Proposal::size reserves three pubkey vectors, each sized for the full membership. */
export function batchCancellationNeedsResize(proposalByteLength: number, currentMemberCount: number): boolean {
  if (!Number.isSafeInteger(proposalByteLength) || proposalByteLength < 0 ||
      !Number.isSafeInteger(currentMemberCount) || currentMemberCount < 1 || currentMemberCount > 65_535) {
    throw new RangeError('Invalid proposal allocation or member count');
  }
  return proposalByteLength < 70 + 3 * 32 * currentMemberCount;
}

export class BatchCancellationResizeRequired extends Error {
  readonly code = 'BATCH_CANCELLATION_RESIZE_REQUIRED';
  constructor() {
    super('Cancelling this batch may require additional rent from the voter for a larger proposal account.');
    this.name = 'BatchCancellationResizeRequired';
  }
}

function pair(read: VerifiedRead) {
  check(read.match && checkEndpointPair(...read.endpoints).ok, 'Batch review requires two matching independent RPCs');
  return read.endpoints.map(endpoint => {
    const url = new URL(endpoint);
    check(['https:', 'http:'].includes(url.protocol) && !url.hash, 'Invalid batch review endpoint');
    url.pathname = url.pathname.replace(/\/+$/, '');
    return url.href;
  }).sort();
}

function identity(a: StopVote) {
  const multisigPda = new PublicKey(a.multisig);
  const member = new PublicKey(a.member);
  const transactionIndex = BigInt(a.index);
  check(multisigPda.toBase58() === a.multisig && transactionIndex > 0n, 'Invalid batch identity');
  check(member.toBase58() === a.member && PublicKey.isOnCurve(member.toBytes()) && !member.equals(PublicKey.default),
    'Batch voting requires a wallet public key');
  const [proposal, proposalBump] = squads.getProposalPda({ multisigPda, transactionIndex });
  const [batch, batchBump] = squads.getTransactionPda({ multisigPda, index: transactionIndex });
  const addresses = [a.multisig, proposal.toBase58(), batch.toBase58()];
  const endpoints = pair(a.reviewed);
  check(a.reviewed.accounts.every((r, i) => r.address === addresses[i] && r.slot > 0),
    'Review the exact multisig, proposal and batch before voting');
  const floor = Math.max(...a.reviewed.accounts.map(r => r.slot));
  return { multisigPda, member, transactionIndex, proposalBump, batchBump, addresses, endpoints, floor };
}

type Identity = ReturnType<typeof identity>;

/** The receipt uses SHA256(0x01 || data). The independent SignIntent hashes the untagged batch. */
async function current(rpc: Rpc, a: StopVote, id: Identity, minContextSlot: number) {
  const fresh = await rpc.readVerified([...id.addresses], { minContextSlot });
  const read = receipt.parse(fresh.read);
  check(pair(read).every((endpoint, i) => endpoint === id.endpoints[i]), 'Batch review RPC pair changed');
  check(fresh.accounts.length === 3, 'Missing batch accounts');
  const bytes = await Promise.all([
    squads.generated.multisigDiscriminator, squads.generated.proposalDiscriminator, squads.generated.batchDiscriminator,
  ].map(async (discriminator, i) => {
    const account = AccountInfoSchema.parse(fresh.accounts[i]);
    const r = read.accounts[i]!;
    check(account.address === id.addresses[i] && r.address === account.address && account.lamports !== '0' &&
      r.slot === account.slot && r.slot >= minContextSlot, 'Missing, reordered or stale batch evidence');
    const data = squadsBytes(account, discriminator);
    check(data.toString('base64') === account.dataB64 && r.dataHash === a.reviewed.accounts[i]!.dataHash &&
      r.dataHash === await verifiedDataHash(data), 'The batch or its voting rules changed. Review it again.');
    return data;
  }));
  return { multisig: bytes[0]!, proposal: bytes[1]!, batch: bytes[2]!, floor: Math.max(...read.accounts.map(r => r.slot)) };
}

function ordered(keys: PublicKey[]) {
  return keys.every((key, i) => !i || Buffer.compare(keys[i - 1]!.toBuffer(), key.toBuffer()) < 0);
}

function eligible(a: StopVote, id: Identity, data: Awaited<ReturnType<typeof current>>) {
  const [m] = squads.accounts.Multisig.deserialize(data.multisig);
  const [p] = squads.accounts.Proposal.deserialize(data.proposal);
  const [b] = squads.accounts.Batch.deserialize(data.batch);
  const [multisig, bump] = squads.getMultisigPda({ createKey: m.createKey });
  check(multisig.equals(id.multisigPda) && m.bump === bump && p.multisig.equals(multisig) && p.bump === id.proposalBump &&
    p.transactionIndex.toString() === a.index && b.multisig.equals(multisig) && b.index.toString() === a.index &&
    b.bump === id.batchBump && b.vaultBump === squads.getVaultPda({ multisigPda: multisig, index: b.vaultIndex })[1],
    'Batch account identity mismatch');
  check(data.batch.length === 91 && b.executedTransactionIndex < b.size, 'No remaining batch items');
  const latest = BigInt(m.transactionIndex.toString());
  const staleAt = BigInt(m.staleTransactionIndex.toString());
  const stale = id.transactionIndex <= staleAt;
  const voters = new Set(m.members.filter(k => k.permissions.mask & 2).map(k => k.key.toBase58()));
  check(latest >= id.transactionIndex && staleAt <= latest && m.timeLock <= 90 * 86_400 &&
    m.members.length <= 65_535 && ordered(m.members.map(k => k.key)) && m.members.every(k => k.permissions.mask < 8) &&
    m.members.some(k => k.permissions.mask & 1) && m.members.some(k => k.permissions.mask & 4) &&
    m.threshold >= 1 && m.threshold <= voters.size, 'Invalid current batch governance');
  check(voters.has(a.member), 'Only a current voting member can stop a batch');
  const approvals = new Set(p.approved.map(k => k.toBase58()));
  check([p.approved, p.rejected, p.cancelled].every(ordered) && !p.rejected.some(k => approvals.has(k.toBase58())),
    'Invalid batch votes');
  // A stale approval can outlive its old roster and threshold. Cancellation uses today's threshold.
  if (!stale) {
    check(m.members.some(k => k.key.equals(b.creator) && (k.permissions.mask & 1)) &&
      [...p.approved, ...p.rejected, ...p.cancelled].every(k => voters.has(k.toBase58())) &&
      p.rejected.length < voters.size - m.threshold + 1 && p.cancelled.length < m.threshold,
      'Batch votes do not match current governance');
  }
  if (a.vote === 'reject') {
    check(p.status.__kind === 'Active' && !stale && !b.executedTransactionIndex &&
      p.approved.length < m.threshold && !p.cancelled.length && !p.rejected.some(k => k.equals(id.member)),
      'Only a current active batch can receive a new rejection');
  } else {
    check(p.status.__kind === 'Approved' && p.approved.length > 0 && (stale || p.approved.length === m.threshold) &&
      !p.cancelled.some(k => k.equals(id.member)), 'Only an approved batch can receive a new cancellation vote');
    if (batchCancellationNeedsResize(data.proposal.length, m.members.length)) throw new BatchCancellationResizeRequired();
  }
}

function fees(options: WriteBuilderOptions): WriteBuilderOptions {
  const { priorityFee, maxPriorityFeeLamports } = options;
  check(Object.keys(options).every(k => k === 'priorityFee' || k === 'maxPriorityFeeLamports') &&
    (priorityFee === undefined || Object.keys(priorityFee).every(k => k === 'floorMicroLamports' || k === 'ceilingMicroLamports')),
    'Unexpected batch vote options');
  check(maxPriorityFeeLamports === undefined || (typeof maxPriorityFeeLamports === 'bigint' &&
    maxPriorityFeeLamports >= 0n && maxPriorityFeeLamports <= DEFAULT_MAX_PRIORITY_FEE_LAMPORTS), 'Invalid priority fee cap');
  return { priorityFee: normalizePriorityFeeOptions(priorityFee), maxPriorityFeeLamports };
}

/** Prepare one protective vote. The caller must independently verify the current human wallet,
 * reviewed bytes and SignIntent at handoff. The program itself does not lock subsequent changes. */
export async function prepareBatchStopVote(rpc: Rpc, args: StopVote, options: WriteBuilderOptions = {}): Promise<PreparedTx> {
  const a = stopVote.parse(args);
  const id = identity(a);
  const feeOptions = fees(options);
  const snapshot = await current(rpc, a, id, id.floor);
  eligible(a, id, snapshot);
  const { multisigPda, member, transactionIndex } = id;
  const cancel = a.vote === 'cancel';
  const build = cancel ? squads.instructions.proposalCancelV2 : squads.instructions.proposalReject;
  const vote = build({ multisigPda, member, transactionIndex });
  const tx = await prepare(rpc, {
    purpose: 'proposal.vote', multisig: a.multisig, transactionIndex: a.index, feePayer: a.member,
    squadsInstructions: [cancel ? 'proposal_cancel_v2' : 'proposal_reject'], preludePrograms: [],
  }, [vote], [], feeOptions);
  // Neither vote instruction itself contains the reviewed transaction hash. Detect a change while simulating.
  await current(rpc, a, id, snapshot.floor);
  return tx;
}
