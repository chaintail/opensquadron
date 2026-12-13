import { createVenueRegistry } from "@opensquadron/venues";
import { venueAdapters } from "./venueAdapters.ts";

// Vite supplies only the fields consumed by discovery and the venue registry.
declare const __OSQ_STARTUP_GATES__: Readonly<Record<string, string>>;
const gates = Object.freeze(__OSQ_STARTUP_GATES__);
const gateFile = (path: string) => Object.hasOwn(gates, path) ? gates[path] : undefined;

/** A gate result the build carries, parsed; undefined when the file is missing. */
export function startupGate(path: string): unknown {
  const raw = gateFile(path);
  return raw === undefined ? undefined : JSON.parse(raw);
}

export function startupVenues() {
  return createVenueRegistry({
    readGateFile: async path => gateFile(path) ?? null,
    venues: venueAdapters(),
  });
}
