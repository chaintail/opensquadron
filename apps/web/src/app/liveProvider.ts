import { createConfiguredLiveProvider } from "../data/live/index.ts";
import type { DataProvider } from "../data/api/index.ts";
import { endpointPair } from "./settings.ts";
import type { Settings } from "./settings.ts";
import { startupVenues } from "./venues.ts";

/** Configuration is a projection of the settings store, never a second source of endpoints. */
export function createStartupProvider(settings: Settings, watching: string | null): DataProvider {
  return createConfiguredLiveProvider({
    pair: endpointPair(settings),
    serverUrl: settings.serverUrl,
    watching,
    venues: startupVenues(),
  });
}
