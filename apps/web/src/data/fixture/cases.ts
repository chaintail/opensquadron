import type { DataHookName, DataHookParams } from "@opensquadron/contracts";
import { FIXTURE_MULTISIG, FIXTURE_USDC } from "./data.ts";

/** Shared by the offline provider checks and mounted React hook checks. */
export const fixtureParams = {
  useSquadrons: {},
  useSquadron: { multisig: FIXTURE_MULTISIG },
  useOverview: { multisig: FIXTURE_MULTISIG },
  useBalances: { multisig: FIXTURE_MULTISIG },
  useProposals: { multisig: FIXTURE_MULTISIG },
  useProposal: { multisig: FIXTURE_MULTISIG, index: "5" },
  useSettlement: { multisig: FIXTURE_MULTISIG, index: "4" },
  usePositions: { multisig: FIXTURE_MULTISIG },
  useRisk: { multisig: FIXTURE_MULTISIG },
  useHealth: { multisig: FIXTURE_MULTISIG },
  useIntel: { multisig: FIXTURE_MULTISIG, index: "7" },
  useVenueMarkets: {},
  useVenueStatus: { venue: "percolator" },
  usePrices: { mints: ["SOL", FIXTURE_USDC] },
  useDayChange: { mints: ["SOL", FIXTURE_USDC] },
  usePools: { mint: FIXTURE_USDC },
  useGlobalMarket: {},
  useCallLog: {},
} satisfies { [N in DataHookName]: DataHookParams<N> };
