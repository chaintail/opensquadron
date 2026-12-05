import type { Commitment } from '@opensquadron/contracts';
import { MAX_SLOT_GAP } from './clock.ts';
import { natural, object, ProtocolError, u64 } from './wire.ts';

/** Tolerance for non-atomic `getSlot` + `getBlockHeight` reads or unconfirmed `processed` tips. */
export const NON_ATOMIC_SLOT_JITTER = 4;

export interface EpochInfo {
  absoluteSlot: number;
  blockHeight: number;
  epoch: number;
  slotIndex: number;
  slotsInEpoch: number;
}

export interface EndpointHeightReading {
  endpoint: string;
  blockHeight: number;
  slot: number;
  source: 'epochInfo' | 'blockHeight';
  epoch?: number;
  slotIndex?: number;
  slotsInEpoch?: number;
}

export type BlockhashExpiryDecision =
  | {
      state: 'expired';
      blockHeight: number;
      heights: [number, number];
      slots: [number, number];
      endpoints: [string, string];
    }
  | {
      state: 'valid';
      blockHeight: number;
      heights: [number, number];
      slots: [number, number];
      endpoints: [string, string];
    }
  | {
      state: 'unknown';
      reason: 'unknown, ask again';
      detail: string;
      endpoints: string[];
    };

/** Parses and cross-checks `getEpochInfo` wire fields without relying on float arithmetic. */
export function parseEpochInfo(value: unknown): EpochInfo {
  const row = object(value);
  const absoluteSlot = natural(row.absoluteSlot);
  const blockHeight = natural(row.blockHeight);
  const epoch = natural(row.epoch);
  const slotIndex = natural(row.slotIndex);
  const slotsInEpoch = natural(row.slotsInEpoch);
  if (row.transactionCount !== undefined && row.transactionCount !== null) u64(row.transactionCount);
  if (slotsInEpoch < 1 || slotIndex >= slotsInEpoch || absoluteSlot < slotIndex) {
    throw new ProtocolError('Inconsistent epoch info fields');
  }
  return { absoluteSlot, blockHeight, epoch, slotIndex, slotsInEpoch };
}

function unknown(detail: string, endpoints: string[]): BlockhashExpiryDecision {
  return { state: 'unknown', reason: 'unknown, ask again', detail, endpoints };
}

/**
 * Checks whether a single endpoint's `(blockHeight, slot)` observation is internally plausible
 * and progresses consistently with any prior agreed observation from the same endpoint.
 */
export function isPlausibleHeightReading(
  reading: EndpointHeightReading,
  previous?: EndpointHeightReading,
  options: { maxGap?: number; commitment?: Commitment } = {},
): { ok: true } | { ok: false; detail: string } {
  const maxGap = options.maxGap ?? MAX_SLOT_GAP;
  if (!Number.isSafeInteger(reading.blockHeight) || reading.blockHeight < 0) {
    return { ok: false, detail: 'Invalid block height' };
  }
  if (!Number.isSafeInteger(reading.slot) || reading.slot < 0) {
    return { ok: false, detail: 'Invalid slot' };
  }
  // On Solana, block height counts non-skipped blocks and must sit below the slot.
  if (reading.blockHeight >= reading.slot) {
    return { ok: false, detail: 'Block height must be below slot' };
  }
  if (reading.slotsInEpoch !== undefined || reading.slotIndex !== undefined) {
    if (
      reading.slotsInEpoch === undefined || reading.slotIndex === undefined
      || !Number.isSafeInteger(reading.slotsInEpoch) || reading.slotsInEpoch < 1
      || !Number.isSafeInteger(reading.slotIndex) || reading.slotIndex < 0
      || reading.slotIndex >= reading.slotsInEpoch
      || reading.slot < reading.slotIndex
    ) {
      return { ok: false, detail: 'Inconsistent epoch info fields' };
    }
  }
  if (previous) {
    const atomic = reading.source === 'epochInfo' && previous.source === 'epochInfo' && options.commitment !== 'processed';
    const jitter = atomic ? 0 : NON_ATOMIC_SLOT_JITTER;
    const deltaSlot = reading.slot - previous.slot;
    const deltaHeight = reading.blockHeight - previous.blockHeight;
    if (deltaSlot < -jitter) return { ok: false, detail: 'Slot regressed between polls' };
    if (deltaHeight < -jitter) return { ok: false, detail: 'Block height regressed between polls' };
    if (deltaHeight > Math.max(0, deltaSlot) + jitter) {
      return { ok: false, detail: 'Block height advanced faster than slot' };
    }
    if (deltaSlot > maxGap && deltaHeight <= 0) {
      return { ok: false, detail: 'Block height stalled while slot advanced' };
    }
  }
  return { ok: true };
}

/**
 * Evaluates blockhash expiry from two independent endpoints' `(blockHeight, slot)` readings.
 * Rejects implausible readings (such as an endpoint returning the slot for `getBlockHeight`)
 * and reports `"unknown, ask again"` whenever the two endpoints cannot plausibly agree.
 */
export function evaluateBlockhashExpiry(input: {
  lastValidBlockHeight: number;
  first: EndpointHeightReading | null;
  second: EndpointHeightReading | null;
  previous?: { first?: EndpointHeightReading; second?: EndpointHeightReading };
  maxGap?: number;
  commitment?: Commitment;
}): BlockhashExpiryDecision {
  const { lastValidBlockHeight, first, second, previous, commitment } = input;
  const maxGap = input.maxGap ?? MAX_SLOT_GAP;
  if (!Number.isSafeInteger(lastValidBlockHeight) || lastValidBlockHeight < 0) {
    throw new Error('Invalid lastValidBlockHeight');
  }
  if (!Number.isSafeInteger(maxGap) || maxGap < 0) {
    throw new Error('Invalid maxGap');
  }
  const present = [first?.endpoint, second?.endpoint].filter((ep): ep is string => Boolean(ep));
  if (!first || !second || first.endpoint === second.endpoint) {
    return unknown('Requires block height from two independent endpoints', present);
  }
  const endpoints: [string, string] = [first.endpoint, second.endpoint];

  const firstCheck = isPlausibleHeightReading(first, previous?.first, { maxGap, commitment });
  if (!firstCheck.ok) return unknown(firstCheck.detail, endpoints);
  const secondCheck = isPlausibleHeightReading(second, previous?.second, { maxGap, commitment });
  if (!secondCheck.ok) return unknown(secondCheck.detail, endpoints);

  if (Math.abs(first.slot - second.slot) > maxGap) {
    return unknown('Endpoint slot gap exceeds limit', endpoints);
  }
  if (Math.abs(first.blockHeight - second.blockHeight) > maxGap) {
    return unknown('Endpoint block height gap exceeds limit', endpoints);
  }

  const [earlier, later] = first.slot <= second.slot ? [first, second] : [second, first];
  const deltaSlot = later.slot - earlier.slot;
  const deltaHeight = later.blockHeight - earlier.blockHeight;
  const atomic = first.source === 'epochInfo' && second.source === 'epochInfo' && commitment !== 'processed';
  const jitter = atomic ? 0 : NON_ATOMIC_SLOT_JITTER;
  if (deltaHeight < -jitter || deltaHeight > deltaSlot + jitter) {
    return unknown('Endpoint block heights are inconsistent with slot progression', endpoints);
  }

  const minHeight = Math.min(first.blockHeight, second.blockHeight);
  const maxHeight = Math.max(first.blockHeight, second.blockHeight);
  if (minHeight > lastValidBlockHeight) {
    return {
      state: 'expired',
      blockHeight: minHeight,
      heights: [first.blockHeight, second.blockHeight],
      slots: [first.slot, second.slot],
      endpoints,
    };
  }
  if (maxHeight <= lastValidBlockHeight) {
    return {
      state: 'valid',
      blockHeight: maxHeight,
      heights: [first.blockHeight, second.blockHeight],
      slots: [first.slot, second.slot],
      endpoints,
    };
  }
  return unknown('Endpoints straddle blockhash expiry boundary', endpoints);
}
