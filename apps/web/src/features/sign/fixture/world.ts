/**
 * The local world of development builds: the offline squadron moved to the address its create key
 * derives, a local chain holding its accounts, and a data source that answers the hooks from that
 * chain. Squads derives a multisig from its create key and the device checks it, so the offline
 * squadron's recorded address cannot be signed for; this world uses the derived one throughout.
 */
import type { Address, DataHookName, DataHookParams, DataHookResult, ProposalView } from "@opensquadron/contracts";
import { multisigPda, proposalPda, transactionPda, vaultPda } from "@opensquadron/txcheck";
import { createFixtureData, createFixtureProvider } from "../../../data/fixture/index.ts";
import type { FixtureData } from "../../../data/fixture/index.ts";
import type { DataProvider, DataReadContext } from "../../../data/api/index.ts";
import { LocalChain } from "./chain.ts";
import type { LocalScenario } from "./chain.ts";

export interface LocalWorld {
  chain: LocalChain;
  provider: DataProvider;
  /** The recorded address and the derived one the local chain uses. */
  recorded: Address;
  multisig: Address;
}

function scenario(): LocalScenario {
  const g = globalThis as { __opensquadronLocalChain?: LocalScenario };
  return g.__opensquadronLocalChain ?? {};
}

const RECORDED_CONTROLLER: Address = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";

/** The offline data set with the squadron at its derived address. */
export function relocatedData(signer?: Address): FixtureData {
  const data = createFixtureData();
  const from = data.snapshot.multisig;
  const to = multisigPda(data.snapshot.createKey);
  const vaults = new Map(data.snapshot.vaults.map((v) => [v.address, vaultPda(to, v.index)]));
  const swap = (a: Address): Address => (a === from ? to : (vaults.get(a) ?? a));
  const swapKey = (k: Address): Address => (signer && k === RECORDED_CONTROLLER ? signer : k);
  data.snapshot = {
    ...data.snapshot,
    multisig: to,
    members: data.snapshot.members.map((m) => ({ ...m, key: swapKey(m.key) })),
    vaults: data.snapshot.vaults.map((v) => ({ ...v, address: swap(v.address) })),
  };
  data.overview = { ...data.overview, snapshot: data.snapshot, balances: data.overview.balances.map((b) => ({ ...b, owner: swap(b.owner) })) };
  data.positions = data.positions.map((p) => ({ ...p, owner: swap(p.owner) }));
  data.proposals = data.proposals.map((p): ProposalView => ({
    ...p,
    multisig: to,
    creator: swapKey(p.creator),
    approved: p.approved.map(swapKey),
    rejected: p.rejected.map(swapKey),
    cancelled: p.cancelled.map(swapKey),
    pdas: { transaction: transactionPda(to, BigInt(p.index)), proposal: proposalPda(to, BigInt(p.index)) },
  }));
  return data;
}

function overlay(base: DataProvider, chain: LocalChain): DataProvider {
  return {
    async read<N extends DataHookName>(name: N, params: DataHookParams<N>, context: DataReadContext): Promise<DataHookResult<N>> {
      const s = chain.scenario();
      if (s.down) throw new Error("Neither endpoint answered.");
      const result = await base.read(name, params, context);
      if (name === "useVenueMarkets" && s.market) {
        const order = chain.proposal("6")?.actions.find(a => a.kind === "perp.open" || a.kind === "perp.close");
        if (!order || (order.kind !== "perp.open" && order.kind !== "perp.close") || s.market === "missing") {
          return [] as unknown as DataHookResult<N>;
        }
        const buy = (order.kind === "perp.open") === (order.side === "long");
        const value = s.market === "pass" ? order.limitPrice : buy ? "1" : "10000";
        const markets = result as DataHookResult<"useVenueMarkets">;
        return markets.map(m => m.venue === order.venue && m.symbol === order.market.replace(/-PERP$/, "")
          ? { ...m, mark: { source: m.mark.source, value, stale: false, observedAt: Date.now() } }
          : m) as DataHookResult<N>;
      }
      if (name === "useProposal") {
        const p = result as DataHookResult<"useProposal">;
        const view = chain.proposal(p.index) ?? p;
        return (s.stale ? { ...view, stale: true } : view) as DataHookResult<N>;
      }
      if (name === "useProposals") {
        return (result as DataHookResult<"useProposals">).map((p) => chain.proposal(p.index) ?? p) as DataHookResult<N>;
      }
      if (name === "useSettlement") {
        const { index } = params as DataHookParams<"useSettlement">;
        return (chain.settlement(index) ?? result) as DataHookResult<N>;
      }
      return result;
    },
  };
}

let world: LocalWorld | undefined;

/** One world per page load, shared by the sheet's engine and its data source. */
export function localWorld(): LocalWorld {
  if (world) return world;
  const recorded = createFixtureData().snapshot.multisig;
  const data = relocatedData(scenario().signer);
  // The chain's clock runs on this device's clock, so countdowns on the page and the time lock the
  // chain enforces agree. Recorded times stay as recorded.
  const chain = new LocalChain({ snapshot: data.snapshot, proposals: data.proposals, startAt: Date.now(), scenario });
  world = { chain, provider: overlay(createFixtureProvider(data), chain), recorded, multisig: data.snapshot.multisig };
  return world;
}
