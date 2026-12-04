import { PublicKey } from '@solana/web3.js';
import { accounts, generated } from '@sqds/multisig';
import type { Address, ProgramAccountFilter } from '@opensquadron/contracts';

/**
 * Squads v4 Multisig bytes before the member list:
 *   8 discriminator, 32 create_key, 32 config_authority, 2 threshold, 4 time_lock,
 *   8 transaction_index, 8 stale_transaction_index, rent_collector (Option<Pubkey>), 1 bump,
 *   4 members length, then 33 bytes per member (32 key + 1 permission mask).
 * The Option makes two layouts. Members are stored sorted by key, so a wallet's slot depends on its
 * rank among the members and one fixed offset cannot find it.
 */
const BEFORE_RENT_COLLECTOR = 8 + 32 + 32 + 2 + 4 + 8 + 8;
export const MEMBER_SIZE = 33;
export type RentCollectorLayout = 'none' | 'some';
export const LAYOUTS: readonly RentCollectorLayout[] = ['none', 'some'];

/** Byte offset of the first member's key. */
export function firstMemberOffset(layout: RentCollectorLayout): number {
  const rentCollector = layout === 'some' ? 1 + 32 : 1;
  return BEFORE_RENT_COLLECTOR + rentCollector + 1 + 4;
}

export function memberOffset(layout: RentCollectorLayout, rank: number): number {
  if (!Number.isInteger(rank) || rank < 0) throw new Error(`Invalid member rank: ${rank}`);
  return firstMemberOffset(layout) + rank * MEMBER_SIZE;
}

/** Filters that match Multisig accounts whose member at `rank` (under `layout`) is `wallet`. */
export function memberFilters(wallet: Address, layout: RentCollectorLayout, rank: number): ProgramAccountFilter[] {
  const padded = Buffer.alloc(32);
  padded.set(generated.multisigDiscriminator, 24);
  const discriminator = new PublicKey(padded).toBase58().replace(/^1{24}/, '');
  return [
    { memcmp: { offset: 0, bytesB58: discriminator } },
    { memcmp: { offset: memberOffset(layout, rank), bytesB58: wallet } },
  ];
}

export function isMember(multisig: accounts.Multisig, wallet: Address): accounts.Multisig['members'][number] | undefined {
  return multisig.members.find(m => m.key.toBase58() === wallet);
}
