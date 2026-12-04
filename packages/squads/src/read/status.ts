import type { ProposalStatus, ProposalView, SquadronSnapshot } from '@opensquadron/contracts';
import type { accounts } from '@sqds/multisig';
import { u64 } from './pdas.ts';

const statuses = {
  Draft: 'draft', Active: 'active', Approved: 'approved', Rejected: 'rejected', Executed: 'executed', Cancelled: 'cancelled',
} as const satisfies Record<string, ProposalStatus>;

/** Never infer agent identity from permissions or a terminal status from today's threshold. */
export function proposalStatus(proposal: accounts.Proposal, squadron: SquadronSnapshot, kind: ProposalView['kind']): Pick<ProposalView, 'status' | 'statusAt' | 'stale' | 'threshold' | 'rejectCutoff' | 'executableAt'> {
  if (proposal.status.__kind === 'Executing') throw new Error('Deprecated Executing status has no contract representation');
  const timestamp = BigInt(proposal.status.timestamp.toString()) * 1000n;
  if (timestamp < 0n || timestamp > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Proposal timestamp is outside UnixMs');
  const status = statuses[proposal.status.__kind];
  const stale = u64(proposal.transactionIndex.toString()) <= u64(squadron.staleTransactionIndex);
  const rejectCutoff = squadron.members.filter(m => m.vote).length - squadron.threshold + 1;
  if (rejectCutoff < 1 || squadron.threshold < 1) throw new Error('Invalid voting threshold');
  const executableAt = timestamp + BigInt(squadron.timeLockSec) * 1000n;
  if (executableAt > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Proposal time lock is outside UnixMs');
  return {
    status, statusAt: Number(timestamp), stale, threshold: squadron.threshold, rejectCutoff,
    ...(status === 'approved' && !(kind === 'config' && stale) ? { executableAt: Number(executableAt) } : {}),
  };
}

/** Read-path eligibility only; membership, simulation and fresh verified reads still gate signing. */
export function canExecuteProposal(proposal: ProposalView, now: number): boolean {
  return Number.isSafeInteger(now) && now >= 0 && proposal.read.match && proposal.status === 'approved'
    && !(proposal.kind === 'config' && proposal.stale)
    && proposal.executableAt !== undefined && now >= proposal.executableAt;
}
