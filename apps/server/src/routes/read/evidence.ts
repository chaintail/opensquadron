import type { PerpPosition, ValuedBalance } from '@opensquadron/contracts';

export interface PositionRead {
  positions: PerpPosition[];
  observedAt: number;
  /** Oldest contributing oracle publication. Omit if even one observation is unknown. */
  sourceAt?: number;
}

export interface BalanceRead {
  balances: ValuedBalance[];
  /** Oldest contributing balance observation, including zero holdings. */
  observedAt: number;
}

/** A fresh fetch cannot revive a stale oracle. Future times are never current evidence. */
export function checkedTime(reading: { observedAt: number; sourceAt?: number; stale?: boolean }, now: number): number {
  const at = reading.sourceAt === undefined ? reading.observedAt : reading.sourceAt;
  if (reading.stale || ![at, reading.observedAt, now].every(t => Number.isSafeInteger(t) && t > 0 && t <= now && now - t <= 60_000)) {
    throw new Error('Expired or invalid treasury evidence');
  }
  return Math.min(at, reading.observedAt);
}
