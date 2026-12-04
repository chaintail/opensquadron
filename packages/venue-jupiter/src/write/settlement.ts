import type { Address, Ctx, DecodedAction, PerpsVenue, Settlement, Sig, U64, VaultTxRef } from '@opensquadron/contracts';
import { custodyMetadata, positionState, requestLifetime, requestState } from './accounts.ts';
import { createHttpHistoryPair, readKeeperHistoryPair } from './history.ts';
import type { KeeperHistoryReader } from './history.ts';
import { CUSTODIES, POOL, USDC_CUSTODY, atoms, counter, requestAddress } from './wire.ts';

const U64_TEXT = /^(0|[1-9][0-9]{0,19})$/;
const I64_TEXT = /^-?(0|[1-9][0-9]{0,18})$/;
const U64_MAX = 18446744073709551615n;

export type { KeeperHistoryReader };

/**
 * Pre-execute snapshot of the position and custody accounts captured from two agreeing endpoints.
 * Pass it to `settlement(ctx, ref, executeSig, { baseline })` so fast keeper fills/refunds that
 * close the request PDA before the first poll can be verified conclusively without racing the keeper.
 */
export interface SettlementBaseline {
  readonly slot: number;
  readonly position: Address;
  readonly custody: Address;
  readonly collateralCustody?: Address;
  readonly positionState: {
    readonly owner: Address;
    readonly custody: Address;
    readonly collateralCustody: Address;
    readonly side: 'long' | 'short';
    readonly sizeUsdRaw: U64;
    readonly collateralUsdRaw: U64;
    readonly updatedAt: string;
  } | null;
  readonly custodyState?: {
    readonly address: Address;
    readonly mint: Address;
    readonly decimals: number;
    readonly slot: number;
  };
  readonly observedAtSec?: string;
}

/** Optional additive inputs for `settlement()`. */
export interface SettlementOptions {
  /** Position and custody baseline captured before executing the proposal. */
  baseline?: SettlementBaseline;
  /** Optional two-endpoint keeper history reader; defaults to querying both HTTP endpoints from `readVerified`. */
  history?: KeeperHistoryReader;
  /** Optional Fetch implementation used when querying two HTTP(S) endpoints for keeper signature history. */
  fetch?: typeof fetch;
}

type Observation = {
  size: bigint; updated: bigint; opened: bigint; delta: bigint; entire: boolean;
  owner: string; custody: string; side: string; slot: number; terminal?: Settlement;
};
// Read-path observations scoped per RPC client instance. A new client or process restart never invents attribution.
const observationsByRpc = new WeakMap<object, Map<string, Observation>>();
const failed = (code: string, retryable = true): Settlement => ({ state: 'failed', code, retryable });

function rpcObservations(rpc: object): Map<string, Observation> {
  let map = observationsByRpc.get(rpc);
  if (!map) {
    map = new Map<string, Observation>();
    observationsByRpc.set(rpc, map);
  }
  return map;
}

type JupiterAction = Extract<DecodedAction, { kind: 'perp.open' | 'perp.close' }>;

function extractAction(t: VaultTxRef): {
  action: JupiterAction;
  increase: boolean;
  request: Address;
  custody: Address;
  collateralCustody: Address;
  expectedDelta: bigint;
  entire: boolean;
} | null {
  const actions = t.actions.filter(
    (a): a is JupiterAction => (a.kind === 'perp.open' || a.kind === 'perp.close') && a.venue === 'jupiter',
  );
  if (actions.length !== 1) return null;
  const action = actions[0]!;
  if (!Object.hasOwn(CUSTODIES, action.market)) return null;
  const increase = action.kind === 'perp.open';
  const custody = CUSTODIES[action.market as keyof typeof CUSTODIES];
  const collateralCustody = action.side === 'short' ? USDC_CUSTODY : custody;
  const request = requestAddress(action.account, counter(t.transactionIndex), increase);
  if (increase) {
    if (action.sizeUsd === undefined) return null;
    const expectedDelta = atoms(action.sizeUsd, 6);
    if (expectedDelta <= 0n) return null;
    return { action, increase, request, custody, collateralCustody, expectedDelta, entire: false };
  }
  const entire = action.sizeUsd === undefined;
  const expectedDelta = entire ? 0n : atoms(action.sizeUsd!, 6);
  if (!entire && expectedDelta <= 0n) return null;
  return { action, increase, request, custody, collateralCustody, expectedDelta, entire };
}

function storeTerminal(
  observations: Map<string, Observation>,
  cacheKey: string,
  observation: Observation | undefined,
  terminal: Settlement,
  slot: number,
  action: JupiterAction,
  custody: Address,
): Settlement {
  const next: Observation = observation
    ? { ...observation, slot: Math.max(observation.slot, slot), terminal }
    : {
        size: 0n, updated: 0n, opened: 0n, delta: 0n, entire: false,
        owner: '', custody, side: action.side, slot, terminal,
      };
  if (observations.size >= 256 && !observations.has(cacheKey)) {
    observations.delete(observations.keys().next().value!);
  }
  observations.set(cacheKey, next);
  return terminal;
}

function parseBaseline(
  baseline: SettlementBaseline,
  action: JupiterAction,
  custody: Address,
  collateralCustody: Address,
): {
  existed: boolean;
  owner: Address | null;
  size: bigint;
  updated: bigint | null;
  custodyMint?: Address;
  custodyDecimals?: number;
} | null {
  if (!Number.isSafeInteger(baseline.slot) || baseline.slot < 0) return null;
  if (baseline.position !== action.account || baseline.custody !== custody) return null;
  if (baseline.collateralCustody !== undefined && baseline.collateralCustody !== collateralCustody) return null;
  if (baseline.custodyState && baseline.custodyState.address !== custody) return null;
  if (baseline.positionState === null) {
    return {
      existed: false,
      owner: null,
      size: 0n,
      updated: null,
      custodyMint: baseline.custodyState?.mint,
      custodyDecimals: baseline.custodyState?.decimals,
    };
  }
  const p = baseline.positionState;
  if (p.side !== action.side || p.custody !== custody || p.collateralCustody !== collateralCustody) return null;
  if (!U64_TEXT.test(p.sizeUsdRaw) || !U64_TEXT.test(p.collateralUsdRaw) || !I64_TEXT.test(p.updatedAt)) return null;
  const size = BigInt(p.sizeUsdRaw);
  const collateral = BigInt(p.collateralUsdRaw);
  if (size > U64_MAX || collateral > U64_MAX) return null;
  return {
    existed: true,
    owner: p.owner,
    size,
    updated: BigInt(p.updatedAt),
    custodyMint: baseline.custodyState?.mint,
    custodyDecimals: baseline.custodyState?.decimals,
  };
}

function isMismatchError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if ((error as { code?: unknown }).code === 'ENDPOINT_MISMATCH' || error.name === 'SigningReadError') return true;
  return /endpoint.*mismatch|endpoints did not match|two independent endpoints must agree/i.test(error.message);
}

/**
 * Captures the pre-execute baseline of the target position and custody accounts from two agreeing endpoints.
 * Call immediately before executing a Jupiter Perps proposal and pass the result to `settlement()`.
 */
export async function captureSettlementBaseline(c: Ctx, t: VaultTxRef): Promise<SettlementBaseline> {
  const parsed = extractAction(t);
  if (!parsed) throw new Error('Settlement baseline requires exactly one valid Jupiter perp action');
  const { action, custody, collateralCustody } = parsed;
  const verified = await c.rpc.readVerified([action.account, custody]);
  const [first, second] = verified.read.endpoints;
  if (!verified.read.match || !first || !second || first === second) {
    throw new Error('Endpoint mismatch while capturing settlement baseline');
  }
  if (verified.accounts.length !== 2) throw new Error('Account count mismatch while capturing settlement baseline');
  const [positionAccount, custodyAccount] = verified.accounts;
  if ((positionAccount && positionAccount.address !== action.account) || !custodyAccount || custodyAccount.address !== custody) {
    throw new Error('Missing or mismatched custody/position account in settlement baseline');
  }
  const custodyMeta = custodyMetadata(custodyAccount);
  const pos = positionAccount ? positionState(positionAccount) : null;
  if (pos && (pos.side !== action.side || pos.custody !== custody || pos.collateral !== collateralCustody)) {
    throw new Error('Position baseline does not match the planned action');
  }
  const slot = Math.max(
    custodyAccount.slot,
    positionAccount?.slot ?? 0,
    ...verified.read.accounts.map(a => a.slot),
  );
  return {
    slot,
    position: action.account,
    custody,
    collateralCustody,
    positionState: pos ? {
      owner: pos.owner,
      custody: pos.custody,
      collateralCustody: pos.collateral,
      side: pos.side,
      sizeUsdRaw: pos.size.toString(),
      collateralUsdRaw: pos.collateralUsd.toString(),
      updatedAt: pos.updated.toString(),
    } : null,
    custodyState: {
      address: custody,
      mint: custodyMeta.mint,
      decimals: custodyMeta.decimals,
      slot: custodyAccount.slot,
    },
    observedAtSec: BigInt(Math.floor(c.now / 1000)).toString(),
  };
}

/**
 * Observes Jupiter Perps keeper settlement without racing the keeper.
 *
 * When the request PDA is still on chain, reports `pending`, `refundPending`, or `filled` (if
 * `executed === true`) from a two-endpoint verified read. When the request PDA is already gone,
 * resolves conclusively from:
 *   1. the request PDA's keeper fill/refund signature history verified across two independent endpoints, and
 *   2. the verified position/custody change against a pre-execute `baseline` (or prior pending observation).
 *
 * Only when neither source is conclusive returns a retryable `SETTLEMENT_NOT_YET_OBSERVED`
 * (never a terminal non-retryable failure). Endpoint disagreements return retryable
 * `SETTLEMENT_ENDPOINT_MISMATCH` without claiming a fill or refund.
 */
export const settlement: (
  c: Ctx,
  t: VaultTxRef,
  executeSig: Sig,
  options?: SettlementOptions,
) => Promise<Settlement> = async (c, t, executeSig, options) => {
  const jupiterActions = t.actions.filter(a => (a.kind === 'perp.open' || a.kind === 'perp.close') && a.venue === 'jupiter');
  if (jupiterActions.length !== 1) return failed('AMBIGUOUS_JUPITER_ACTIONS', false);
  const parsed = extractAction(t);
  if (!parsed) return failed('INVALID_ACTION', false);
  const { action, increase, request, custody, collateralCustody, expectedDelta, entire } = parsed;

  const observations = rpcObservations(c.rpc);
  const cacheKey = `${c.rpc.endpoint}:${executeSig}:${request}`;
  const old = observations.get(cacheKey);
  if (old?.terminal) return old.terminal;

  const baseline = options?.baseline ? parseBaseline(options.baseline, action, custody, collateralCustody) : undefined;
  if (options?.baseline && !baseline) return failed('INVALID_SETTLEMENT_BASELINE', false);

  const [status] = await c.rpc.getSignatureStatuses([executeSig]);
  if (!status || !status.confirmationStatus || status.confirmationStatus === 'processed') return failed('EXECUTION_UNCONFIRMED');
  if (status.err) return failed(`EXECUTION_FAILED:${status.err}`, false);

  const minSlot = Math.max(status.slot, old?.slot ?? 0);
  const checkCustody = baseline?.custodyMint !== undefined;
  const targetAddresses: Address[] = checkCustody ? [request, action.account, POOL, custody] : [request, action.account, POOL];
  let verified;
  try {
    verified = await c.rpc.readVerified(targetAddresses, { minContextSlot: minSlot });
  } catch (error) {
    if (isMismatchError(error)) return failed('SETTLEMENT_ENDPOINT_MISMATCH', true);
    throw error;
  }
  const [ep0, ep1] = verified.read.endpoints;
  if (!verified.read.match || verified.read.endpoints.length !== 2 || !ep0 || !ep1 || ep0 === ep1) {
    return failed('SETTLEMENT_ENDPOINT_MISMATCH', true);
  }
  const accounts = verified.accounts;
  const [requestAccount, positionAccount, poolAccount, custodyAccount] = accounts;
  if (accounts.length !== targetAddresses.length || accounts.some((a, i) => a && a.address !== targetAddresses[i])) {
    return failed('ACCOUNT_ORDER_MISMATCH', false);
  }
  try {
    if (accounts.some(a => a && a.slot < minSlot)) return failed('STALE_SETTLEMENT_READ');
    const position = positionAccount ? positionState(positionAccount) : null;
    const custodyMeta = custodyAccount ? custodyMetadata(custodyAccount) : null;
    if (position && (position.side !== action.side || position.custody !== custody || position.collateral !== collateralCustody
        || (old && (position.owner !== old.owner || position.custody !== old.custody))
        || (baseline?.owner && position.owner !== baseline.owner))) {
      return failed('POSITION_MISMATCH', false);
    }
    if (checkCustody && (!custodyMeta || custodyMeta.mint !== baseline!.custodyMint || custodyMeta.decimals !== baseline!.custodyDecimals)) {
      return failed('CUSTODY_MISMATCH', false);
    }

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
        if (state.executed) return storeTerminal(observations, cacheKey, undefined, { state: 'filled' }, requestAccount.slot, action, custody);
        if (!position) return failed('POSITION_UNAVAILABLE');
        observation = {
          size: position.size, updated: position.updated, opened: state.opened, delta: state.size,
          entire: state.entire === true, owner: state.owner, custody: state.custody, side: state.side,
          slot: Math.max(requestAccount.slot, positionAccount!.slot),
        };
        // Bound memory without persisting read-path account data or affecting signing.
        if (observations.size >= 256) observations.delete(observations.keys().next().value!);
        observations.set(cacheKey, observation);
      }
      if (state.opened !== observation.opened || state.size !== observation.delta || (state.entire === true) !== observation.entire) {
        return failed('REQUEST_CHANGED', false);
      }
      observation.slot = Math.max(observation.slot, ...accounts.flatMap(a => a ? [a.slot] : []));
      if (!state.executed) {
        return c.now >= Number(expires) ? { state: 'refundPending', request } : { state: 'pending', request, expiresAt: Number(expires) };
      }
      return storeTerminal(observations, cacheKey, observation, { state: 'filled' }, observation.slot, action, custody);
    }

    // Request account is gone. First check two-endpoint keeper signature history when available.
    const historyPair = options?.history
      ?? createHttpHistoryPair([ep0, ep1], { fetch: options?.fetch });
    if (historyPair === 'mismatch') return failed('SETTLEMENT_ENDPOINT_MISMATCH', true);
    if (historyPair !== null) {
      const verdict = await readKeeperHistoryPair(historyPair, request, action.account, increase, executeSig, status.slot);
      if (verdict.status === 'mismatch') return failed('SETTLEMENT_ENDPOINT_MISMATCH', true);
      if (verdict.status === 'filled') {
        return storeTerminal(observations, cacheKey, observation, { state: 'filled', fillSig: verdict.fillSig }, Math.max(minSlot, positionAccount?.slot ?? 0), action, custody);
      }
      if (verdict.status === 'refunded') {
        return storeTerminal(observations, cacheKey, observation, { state: 'refunded', reason: verdict.reason, refundSig: verdict.refundSig }, Math.max(minSlot, positionAccount?.slot ?? 0), action, custody);
      }
    }

    // Next decide from an observed pending snapshot (from an earlier poll) if we have one.
    const readSlot = Math.max(minSlot, ...accounts.flatMap(a => a ? [a.slot] : []));
    if (observation) {
      const size = position?.size ?? 0n;
      const expected = increase ? observation.size + observation.delta : observation.entire ? 0n : observation.size - observation.delta;
      // Require the exact requested change and a position update at/after request creation.
      if (size === expected && (position ? position.updated >= observation.opened && position.updated > observation.updated : !increase && observation.entire)) {
        return storeTerminal(observations, cacheKey, observation, { state: 'filled' }, readSlot, action, custody);
      }
      if (position && size === observation.size && position.updated === observation.updated) {
        return storeTerminal(observations, cacheKey, observation, { state: 'refunded', reason: 'Request closed without changing the position' }, readSlot, action, custody);
      }
      return failed('SETTLEMENT_NOT_YET_OBSERVED', true);
    }

    // Finally decide from the caller-supplied pre-execute baseline if one was provided.
    if (baseline) {
      const size = position?.size ?? 0n;
      const expected = increase ? baseline.size + expectedDelta : entire ? 0n : baseline.size - expectedDelta;
      if (increase) {
        if (position && size === expected && expected > baseline.size
            && (baseline.updated === null ? position.updated > 0n : position.updated > baseline.updated)) {
          return storeTerminal(observations, cacheKey, undefined, { state: 'filled' }, readSlot, action, custody);
        }
        if (!baseline.existed && position && position.size === 0n && position.updated === 0n) {
          return storeTerminal(observations, cacheKey, undefined, { state: 'refunded', reason: 'Request closed without changing the position' }, readSlot, action, custody);
        }
        if (baseline.existed && position && position.size === baseline.size && position.updated === baseline.updated) {
          return storeTerminal(observations, cacheKey, undefined, { state: 'refunded', reason: 'Request closed without changing the position' }, readSlot, action, custody);
        }
      } else {
        if (baseline.size > 0n && expected >= 0n && size === expected && size < baseline.size
            && (position === null ? entire : baseline.updated === null || position.updated >= baseline.updated)) {
          return storeTerminal(observations, cacheKey, undefined, { state: 'filled' }, readSlot, action, custody);
        }
        if (baseline.existed && position && position.size === baseline.size && position.updated === baseline.updated) {
          return storeTerminal(observations, cacheKey, undefined, { state: 'refunded', reason: 'Request closed without changing the position' }, readSlot, action, custody);
        }
      }
    }

    // Neither signature history nor baseline is conclusive yet: report retryable "not yet observed".
    return failed('SETTLEMENT_NOT_YET_OBSERVED', true);
  } catch {
    return failed('INVALID_SETTLEMENT_ACCOUNT', false);
  }
};
// Ensure our exported function remains assignable to the frozen PerpsVenue contract.
const _assertContract: PerpsVenue['settlement'] = settlement;
void _assertContract;
