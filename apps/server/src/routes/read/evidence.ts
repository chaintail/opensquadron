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

export { checkedTreasuryTime as checkedTime } from '@opensquadron/risk';
