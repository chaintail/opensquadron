import type { BuildEnv, InnerPlan, Rpc, SquadsBuilders } from '@opensquadron/contracts';
import { WriteBuilders } from './builders.ts';

export { PlanChanged, TimeLockNotReleased } from './safety.ts';
export { SigningReadError } from './wire.ts';

/** Uses the caller's device-local, two-endpoint RPC. Never signs or sends. */
export function createSquadsWriteBuilders(rpc: Rpc, rebuildPlan?: (env: BuildEnv) => Promise<InnerPlan>): Pick<SquadsBuilders, 'createProposal' | 'vote' | 'execute'> {
  return new WriteBuilders(rpc, rebuildPlan);
}
