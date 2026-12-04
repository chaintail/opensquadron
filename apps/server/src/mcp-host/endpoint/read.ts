import { PerpPositionSchema, SquadronOverviewSchema, SquadronSnapshotSchema } from '@opensquadron/contracts';
import type { Address, SquadronOverview } from '@opensquadron/contracts';
import type { PolicyEvaluation, TreasuryCard } from '@opensquadron/contracts/agentic';
import type { ToolHandlers } from '@opensquadron/mcp';
import { add, compare, divide, multiply, subtract, sum } from '@opensquadron/risk';
import type { ReadSource } from '../../routes/read/index.ts';
import { projectTreasury } from '../../routes/read/projections.ts';

/** Shared SRV-03 read source and risk projection; none of these reads authorizes a signature. */
export function createReadToolHandlers(options: {
  source: ReadSource;
  appOrigin: string;
  now?: () => number;
  /** Policy host supplies evaluated rules; without it get_treasury fails rather than claiming no breaches. */
  evaluations(multisig: Address): Promise<PolicyEvaluation[]>;
}): Pick<ToolHandlers, 'get_treasury' | 'get_positions' | 'get_exposure'> {
  const origin = new URL(options.appOrigin);
  if (origin.origin !== options.appOrigin || !['https:', 'http:'].includes(origin.protocol)) throw new Error('Expected an app origin');
  const now = options.now ?? Date.now;
  async function snapshot(multisig: Address) {
    const value = SquadronSnapshotSchema.parse(await options.source.snapshot(multisig));
    if (value.multisig !== multisig) throw new Error('Squadron mismatch');
    return value;
  }
  async function positions(state: Awaited<ReturnType<typeof snapshot>>) {
    const rows = PerpPositionSchema.array().parse(await options.source.positions(state));
    if (rows.some(p => !state.vaults.some(v => v.address === p.owner))) throw new Error('Position owner mismatch');
    return rows;
  }
  async function overview(multisig: Address): Promise<SquadronOverview> {
    const state = await snapshot(multisig);
    const [balances, legs, proposals] = await Promise.all([
      options.source.balances(state), positions(state), options.source.proposals(state),
    ]);
    const pending = proposals.filter(p => !p.stale && (p.status === 'draft' || p.status === 'active')
      || p.status === 'approved' && (p.kind !== 'config' || !p.stale)).length;
    return SquadronOverviewSchema.parse(projectTreasury(state, balances, legs, pending, now()).overview);
  }
  return {
    async get_treasury({ multisig }) {
      const [view, evaluations] = await Promise.all([overview(multisig), options.evaluations(multisig)]);
      const amounts = new Map<string, { asset: string; valueUsd: string }>();
      for (const balance of view.balances) {
        const previous = amounts.get(balance.asset.mint);
        amounts.set(balance.asset.mint, { asset: balance.asset.symbol ?? balance.asset.mint,
          valueUsd: add(previous?.valueUsd ?? '0', balance.valueUsd!) });
      }
      const rows = [...amounts.values()];
      const venueEquity = subtract(view.navUsd, sum(rows.map(row => row.valueUsd)));
      if (compare(venueEquity, '0') !== 0) rows.push({ asset: 'Held at venues', valueUsd: venueEquity });
      const card: TreasuryCard = {
        kind: 'treasury', multisig, navUsd: view.navUsd, liquidReservesUsd: view.liquidReservesUsd,
        allocation: rows.map(row => ({ ...row, sharePct: compare(view.navUsd, '0') > 0
          ? divide(multiply(row.valueUsd, '100'), view.navUsd, { places: 8, rounding: 'halfEven' }) : '0' })),
        breaches: evaluations.filter(e => e.state === 'breach'), pendingCount: view.pendingCount,
        link: `${origin.origin}/s/${multisig}`, observedAt: view.observedAt,
      };
      return { structuredContent: card };
    },
    async get_positions({ multisig }) {
      const state = await snapshot(multisig);
      return { structuredContent: { multisig, positions: await positions(state), observedAt: now() } };
    },
    async get_exposure({ multisig }) {
      const view = await overview(multisig);
      return { structuredContent: { multisig, navUsd: view.navUsd, exposure: view.exposure, observedAt: view.observedAt } };
    },
  };
}
