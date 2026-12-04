import { createLiveProvider } from "../data/live/index.ts";
import type { DataProvider } from "../data/api/index.ts";
import { endpointPair } from "./settings.ts";
import type { Settings } from "./settings.ts";
import { startupVenues } from "./venues.ts";
import { checkProposal } from "@opensquadron/intel";

/** Configuration is a projection of the settings store, never a second source of endpoints. */
export function createStartupProvider(settings: Settings, watching: string | null): DataProvider {
  const pair = endpointPair(settings);
  if (!pair.ok) return {
    async read() {
      throw new Error(pair.problem === "secondMissing"
        ? "Set a second independent RPC endpoint in Connection settings."
        : pair.problem === "sameHost"
          ? "The two RPC endpoints must come from two different providers."
          : "Check the RPC endpoints in Connection settings. Use HTTPS URLs.");
    },
  };
  const provider: DataProvider = createLiveProvider({
    rpcEndpoints: [...pair.pair],
    ...(settings.serverUrl ? { serverUrl: settings.serverUrl } : {}),
    squadrons: watching ? [watching] : [],
    venues: startupVenues(),
    async intel(proposal, context) {
      const snapshot = await provider.read("useSquadron", { multisig: proposal.multisig }, context);
      // Missing history, valuation and simulation evidence stays visible as review/stop findings.
      return checkProposal({ proposal, snapshot, sources: [], now: Date.now(), maxAgeMs: 60_000, scope: "innerAsVault" });
    },
  });
  return provider;
}
