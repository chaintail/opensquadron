import type { PerpsVenue, Settlement } from '@opensquadron/contracts';
import { positionState, requestLifetime, requestState } from './accounts.ts';
import { POOL, counter, requestAddress } from './wire.ts';

type Observation = {
  size: bigint; updated: bigint; opened: bigint; delta: bigint; entire: boolean;
  owner: string; custody: string; side: string; slot: number; terminal?: Settlement;
};
// Read-path observations only. A process restart deliberately loses attribution, never invents it.
const observations = new Map<string, Observation>();
const failed = (code: string, retryable = true): Settlement => ({ state: 'failed', code, retryable });

export const settlement: PerpsVenue['settlement'] = async (c, t, executeSig) => {
  const actions = t.actions.filter(a => (a.kind === 'perp.open' || a.kind === 'perp.close') && a.venue === 'jupiter');
  if (actions.length !== 1) return failed('AMBIGUOUS_JUPITER_ACTIONS', false);
  const action = actions[0]!;
  if (action.kind !== 'perp.open' && action.kind !== 'perp.close') return failed('INVALID_ACTION', false);
  const increase = action.kind === 'perp.open';
  const request = requestAddress(action.account, counter(t.transactionIndex), increase);
  const cacheKey = `${c.rpc.endpoint}:${executeSig}:${request}`;
  const old = observations.get(cacheKey);
  if (old?.terminal) return old.terminal;
  const [status] = await c.rpc.getSignatureStatuses([executeSig]);
  if (!status || !status.confirmationStatus || status.confirmationStatus === 'processed') return failed('EXECUTION_UNCONFIRMED');
  if (status.err) return failed(`EXECUTION_FAILED:${status.err}`, false);
  const accounts = await c.rpc.getAccounts([request, action.account, POOL], { minContextSlot: Math.max(status.slot, old?.slot ?? 0) });
  const [requestAccount, positionAccount, poolAccount] = accounts;
  if (accounts.length !== 3 || accounts.some((a, i) => a && a.address !== [request, action.account, POOL][i])) return failed('ACCOUNT_ORDER_MISMATCH', false);
  try {
    if (accounts.some(a => a && a.slot < Math.max(status.slot, old?.slot ?? 0))) return failed('STALE_SETTLEMENT_READ');
    const position = positionAccount ? positionState(positionAccount) : null;
    if (position && (position.side !== action.side || (old && (position.owner !== old.owner || position.custody !== old.custody)))) return failed('POSITION_MISMATCH', false);
    let observation = old;
    if (requestAccount) {
      const state = requestState(requestAccount);
      if (state.position !== action.account || state.increase !== increase || state.side !== action.side ||
          (position && (state.owner !== position.owner || state.custody !== position.custody))) return failed('REQUEST_MISMATCH', false);
      if (!poolAccount) return failed('POOL_UNAVAILABLE');
      const expires = (state.opened + requestLifetime(poolAccount)) * 1000n;
      if (expires > BigInt(Number.MAX_SAFE_INTEGER)) return failed('INVALID_REQUEST_TIME', false);
      if (!observation) {
        // An already executed request is direct evidence, even if its cleanup has not yet run.
        if (state.executed) return { state: 'filled' };
        if (!position) return failed('POSITION_UNAVAILABLE');
        observation = { size: position.size, updated: position.updated, opened: state.opened, delta: state.size,
          entire: state.entire === true, owner: state.owner, custody: state.custody, side: state.side,
          slot: Math.max(requestAccount.slot, positionAccount!.slot) };
        // Bound memory without persisting read-path account data or affecting signing.
        if (observations.size >= 256) observations.delete(observations.keys().next().value!);
        observations.set(cacheKey, observation);
      }
      if (state.opened !== observation.opened || state.size !== observation.delta || (state.entire === true) !== observation.entire) return failed('REQUEST_CHANGED', false);
      observation.slot = Math.max(observation.slot, ...accounts.flatMap(a => a ? [a.slot] : []));
      if (!state.executed) return c.now >= Number(expires) ? { state: 'refundPending', request } : { state: 'pending', request, expiresAt: Number(expires) };
      observation.terminal = { state: 'filled' };
      return observation.terminal;
    }
    if (!observation) return failed('SETTLEMENT_UNOBSERVED', false);
    const size = position?.size ?? 0n;
    const expected = increase ? observation.size + observation.delta : observation.entire ? 0n : observation.size - observation.delta;
    // Require the exact requested change and a position update at/after request creation.
    if (size === expected && (position ? position.updated >= observation.opened && position.updated > observation.updated : !increase && observation.entire)) {
      observation.terminal = { state: 'filled' };
    } else if (position && size === observation.size && position.updated === observation.updated) {
      observation.terminal = { state: 'refunded', reason: 'Request closed without changing the position' };
    } else return failed('SETTLEMENT_AMBIGUOUS', false);
    return observation.terminal;
  } catch { return failed('INVALID_SETTLEMENT_ACCOUNT', false); }
};
