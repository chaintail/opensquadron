import type { DataHookName, DataHookParams, DataHookResult, Exact } from "@opensquadron/contracts";
import type { DataProvider, DataReaders, DataReadContext } from "../api/provider.ts";
import { createFixtureData } from "./data.ts";
import type { FixtureData } from "./data.ts";

export class FixtureDataError extends Error {
  readonly code: "NOT_FOUND" | "UNAVAILABLE";
  constructor(code: FixtureDataError["code"], message: string) {
    super(message);
    this.name = "FixtureDataError";
    this.code = code;
  }
}

/** Creates an isolated source. Tests may supply a complete dataset for adverse states. */
export function createFixtureProvider(input: FixtureData = createFixtureData()): DataProvider {
  const data = structuredClone(input);
  function squadron(multisig: string) {
    if (multisig !== data.snapshot.multisig) throw new FixtureDataError("NOT_FOUND", "Squadron not found");
    return data.snapshot;
  }
  function proposal(multisig: string, index: string) {
    squadron(multisig);
    const value = data.proposals.find(p => p.index === index && p.multisig === multisig);
    if (!value) throw new FixtureDataError("NOT_FOUND", "Proposal not found");
    return value;
  }
  function spend(monthlySpendUsd?: Exact) {
    if (monthlySpendUsd === undefined) return {};
    const value = Object.hasOwn(data.spendScenarios, monthlySpendUsd) ? data.spendScenarios[monthlySpendUsd] : undefined;
    if (!value) throw new FixtureDataError("UNAVAILABLE", "No recorded projection for this monthly spend");
    return value;
  }
  const readers = {
    useSquadrons: () => [{
      multisig: data.snapshot.multisig, threshold: data.snapshot.threshold,
      memberCount: data.snapshot.members.length, navUsd: data.overview.navUsd,
      pendingCount: data.overview.pendingCount,
      health: data.health.some(f => f.verdict === "stop") ? "danger" : data.health.some(f => f.verdict === "review") ? "warn" : "ok",
    }],
    useSquadron: ({ multisig }) => squadron(multisig),
    useOverview: ({ multisig, monthlySpendUsd }) => { squadron(multisig); return { ...data.overview, ...spend(monthlySpendUsd) }; },
    useBalances: ({ multisig, vaultIndex }) => {
      const snapshot = squadron(multisig);
      if (vaultIndex !== undefined && !snapshot.vaults.some(v => v.index === vaultIndex)) throw new FixtureDataError("NOT_FOUND", "Vault not found");
      return data.overview.balances.filter(b => vaultIndex === undefined || b.vaultIndex === vaultIndex);
    },
    useProposals: ({ multisig }) => { squadron(multisig); return data.proposals; },
    useProposal: ({ multisig, index }) => proposal(multisig, index),
    useSettlement: ({ multisig, index }) => { proposal(multisig, index); return Object.hasOwn(data.settlements, index) ? data.settlements[index]! : null; },
    usePositions: ({ multisig }) => { squadron(multisig); return data.positions; },
    useRisk: ({ multisig, monthlySpendUsd }) => { squadron(multisig); return { ...data.risk, ...spend(monthlySpendUsd) }; },
    useHealth: ({ multisig }) => { squadron(multisig); return data.health; },
    useIntel: ({ multisig, index }) => { proposal(multisig, index); return Object.hasOwn(data.intelByIndex, index) ? data.intelByIndex[index]! : []; },
    useVenueMarkets: ({ venue }) => data.markets.filter(m => venue === undefined || m.venue === venue),
    useVenueStatus: ({ venue, vault }) => {
      if (vault !== undefined && !data.snapshot.vaults.some(v => v.address === vault)) throw new FixtureDataError("NOT_FOUND", "Vault not found");
      if (!Object.hasOwn(data.venueStatus, venue)) throw new FixtureDataError("NOT_FOUND", "Venue not found");
      return data.venueStatus[venue];
    },
    usePrices: ({ mints }) => Object.fromEntries([...new Set(mints)].filter(m => Object.hasOwn(data.prices, m)).map(m => [m, data.prices[m]!])),
    usePriceHistory: ({ mint, range }) => {
      const history = Object.hasOwn(data.history, mint) ? data.history[mint] : undefined;
      if (!history || !Object.hasOwn(history, range)) throw new FixtureDataError("UNAVAILABLE", "Price history unavailable");
      return history[range];
    },
    usePools: ({ mint }) => Object.hasOwn(data.pools, mint) ? data.pools[mint]! : [],
    useGlobalMarket: () => data.globalMarket,
    useCallLog: () => data.callLog,
  } satisfies DataReaders;

  return {
    async read<N extends DataHookName>(name: N, params: DataHookParams<N>, { signal }: DataReadContext): Promise<DataHookResult<N>> {
      signal.throwIfAborted();
      // The mapped table enforces every contract method. This assertion preserves its key/result correlation.
      const reader = readers[name] as DataReaders[N];
      const result = await reader(params, { signal });
      signal.throwIfAborted();
      return structuredClone(result);
    },
  };
}
