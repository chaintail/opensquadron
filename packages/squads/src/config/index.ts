import type { Rpc, SquadsBuilders } from '@opensquadron/contracts';
import { ConfigBuilders } from './builders.ts';

export { loadSpendingLimitsVerified } from './state.ts';

/** Build on the caller's device with its two-endpoint RPC. Never signs or sends. */
export function createSquadsConfigBuilders(rpc: Rpc, spendingLimitReaders?: readonly [Rpc, Rpc]):
  Pick<SquadsBuilders, 'createConfigProposal' | 'vote' | 'execute'> {
  return new ConfigBuilders(rpc, spendingLimitReaders);
}
