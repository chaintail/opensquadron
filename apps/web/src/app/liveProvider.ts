import { createConfiguredLiveProvider } from "../data/live/index.ts";
import type { DataProvider } from "../data/api/index.ts";
import { endpointPair } from "./settings.ts";
import type { Settings } from "./settings.ts";
import { startupGate, startupVenues } from "./venues.ts";

/** Configuration is a projection of the settings store, never a second source of endpoints. */
export function createStartupProvider(settings: Settings, watching: string | null, member: () => string | null = () => null): DataProvider {
  return createConfiguredLiveProvider({
    pair: endpointPair(settings),
    network: settings.network,
    serverUrl: settings.serverUrl,
    watching,
    member,
    discoveryGate: startupGate("proof/gates/d1.json"),
    venues: startupVenues(),
  });
}
