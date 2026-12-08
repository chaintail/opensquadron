import { createVenueRegistry } from "@opensquadron/venues";
import { venueAdapters } from "./venueAdapters.ts";

// Gate files are build inputs. Missing evidence continues to refuse trading.
const gates = import.meta.glob<string>("../../../../proof/gates/*.json", { query: "?raw", import: "default", eager: true });

/** A gate result the build carries, parsed; undefined when the file is missing. */
export function startupGate(path: string): unknown {
  const raw = gates[`../../../../${path}`];
  return raw === undefined ? undefined : JSON.parse(raw);
}

export function startupVenues() {
  return createVenueRegistry({
    readGateFile: async path => gates[`../../../../${path}`] ?? null,
    venues: venueAdapters(),
  });
}
