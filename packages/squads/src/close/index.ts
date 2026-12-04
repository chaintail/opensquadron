import type { Rpc, SquadsBuilders } from '@opensquadron/contracts';
import { CloseBuilders } from './builders.ts';

/** Build on the caller's device from its two-endpoint RPC. Never signs or sends. */
export function createSquadsCloseBuilders(rpc: Rpc): Pick<SquadsBuilders, 'close'> {
  return new CloseBuilders(rpc);
}
