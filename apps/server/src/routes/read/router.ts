import { Router } from 'express';
import { PublicKey } from '@solana/web3.js';
import { AddressSchema, ExactSchema, FindingSchema, PerpPositionSchema, RiskReportSchema, SquadronOverviewSchema, SquadronSnapshotSchema } from '@opensquadron/contracts';
import type { Address, Exact, Finding, PerpPosition, ProposalView, SquadronSnapshot, ValuedBalance } from '@opensquadron/contracts';
import { HttpError } from '../../core/errors.ts';
import { checkedTime } from './evidence.ts';
import type { BalanceRead, PositionRead } from './evidence.ts';
import { projectTreasury } from './projections.ts';

export interface ReadSource {
  snapshot(multisig: Address): Promise<SquadronSnapshot>;
  balances(snapshot: SquadronSnapshot): Promise<ValuedBalance[]>;
  positions(snapshot: SquadronSnapshot): Promise<PerpPosition[]>;
  positionsWithEvidence?(snapshot: SquadronSnapshot): Promise<PositionRead>;
  balancesWithEvidence?(snapshot: SquadronSnapshot): Promise<BalanceRead>;
  proposals(snapshot: SquadronSnapshot): Promise<ProposalView[]>;
  health(snapshot: SquadronSnapshot): Promise<Finding[]>;
}

export function createReadRouter(source: ReadSource, now: () => number = Date.now) {
  const router = Router();
  for (const resource of ['overview', 'positions', 'risk', 'health'] as const) {
    router.get(`/squadrons/:multisig/${resource}`, async (req, res) => {
      const parsed = AddressSchema.safeParse(req.params.multisig);
      if (!parsed.success) throw new HttpError(400, 'INVALID_MULTISIG', 'Enter a valid multisig address.');
      try { new PublicKey(parsed.data); }
      catch { throw new HttpError(400, 'INVALID_MULTISIG', 'Enter a valid multisig address.'); }
      let monthlySpendUsd: Exact | undefined;
      if (resource === 'risk' || resource === 'overview') {
        const input = req.query.monthlySpendUsd;
        if (input !== undefined) {
          const spending = ExactSchema.safeParse(input);
          if (!spending.success || spending.data.startsWith('-')) throw new HttpError(400, 'INVALID_SPEND', 'Monthly spend must be a nonnegative exact decimal.');
          monthlySpendUsd = spending.data;
        }
      }
      try {
        const started = now();
        const snapshot = SquadronSnapshotSchema.parse(await source.snapshot(parsed.data));
        if (snapshot.multisig !== parsed.data) throw new Error('Multisig response mismatch');
        if (resource === 'health') { res.json(FindingSchema.array().parse(await source.health(snapshot))); return; }
        const read: PositionRead = source.positionsWithEvidence
          ? await source.positionsWithEvidence(snapshot)
          : { positions: await source.positions(snapshot), observedAt: started };
        const positions = PerpPositionSchema.array().parse(read.positions);
        if (positions.some(p => !snapshot.vaults.some(v => v.address === p.owner))) throw new Error('Position owner mismatch');
        // Keep the original JSON contracts and disclose only observations we can substantiate.
        function send(body: unknown, balanceAt?: number) {
          const finished = now();
          checkedTime({ observedAt: started }, finished);
          checkedTime(read, finished);
          for (const idle of read.idleEquity ?? []) checkedTime(idle, finished);
          if (balanceAt !== undefined) checkedTime({ observedAt: balanceAt }, finished);
          res.set('Cache-Control', 'private, no-store');
          res.append('Access-Control-Expose-Headers', 'X-OpenSquadron-Read-At, X-OpenSquadron-Mark-At, X-OpenSquadron-Balance-At, X-OpenSquadron-Venues');
          if (read.coverage) res.set('X-OpenSquadron-Venues', read.coverage);
          res.set('X-OpenSquadron-Read-At', String(started));
          if (positions.length && read.sourceAt !== undefined) res.set('X-OpenSquadron-Mark-At', String(read.sourceAt));
          if (balanceAt !== undefined) res.set('X-OpenSquadron-Balance-At', String(balanceAt));
          res.json(body);
        }
        if (resource === 'positions') { send(positions); return; }
        const [holdings, proposals] = await Promise.all([
          source.balancesWithEvidence
            ? source.balancesWithEvidence(snapshot)
            : source.balances(snapshot).then(balances => ({ balances, observedAt: undefined })),
          source.proposals(snapshot),
        ]);
        const pendingCount = proposals.filter(p => !p.stale && (p.status === 'draft' || p.status === 'active') || p.status === 'approved' && (p.kind !== 'config' || !p.stale)).length;
        const projection = projectTreasury(snapshot, holdings.balances, positions, pendingCount, now(), monthlySpendUsd, read.idleEquity);
        send(resource === 'overview' ? SquadronOverviewSchema.parse(projection.overview) : RiskReportSchema.parse(projection.risk), holdings.observedAt);
      } catch (error) {
        if (error instanceof HttpError) throw error;
        // Upstream errors may contain credentials or account data. Keep the public envelope bounded.
        throw new HttpError(503, 'READ_UNAVAILABLE', 'The treasury could not be read completely. Try again shortly.');
      }
    });
  }
  return router;
}
