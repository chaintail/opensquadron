import { createVenueRegistry } from "@opensquadron/venues";
import * as jupiter from "@opensquadron/venue-jupiter";
import * as percolator from "@opensquadron/venue-percolator";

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
    venues: [
      { id: "jupiter", capabilities: { maturity: "production", settle: "keeper", symbols: ["SOL", "BTC", "ETH"],
        needsOnboarding: false, carryModel: "borrow" },
        ...jupiter.createJupiterReader(), buildOpen: jupiter.buildOpen, buildClose: jupiter.buildClose,
        buildOuterPrelude: jupiter.buildOuterPrelude, settlement: jupiter.settlement,
        decode: jupiter.decode, explainError: jupiter.explainError },
      { id: "percolator", capabilities: { maturity: "experimental", settle: "sync", symbols: ["BTC", "ETH"],
        needsOnboarding: false, carryModel: "funding", collateralCapUsd: "5" },
        ...percolator.createPercolatorReader(), ...percolator.createPercolatorWrite(),
        status: percolator.status, decode: percolator.decode, explainError: percolator.explainError },
    ],
  });
}
