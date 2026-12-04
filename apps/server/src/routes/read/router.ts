import { Router } from 'express';
import { PublicKey } from '@solana/web3.js';
import { AddressSchema, ExactSchema, FindingSchema, PerpPositionSchema, RiskReportSchema, SquadronOverviewSchema, SquadronSnapshotSchema } from '@opensquadron/contracts';
import type { Address, Exact, Finding, PerpPosition, ProposalView, SquadronSnapshot, ValuedBalance } from '@opensquadron/contracts';
import { HttpError } from '../../core/errors.ts';
import { projectTreasury } from './projections.ts';

export interface ReadSource {
  snapshot(multisig: Address): Promise<SquadronSnapshot>;
  balances(snapshot: SquadronSnapshot): Promise<ValuedBalance[]>;
  positions(snapshot: SquadronSnapshot): Promise<PerpPosition[]>;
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
        const snapshot = SquadronSnapshotSchema.parse(await source.snapshot(parsed.data));
        if (snapshot.multisig !== parsed.data) throw new Error('Multisig response mismatch');
        if (resource === 'health') { res.json(FindingSchema.array().parse(await source.health(snapshot))); return; }
        const positions = PerpPositionSchema.array().parse(await source.positions(snapshot));
        if (positions.some(p => !snapshot.vaults.some(v => v.address === p.owner))) throw new Error('Position owner mismatch');
        if (resource === 'positions') { res.json(positions); return; }
        const [balances, proposals] = await Promise.all([source.balances(snapshot), source.proposals(snapshot)]);
        const pendingCount = proposals.filter(p => !p.stale && (p.status === 'draft' || p.status === 'active') || p.status === 'approved' && (p.kind !== 'config' || !p.stale)).length;
        const projection = projectTreasury(snapshot, balances, positions, pendingCount, now(), monthlySpendUsd);
        res.json(resource === 'overview' ? SquadronOverviewSchema.parse(projection.overview) : RiskReportSchema.parse(projection.risk));
      } catch (error) {
        if (error instanceof HttpError) throw error;
        // Upstream errors may contain credentials or account data. Keep the public envelope bounded.
        throw new HttpError(503, 'READ_UNAVAILABLE', 'The treasury could not be read completely. Try again shortly.');
      }
    });
  }
  return router;
}
