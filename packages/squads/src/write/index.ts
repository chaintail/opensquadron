import type { BuildEnv, InnerPlan, PriorityFeeOptions, Rpc, SquadsBuilders, WriteBuilderOptions } from '@opensquadron/contracts';
import { WriteBuilders } from './builders.ts';

export { PlanChanged, TimeLockNotReleased } from './safety.ts';
export { prepareBatchStopVote, batchCancellationNeedsResize, BatchCancellationResizeRequired } from './batchStop.ts';
export {
  DEFAULT_PRIORITY_FEE_FLOOR_MICRO_LAMPORTS,
  DEFAULT_PRIORITY_FEE_CEILING_MICRO_LAMPORTS,
  SigningReadError,
} from './wire.ts';
export type { PriorityFeeOptions, WriteBuilderOptions };

/** Uses the caller's device-local, two-endpoint RPC. Never signs or sends. */
export function createSquadsWriteBuilders(
  rpc: Rpc,
  rebuildPlan?: (env: BuildEnv) => Promise<InnerPlan>,
  options?: WriteBuilderOptions,
): Pick<SquadsBuilders, 'createProposal' | 'vote' | 'execute'> {
  return new WriteBuilders(rpc, rebuildPlan, options);
}
