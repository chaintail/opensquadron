import { SquadronOverviewSchema, SquadronSnapshotSchema } from '@opensquadron/contracts';
import type { Address } from '@opensquadron/contracts';
import type { PolicyEvaluation } from '@opensquadron/contracts/agentic';
import type { ToolHandlers } from '@opensquadron/mcp';
import { positionsFor, projectHoldings, requireCurrent, treasuryCard } from '../../core/mcpRead.ts';
import type { ReadSource } from '../../routes/read/index.ts';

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
  const reader = { source: options.source, now };
  async function portfolio(multisig: Address) {
    const started = now();
    const state = await snapshot(multisig);
    const view = await projectHoldings(reader, state, started);
    return { ...view, overview: SquadronOverviewSchema.parse(view.overview) };
  }
  return {
    async get_treasury({ multisig }) {
      const [view, evaluations] = await Promise.all([portfolio(multisig), options.evaluations(multisig)]);
      requireCurrent({ observedAt: view.oldestAt }, now());
      return { structuredContent: treasuryCard(origin.origin, { ...view, evaluations }) };
    },
    async get_positions({ multisig }) {
      const started = now();
      const state = await snapshot(multisig);
      const positions = await positionsFor(reader, state, started);
      return { structuredContent: { multisig, positions, observedAt: now() } };
    },
    async get_exposure({ multisig }) {
      const { overview } = await portfolio(multisig);
      return { structuredContent: { multisig, navUsd: overview.navUsd, exposure: overview.exposure, observedAt: overview.observedAt } };
    },
  };
}
