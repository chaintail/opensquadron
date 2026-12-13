import { PublicKey, SystemProgram } from '@solana/web3.js';
import { generated, getMultisigPda, getProposalPda, getTransactionPda, getVaultPda, types } from '@sqds/multisig';
import { ProposalViewSchema, VerifiedReadSchema } from '@opensquadron/contracts';
import type { AccountInfo, Address, ProposalView, Rpc, U64, VerifiedRead } from '@opensquadron/contracts';
import { decodeMultisig, decodeSquadsAccount, requireAddress, squadronSnapshot } from './accounts.ts';
import { assertSameProposal, pageAddresses, proposalAt, proposalViews, samePair, verified, withReadSignal } from './page.ts';
import { SQUADS_PROGRAM_ID, u64, vaultPda } from './pdas.ts';

const votes = [
  ['approve', generated.proposalApproveInstructionDiscriminator],
  ['reject', generated.proposalRejectInstructionDiscriminator],
  ['cancel', generated.proposalCancelInstructionDiscriminator],
  ['cancelV2', generated.proposalCancelV2InstructionDiscriminator],
] as const;
const system = SystemProgram.programId.toBase58();

export interface NestedVote {
  choice: (typeof votes)[number][0];
  vault: Address;
  multisig: Address;
  proposal: Address;
}

type Decision = Pick<ProposalView, 'multisig' | 'index' | 'kind' | 'status' | 'stale' | 'threshold' | 'rejectCutoff' |
  'approved' | 'rejected' | 'cancelled' | 'vaultIndex' | 'executableAt'> & { timeLockSec: number; voters: number; retainedCancellations: number };

export interface NestedVoteReview {
  vote: NestedVote;
  source: Decision;
  target: Decision;
  membership: 'voter' | 'nonvoter' | 'absent';
  payment?: { vault: Address; recipient: Address; lamports: U64 };
  read: VerifiedRead;
}

function sourceAddresses(p: ProposalView) {
  const source = pageAddresses(p.multisig, [p.index]);
  if (!u64(p.index) || source[1] !== p.pdas.proposal || source[2] !== p.pdas.transaction) throw new Error('Invalid source PDA');
  const read = VerifiedReadSchema.parse(p.read);
  samePair(read);
  const addresses = new Set(read.accounts.map(a => a.address));
  if (!read.match || addresses.size > 100 || addresses.size !== read.accounts.length || read.accounts.some(a => !a.slot) ||
      source.some(key => !addresses.has(key))) throw new Error('Incomplete vote evidence');
  return source;
}

/** Recognize only the SDK's exact single, static, memo-free vote. This hint never authorizes an
 * action. In particular the instruction contains a proposal address, not a transaction index. */
export function nestedVoteCandidate(p: ProposalView): NestedVote | null {
  if (p.kind !== 'vault' || p.vaultIndex === undefined || !p.innerMessageB64 || p.innerMessageB64.length > 256) return null;
  try {
    const bytes = Buffer.from(p.innerMessageB64, 'base64');
    if (bytes.toString('base64') !== p.innerMessageB64) return null;
    const [message, end] = types.transactionMessageBeet.deserialize(bytes);
    const { accountKeys, instructions } = message;
    const ix = instructions[0];
    if (end !== bytes.length || message.numSigners !== 1 || message.numWritableSigners !== 1 ||
        message.numWritableNonSigners !== 1 || message.addressTableLookups.length || instructions.length !== 1 ||
        !ix || ix.programIdIndex !== 2 || ix.data.length !== 9 || ix.data[8] !== 0) return null;
    const choice = votes.find(([, discriminator]) => discriminator.every((byte, i) => ix.data[i] === byte))?.[0];
    if (!choice) return null;
    const indexes = choice === 'cancelV2' ? [3, 0, 1, 4] : [3, 0, 1];
    const keys = accountKeys.map(k => k.toBase58());
    const [vault, proposal, program, multisig] = keys;
    if (!vault || !proposal || program !== SQUADS_PROGRAM_ID || !multisig || keys.length !== indexes.length + 1 ||
        (choice === 'cancelV2' && keys[4] !== system) || ix.accountIndexes.length !== indexes.length ||
        indexes.some((index, i) => ix.accountIndexes[i] !== index) || vaultPda(p.multisig, p.vaultIndex) !== vault ||
        PublicKey.isOnCurve(multisig) || PublicKey.isOnCurve(proposal) || proposal === system || multisig === system) return null;
    const accounts = [...sourceAddresses(p), ...keys];
    if (new Set(accounts).size !== accounts.length) return null;
    // SQ-01's projection is undecoded. If a decoder has run, its full raw instruction must agree.
    if (p.actions.length) {
      const action = p.actions[0];
      if (p.actions.length !== 1 || action?.kind !== 'unknown' || action.programId !== program ||
          action.dataHex !== Buffer.from(ix.data).toString('hex') || action.accounts.length !== indexes.length ||
          indexes.some((keyIndex, i) => {
            const key = action.accounts[i];
            return !key || key.pubkey !== keys[keyIndex] || key.isSigner !== (keyIndex === 0) || key.isWritable !== (keyIndex < 2);
          })) return null;
    }
    return { choice, vault, proposal, multisig };
  } catch {
    return null;
  }
}

function decision(p: ProposalView, info: AccountInfo): Decision {
  const { multisig, index, kind, status, stale, threshold, rejectCutoff, approved, rejected, cancelled, vaultIndex, executableAt } = p;
  const { timeLockSec, members } = squadronSnapshot(info, []);
  const voting = new Set(members.filter(m => m.vote).map(m => m.key));
  const roster = new Set(members.map(m => m.key));
  const retainedCancellations = cancelled.filter(key => roster.has(key)).length;
  if (new Set([...approved, ...rejected]).size !== approved.length + rejected.length ||
      new Set(cancelled).size !== cancelled.length) throw new Error('Conflicting proposal votes');
  // An approved proposal can outlive its original roster and threshold.
  if (!stale && ([...approved, ...rejected, ...cancelled].some(key => !voting.has(key)) ||
      (status === 'active' && (approved.length >= threshold || rejected.length >= rejectCutoff || cancelled.length)) ||
      (status === 'approved' && (approved.length !== threshold || cancelled.length >= threshold)))) {
    throw new Error('Inconsistent proposal votes');
  }
  return { multisig, index, kind, status, stale, threshold, rejectCutoff, approved, rejected, cancelled, vaultIndex, executableAt,
    timeLockSec, voters: voting.size, retainedCancellations };
}

function checkTransaction(p: ProposalView, accounts: AccountInfo[]) {
  const multisigPda = new PublicKey(p.multisig);
  const transactionIndex = u64(p.index);
  const m = decodeMultisig(accounts[0]!);
  const proposal = decodeSquadsAccount(accounts[1]!, 'Proposal');
  if (m.bump !== getMultisigPda({ createKey: m.createKey })[1] ||
      proposal.bump !== getProposalPda({ multisigPda, transactionIndex })[1] || p.kind === 'batch') {
    throw new Error('Unsupported governance context');
  }
  const tx = decodeSquadsAccount(accounts[2]!, p.kind === 'vault' ? 'VaultTransaction' : 'ConfigTransaction');
  // The two immutable transaction accounts are allocated at their exact packed length.
  // Mutable proposal and multisig accounts, in contrast, may have unused capacity.
  if (!Buffer.from(tx.serialize()[0]).equals(Buffer.from(accounts[2]!.dataB64, 'base64'))) {
    throw new Error('Unexpected transaction bytes');
  }
  if (tx.bump !== getTransactionPda({ multisigPda, index: transactionIndex })[1]) throw new Error('Invalid transaction bump');
  if ('message' in tx) {
    const [vault, bump] = getVaultPda({ multisigPda, index: tx.vaultIndex });
    if (bump !== tx.vaultBump || tx.ephemeralSignerBumps.length || !tx.message.accountKeys[0]?.equals(vault)) {
      throw new Error('Unexpected vault signer');
    }
    return tx.message;
  }
  if (tx.actions.length !== 1) throw new Error('Unsupported configuration context');
  return undefined;
}

/** No recursion or hidden Squads calls. Never infer a payment amount from a general vault action. */
function targetPayment(message: ReturnType<typeof checkTransaction>, excluded: Address[]): NestedVoteReview['payment'] {
  if (!message) return;
  const { accountKeys, instructions, numSigners, numWritableNonSigners, numWritableSigners } = message;
  const keys = accountKeys.map(k => k.toBase58());
  const ix = instructions[0];
  if (numSigners !== 1 || numWritableSigners !== 1 || message.addressTableLookups.length ||
      instructions.length !== 1 || !ix || ix.programIdIndex <= numWritableNonSigners || ix.programIdIndex >= keys.length ||
      new Set(keys).size !== keys.length || keys.some(key => key === SQUADS_PROGRAM_ID || excluded.includes(key)) ||
      ix.accountIndexes.some(i => i >= keys.length || i === ix.programIdIndex) ||
      new Set([...ix.accountIndexes, ix.programIdIndex]).size !== keys.length) throw new Error('Unsupported linked vault message');
  if (keys[ix.programIdIndex] !== system) return;
  const data = Buffer.from(ix.data);
  if (keys.length !== 3 || numWritableNonSigners !== 1 || ix.accountIndexes.length !== 2 ||
      ix.accountIndexes[0] !== 0 || ix.accountIndexes[1] !== 1 || data.length !== 12 || data.readUInt32LE(0) !== 2) {
    throw new Error('Unsupported linked system instruction');
  }
  return { vault: keys[0]!, recipient: keys[1]!, lamports: data.readBigUInt64LE(4).toString() };
}

/** A bounded two-step read on the configured RPC pair. Discover the index at the voted-on PDA,
 * then require both complete proposals together, with all five previous account hashes unchanged. */
export async function readNestedVote(
  rpc: Pick<Rpc, 'readVerified'>, view: ProposalView, signal?: AbortSignal,
): Promise<NestedVoteReview> {
  const original = ProposalViewSchema.parse(view);
  const vote = nestedVoteCandidate(original);
  if (!vote) throw new Error('Unsupported vote');
  const base = sourceAddresses(original);
  const hashes = new Map(original.read.accounts.map(a => [a.address, a.dataHash]));
  let floor = Math.max(...original.read.accounts.map(a => a.slot));
  return withReadSignal(signal, async pending => {
    async function group(keys: Address[]) {
      if (new Set(keys).size !== keys.length) throw new Error('Duplicate governance account');
      const options = { commitment: 'confirmed' as const, minContextSlot: floor, signal: pending };
      const result = await verified(rpc, keys, options, true);
      pending.throwIfAborted();
      const read = VerifiedReadSchema.parse(result.read);
      samePair(read, original.read.endpoints);
      const accounts = keys.map((key, i) => requireAddress(result.accounts[i], key, floor));
      for (const row of read.accounts) {
        if (hashes.has(row.address) && hashes.get(row.address) !== row.dataHash) throw new Error('Governance context changed');
        hashes.set(row.address, row.dataHash);
      }
      floor = Math.max(floor, ...read.accounts.map(a => a.slot));
      return { read, accounts, minSlot: options.minContextSlot };
    }

    const first = await group([vote.multisig, vote.proposal]);
    const multisig = decodeMultisig(first.accounts[0]!);
    const proposal = proposalAt(first.accounts[1]!, vote.multisig, u64(multisig.transactionIndex.toString()));
    const index = proposal.transactionIndex.toString();
    const target = pageAddresses(vote.multisig, [index]);
    const { accounts, read, minSlot } = await group([...base, ...target]);
    const sourceRows = accounts.slice(0, 3), targetRows = accounts.slice(3);
    const [current] = proposalViews(original.multisig, [original.index], { accounts: sourceRows, read }, minSlot);
    const [linked] = proposalViews(vote.multisig, [index], { accounts: targetRows, read }, minSlot);
    assertSameProposal(current, original);
    if (!linked || target.includes(vote.vault)) throw new Error('Invalid linked proposal');
    checkTransaction(current, sourceRows);
    const payment = targetPayment(checkTransaction(linked, targetRows), [...base, ...target]);
    const member = multisig.members.find(m => m.key.toBase58() === vote.vault);
    return {
      vote, source: decision(current, sourceRows[0]!), target: decision(linked, targetRows[0]!), read,
      membership: !member ? 'absent' : (member.permissions.mask & 2) !== 0 ? 'voter' : 'nonvoter',
      ...(payment ? { payment } : {}),
    };
  });
}
