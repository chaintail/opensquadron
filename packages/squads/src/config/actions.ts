import { PublicKey } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import type { ConfigAction } from '@opensquadron/contracts';

export function sdkAction(a: ConfigAction): squads.types.ConfigAction {
  switch (a.op) {
    case 'addMember': return { __kind: 'AddMember', newMember: { key: new PublicKey(a.newMember.key), permissions: {
      mask: Number(a.newMember.initiate) | (Number(a.newMember.vote) << 1) | (Number(a.newMember.execute) << 2),
    } } };
    case 'removeMember': return { __kind: 'RemoveMember', oldMember: new PublicKey(a.oldMember) };
    case 'changeThreshold': return { __kind: 'ChangeThreshold', newThreshold: a.newThreshold };
    case 'setTimeLock': return { __kind: 'SetTimeLock', newTimeLock: a.newTimeLock };
    case 'setRentCollector': return { __kind: 'SetRentCollector', newRentCollector: a.newRentCollector === null ? null : new PublicKey(a.newRentCollector) };
    case 'removeSpendingLimit': return { __kind: 'RemoveSpendingLimit', spendingLimit: new PublicKey(a.spendingLimit) };
    case 'addSpendingLimit': return { __kind: 'AddSpendingLimit', createKey: new PublicKey(a.createKey), vaultIndex: a.vaultIndex,
      mint: a.mint === 'SOL' ? PublicKey.default : new PublicKey(a.mint),
      // Pinned Beet's u64 writer accepts bigint (the SDK's toU64Bytes uses it),
      // but its older bignum declaration lists only number | BN. Never convert money to number.
      amount: BigInt(a.amount) as unknown as Extract<squads.types.ConfigAction, { __kind: 'AddSpendingLimit' }>['amount'],
      period: { oneTime: squads.types.Period.OneTime, day: squads.types.Period.Day,
        week: squads.types.Period.Week, month: squads.types.Period.Month }[a.period],
      members: a.members.map(k => new PublicKey(k)), destinations: a.destinations.map(k => new PublicKey(k)) };
  }
}

export function spendingAccounts(multisigPda: PublicKey, actions: squads.types.ConfigAction[]): PublicKey[] {
  return [...new Map(actions.flatMap(a => a.__kind === 'AddSpendingLimit'
    ? [squads.getSpendingLimitPda({ multisigPda, createKey: a.createKey })[0]]
    : a.__kind === 'RemoveSpendingLimit' ? [a.spendingLimit] : []).map(k => [k.toBase58(), k])).values()];
}

/** Return every allowance that would survive the actions and still name a removed key. */
export function orphaned(multisigPda: PublicKey, actions: squads.types.ConfigAction[], existing: ReadonlyMap<string, string[]>): string[] {
  const removed = new Set(actions.flatMap(a => a.__kind === 'RemoveMember' ? [a.oldMember.toBase58()] : []));
  const remaining = new Map(existing);
  for (const action of actions) {
    if (action.__kind === 'AddSpendingLimit') {
      remaining.set(squads.getSpendingLimitPda({ multisigPda, createKey: action.createKey })[0].toBase58(),
        action.members.map(k => k.toBase58()));
    } else if (action.__kind === 'RemoveSpendingLimit') remaining.delete(action.spendingLimit.toBase58());
  }
  return [...remaining].filter(([, members]) => members.some(k => removed.has(k))).map(([address]) => address).sort();
}
