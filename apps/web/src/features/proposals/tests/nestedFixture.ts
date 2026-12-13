/** Dev harness only. Account bytes stay in the test process. The browser gets two public
 * projections and verifies the link on the normal two-provider transport. */
import type { DataHookName, DataHookParams, DataHookResult, ProposalView, SquadronSnapshot } from "@opensquadron/contracts";
import type { DataProvider, DataReadContext } from "../../../data/api/index.ts";
import { createFixtureData, createFixtureProvider } from "../../../data/fixture/index.ts";

interface Projection { snapshot: SquadronSnapshot; proposal: ProposalView }
export interface NestedFixture {
  source: Projection;
  target: Projection;
  changeSlot?: boolean;
  changeHash?: boolean;
  details?: string[];
  inbox?: string[];
  squads?: string[];
}

export function nestedProvider(f: NestedFixture): DataProvider {
  const provider = ({ snapshot, proposal }: Projection) =>
    createFixtureProvider({ ...createFixtureData(), snapshot, proposals: [proposal] });
  const source = provider(f.source);
  const target = provider(f.target);
  return {
    async read<N extends DataHookName>(name: N, params: DataHookParams<N>, ctx: DataReadContext): Promise<DataHookResult<N>> {
      const multisig = params && "multisig" in params ? params.multisig : undefined;
      const inner = multisig === f.target.snapshot.multisig ? target : source;
      const result = await inner.read(name, params, ctx);
      if (name === "useSquadron" && multisig) (f.squads ??= []).push(multisig);
      if (name === "useProposals" && multisig) (f.inbox ??= []).push(multisig);
      if (name === "useProposal") {
        const p = result as ProposalView;
        (f.details ??= []).push(p.multisig);
        if (inner === source) {
          if (f.changeSlot) p.read.accounts[0]!.slot++;
          if (f.changeHash) p.read.accounts[0]!.dataHash = "c".repeat(64);
        }
      }
      return result;
    },
  };
}
