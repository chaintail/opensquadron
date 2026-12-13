import { createHash } from 'node:crypto';
import type { Address, Ctx, PerpPosition, Rpc, SquadronSnapshot } from '@opensquadron/contracts';
import { createPhoenixVenue, phoenixIdleBalance } from '@opensquadron/venue-phoenix';
import { checkedTime, type PositionRead } from './evidence.ts';

type VenueReader = {
  positions(ctx: Ctx, vault: Address): Promise<PerpPosition[]>;
  positionsWithEvidence?(ctx: Ctx, vault: Address): Promise<PositionRead>;
};

const phoenix = createPhoenixVenue();

/** Preserve the treasury slot floor, including for accounts absent from both providers. */
function atSnapshot(rpc: Rpc, slot: number): Rpc {
  if (!Number.isSafeInteger(slot) || slot < 0) throw new Error('Invalid treasury slot');
  return {
    ...rpc,
    async readVerified(keys, options) {
      const minContextSlot = Math.max(slot, options?.minContextSlot ?? 0);
      const pair = await rpc.readVerified(keys, { ...options, minContextSlot });
      const { accounts, read } = pair;
      const hosts = read.endpoints.map(endpoint => new URL(endpoint).hostname.toLowerCase().replace(/\.$/, ''));
      if (!read.match || !hosts[0] || !hosts[1] || hosts[0] === hosts[1] ||
          accounts.length !== keys.length || read.accounts.length !== keys.length) {
        throw new Error('Incomplete paired Phoenix read');
      }
      for (const [i, key] of keys.entries()) {
        const account = accounts[i];
        const proof = read.accounts.find(row => row.address === key);
        if (account === undefined || !proof || !Number.isSafeInteger(proof.slot) || proof.slot < minContextSlot ||
            (account && (account.address !== key || account.slot !== proof.slot))) {
          throw new Error('Missing or stale Phoenix account evidence');
        }
        const bytes = Buffer.from(account?.dataB64 ?? '', 'base64');
        const hash = createHash('sha256').update(Uint8Array.of(account ? 1 : 0)).update(bytes).digest('hex');
        if (hash !== proof.dataHash || (account && bytes.toString('base64') !== account.dataB64)) {
          throw new Error('Phoenix account differs from paired receipt');
        }
      }
      return pair;
    },
  };
}

async function readPhoenix(ctx: Ctx, vault: Address): Promise<PositionRead> {
  const verified = await phoenix.positionsWithEvidence(ctx, vault);
  const idle = phoenixIdleBalance(verified, vault);
  return { ...verified, idleEquity: idle ? [{ ...idle, venue: 'phoenix' }] : [] };
}

/**
 * Read-only venue coverage for public projections, the hosted assistant and the agent.
 * A scoped replay can name Jupiter alone. A failed provider never narrows coverage.
 */
export async function readPortfolioPositions(
  rpc: Rpc, snapshot: SquadronSnapshot, venues: readonly VenueReader[], now: () => number,
  coverage: 'jupiter' | 'jupiter,phoenix' = 'jupiter,phoenix',
): Promise<PositionRead> {
  const started = now();
  const ctx = { rpc, now: started };
  const verified = { rpc: atSnapshot(rpc, snapshot.slot), now: started };
  const jobs = snapshot.vaults.flatMap(({ address }) => {
    const readers = venues.map(venue => async (): Promise<PositionRead> => {
      const result = venue.positionsWithEvidence ? await venue.positionsWithEvidence(ctx, address)
        : { positions: await venue.positions(ctx, address), observedAt: started };
      if (result.positions.some(position => position.owner !== address)) throw new Error('Position owner mismatch');
      return result;
    });
    if (coverage === 'jupiter,phoenix') readers.push(() => readPhoenix(verified, address));
    return readers;
  });
  const reads: PositionRead[] = [];
  for (let i = 0; i < jobs.length; i += 4) {
    reads.push(...await Promise.all(jobs.slice(i, i + 4).map(read => read())));
  }
  const finished = now();
  const observedAt = Math.min(checkedTime({ observedAt: started }, finished), ...reads.map(row => checkedTime(row, finished)));
  const contributing = reads.filter(row => row.positions.length);
  const complete = contributing.length && contributing.every(row => row.sourceAt !== undefined);
  return {
    positions: reads.flatMap(row => row.positions),
    idleEquity: reads.flatMap(row => row.idleEquity ?? []), observedAt, coverage,
    ...(complete ? { sourceAt: Math.min(...contributing.map(row => row.sourceAt!)) } : {}),
  };
}
