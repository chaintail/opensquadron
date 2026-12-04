import { TransactionExpiredError, isTransactionExpiredError } from '@opensquadron/contracts';
import type {
  Commitment,
  ConfirmationClassification,
  PriorityFeeOptions,
  Sig,
  SignatureStatus,
  TransactionExpiredDetails,
  U64,
} from '@opensquadron/contracts';

export { TransactionExpiredError, isTransactionExpiredError };
export type { ConfirmationClassification, PriorityFeeOptions, TransactionExpiredDetails };

const U64_TEXT = /^(0|[1-9][0-9]{0,19})$/;
const U64_MAX = 18446744073709551615n;

/**
 * Default minimum priority fee in micro-lamports per compute unit.
 * Keeps quiet Squads transactions (where `getRecentPrioritizationFees` often returns 0)
 * landing reliably while costing 500-3,000 lamports at 50k-300k CU (14,000 at 1.4M CU),
 * well below `txcheck`'s `DEFAULT_MAX_PRIORITY_FEE_LAMPORTS` (5,000,000 lamports).
 */
export const DEFAULT_PRIORITY_FEE_FLOOR_MICRO_LAMPORTS = 10_000n;

/**
 * Default maximum priority fee in micro-lamports per compute unit.
 * Bounds fee spikes to 2,500-15,000 lamports at 50k-300k CU (70,000 at 1.4M CU),
 * well below `txcheck`'s `DEFAULT_MAX_PRIORITY_FEE_LAMPORTS` (5,000,000 lamports).
 */
export const DEFAULT_PRIORITY_FEE_CEILING_MICRO_LAMPORTS = 50_000n;

export interface ResolvedPriorityFeeOptions {
  readonly floorMicroLamports: bigint;
  readonly ceilingMicroLamports: bigint;
}

function exactU64(value: U64 | bigint, label: string): bigint {
  if (typeof value === 'bigint') {
    if (value < 0n || value > U64_MAX) throw new Error(`Invalid ${label}`);
    return value;
  }
  if (typeof value !== 'string' || !U64_TEXT.test(value)) throw new Error(`Invalid ${label}`);
  const parsed = BigInt(value);
  if (parsed > U64_MAX) throw new Error(`Invalid ${label}`);
  return parsed;
}

/** Validates and resolves priority-fee floor and ceiling bounds without float arithmetic. */
export function normalizePriorityFeeOptions(options: PriorityFeeOptions = {}): ResolvedPriorityFeeOptions {
  const floorMicroLamports = options.floorMicroLamports === undefined
    ? DEFAULT_PRIORITY_FEE_FLOOR_MICRO_LAMPORTS
    : exactU64(options.floorMicroLamports, 'priority fee floor');
  const ceilingMicroLamports = options.ceilingMicroLamports === undefined
    ? DEFAULT_PRIORITY_FEE_CEILING_MICRO_LAMPORTS
    : exactU64(options.ceilingMicroLamports, 'priority fee ceiling');
  if (floorMicroLamports > ceilingMicroLamports) {
    throw new Error('Priority fee floor cannot exceed ceiling');
  }
  return { floorMicroLamports, ceilingMicroLamports };
}

/** Clamps an exact micro-lamport-per-CU priority fee into `[floor, ceiling]`. */
export function clampPriorityFee(raw: U64 | bigint, options?: PriorityFeeOptions): bigint {
  const value = exactU64(raw, 'priority fee');
  const { floorMicroLamports, ceilingMicroLamports } = normalizePriorityFeeOptions(options);
  if (value < floorMicroLamports) return floorMicroLamports;
  if (value > ceilingMicroLamports) return ceilingMicroLamports;
  return value;
}

const COMMITMENT_RANKS: Readonly<Record<Commitment, number>> = { processed: 0, confirmed: 1, finalized: 2 };

/**
 * Classifies one signature-status observation against the desired commitment and blockhash expiry.
 * A previously observed landing is never downgraded to expired by a subsequent null poll.
 */
export function classifyConfirmationStatus(input: {
  signature: Sig;
  status: SignatureStatus | null;
  desiredCommitment: Commitment;
  blockHeight?: number;
  lastValidBlockHeight?: number;
  everSeen?: boolean;
}): ConfirmationClassification {
  const { signature, status, desiredCommitment, blockHeight, lastValidBlockHeight, everSeen = false } = input;
  if (status) {
    if (status.err !== null) return { state: 'failed', status, err: status.err };
    if (status.confirmationStatus && COMMITMENT_RANKS[status.confirmationStatus] >= COMMITMENT_RANKS[desiredCommitment]) {
      return { state: 'confirmed', status };
    }
    return { state: 'pending', landed: true };
  }
  if (!everSeen && blockHeight !== undefined && lastValidBlockHeight !== undefined && blockHeight > lastValidBlockHeight) {
    return {
      state: 'expired',
      safeToRebuild: true,
      resendAllowed: false,
      reason: 'expired, safe to rebuild',
      signature,
      lastValidBlockHeight,
      blockHeight,
    };
  }
  return { state: 'pending', landed: everSeen };
}
