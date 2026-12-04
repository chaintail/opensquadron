import type { AccountInfo } from '@opensquadron/contracts';
import { bytes } from './accounts.ts';

export const CLOCK_SYSVAR = 'SysvarC1ock11111111111111111111111111111111';
export const SYSVAR_OWNER = 'Sysvar1111111111111111111111111111111111111';
/** Largest context-slot gap any signing read accepts between its two endpoints. */
export const MAX_SLOT_GAP = 150;
/** Largest Clock `unix_timestamp` gap, in seconds, between the two endpoints of one clock read. */
export const MAX_CLOCK_SECONDS_GAP = 150;

export interface Clock {
  slot: number;
  epoch: number;
  /** Seconds since the Unix epoch, as the runtime's Clock sysvar states it. */
  unixTimestamp: number;
}
export interface ClockRead {
  /** The earlier of the two clocks, or null when the two readings do not satisfy the clock rule. */
  clock: Clock | null;
  read: { match: boolean; endpoints: [string, string]; slots: [number, number] };
}

function safe(value: bigint): number | null {
  return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
}

/** One endpoint's Clock account, or null when it is not the 40-byte Clock sysvar. */
export function clockOf(info: AccountInfo | null): Clock | null {
  if (!info || info.address !== CLOCK_SYSVAR || info.owner !== SYSVAR_OWNER || info.executable) return null;
  const data = bytes(info.dataB64);
  if (data.length !== 40) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const slot = safe(view.getBigUint64(0, true)), epoch = safe(view.getBigUint64(16, true));
  const unixTimestamp = safe(view.getBigInt64(32, true));
  return slot === null || epoch === null || unixTimestamp === null ? null : { slot, epoch, unixTimestamp };
}

/**
 * The rule that replaces byte equality for the Clock sysvar, which two honest endpoints read at different
 * slots: both legs return the 40-byte Clock owned by the Sysvar program, their clock slots are at most
 * MAX_SLOT_GAP apart and their timestamps at most MAX_CLOCK_SECONDS_GAP apart. The result is the clock with
 * the earlier timestamp, so a "time has passed" decision taken on it holds on both endpoints. A leg that
 * reports a later time than the other can delay a decision but never advance it.
 */
export function clockAgreement(a: AccountInfo | null, b: AccountInfo | null): Clock | null {
  const first = clockOf(a), second = clockOf(b);
  if (!first || !second) return null;
  if (Math.abs(first.slot - second.slot) > MAX_SLOT_GAP) return null;
  if (Math.abs(first.unixTimestamp - second.unixTimestamp) > MAX_CLOCK_SECONDS_GAP) return null;
  if (first.unixTimestamp !== second.unixTimestamp) return first.unixTimestamp < second.unixTimestamp ? first : second;
  return first.slot <= second.slot ? first : second;
}
