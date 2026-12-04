import type { BuildEnv, InnerPlan, Rpc, SquadsBuilders } from '@opensquadron/contracts';
import { WriteBuilders } from './builders.ts';

/** Uses the caller's device-local, two-endpoint RPC. Never signs or sends. */
export function createSquadsWriteBuilders(rpc: Rpc, rebuildPlan?: (env: BuildEnv) => Promise<InnerPlan>): Pick<SquadsBuilders, 'createProposal' | 'vote' | 'execute'> {
  return new WriteBuilders(rpc, rebuildPlan);
}
