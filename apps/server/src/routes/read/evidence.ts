import type { PerpPosition, ValuedBalance } from '@opensquadron/contracts';
import type { IdleVenueEquity } from '@opensquadron/risk';

export interface PositionRead {
  positions: PerpPosition[];
  idleEquity?: readonly IdleVenueEquity[];
  coverage?: 'jupiter' | 'jupiter,phoenix';
  observedAt: number;
  /** Oldest contributing oracle publication. Omit if even one observation is unknown. */
  sourceAt?: number;
}

export interface BalanceRead {
  balances: ValuedBalance[];
  /** Oldest contributing balance observation, including zero holdings. */
  observedAt: number;
}

export { checkedTreasuryTime as checkedTime } from '@opensquadron/risk';
