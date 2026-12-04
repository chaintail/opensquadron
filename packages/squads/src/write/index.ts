import type { BuildEnv, InnerPlan, Rpc, SquadsBuilders } from '@opensquadron/contracts';
import { WriteBuilders } from './builders.ts';
import type { WriteBuilderOptions } from './wire.ts';

export { PlanChanged, TimeLockNotReleased } from './safety.ts';
export {
  DEFAULT_PRIORITY_FEE_FLOOR_MICRO_LAMPORTS,
  DEFAULT_PRIORITY_FEE_CEILING_MICRO_LAMPORTS,
  SigningReadError,
} from './wire.ts';
export type { PriorityFeeOptions, WriteBuilderOptions } from './wire.ts';

/** Uses the caller's device-local, two-endpoint RPC. Never signs or sends. */
export function createSquadsWriteBuilders(
  rpc: Rpc,
  rebuildPlan?: (env: BuildEnv) => Promise<InnerPlan>,
  options?: WriteBuilderOptions,
): Pick<SquadsBuilders, 'createProposal' | 'vote' | 'execute'> {
  return new WriteBuilders(rpc, rebuildPlan, options);
}
