import type { Finding, Address, ReadOptions, Rpc } from '@opensquadron/contracts';
import { loadProposals, loadSquadron } from '../read/index.ts';
import { healthFindings } from './checks.ts';
import type { HealthOptions } from './checks.ts';
import { readMemberNonceEvidence, scanProposalSignatures } from './nonce.ts';
import type { HealthHistory, NonceEvidence } from './nonce.ts';

export interface LoadHealthOptions extends ReadOptions, Partial<Pick<HealthOptions, 'now' | 'vaultValueUsd' | 'highValueUsd' | 'largeSpendingLimit' | 'lingerMs'>> {
  /** Signature history source. Without it the H6 signature scan is reported as not run. */
  history?: HealthHistory;
  signal?: AbortSignal;
  /** Proposals read (newest first, at most 50). */
  proposalLimit?: number;
  maxScan?: number;
}

/**
 * Read a multisig and run H1 to H7. Read path only: it decides nothing a signature depends on.
 * A refused member-nonce query leaves that part of H6 unread rather than empty.
 */
export async function loadHealth(rpc: Rpc, multisig: Address, options: LoadHealthOptions = {}): Promise<Finding[]> {
  options.signal?.throwIfAborted();
  const snapshot = await loadSquadron(rpc, multisig, options);
  options.signal?.throwIfAborted();
  const proposals = await loadProposals(rpc, multisig, { ...options, limit: options.proposalLimit ?? 50, minContextSlot: snapshot.slot });
  const nonce: NonceEvidence = {
    accounts: await readMemberNonceEvidence(rpc, snapshot.members.map(m => m.key), { ...options, minContextSlot: snapshot.slot }),
  };
  if (options.history) {
    nonce.signatures = await scanProposalSignatures(options.history, proposals, { nonceValues: nonce.accounts?.found.map(a => a.nonce), signal: options.signal });
  }
  return healthFindings(snapshot, { proposals, nonce }, { now: options.now ?? Date.now(), endpoint: rpc.endpoint, vaultValueUsd: options.vaultValueUsd, highValueUsd: options.highValueUsd, largeSpendingLimit: options.largeSpendingLimit, lingerMs: options.lingerMs });
}
