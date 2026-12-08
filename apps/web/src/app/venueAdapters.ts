/**
 * The venue adapters the web app registers, without the build-time gate files (./venues.ts adds
 * those), so tests can build the same registry on plain Node.
 */
import type { PerpsVenue } from "@opensquadron/contracts";
import * as jupiter from "@opensquadron/venue-jupiter";
import * as percolator from "@opensquadron/venue-percolator";
import * as phoenix from "@opensquadron/venue-phoenix";

/**
 * Phoenix's decoder, limited to Phoenix's own programs. The package decoder also words SPL Token and
 * associated-token instructions (an SPL approve to any delegate becomes `token.authority` with no
 * flag); venue decoders run before the general registry, so unfiltered it would take the
 * TOKEN_DELEGATE_OR_CLOSE warning off unrelated proposals. Everything else keeps the general words.
 */
export const phoenixWebDecode: PerpsVenue["decode"] = (ix) =>
  ix.programId === phoenix.PHOENIX_ETERNAL_PROGRAM_ID || ix.programId === phoenix.PHOENIX_EMBER_PROGRAM_ID
    ? phoenix.decode(ix)
    : null;

export function venueAdapters(): PerpsVenue[] {
  return [
    { id: "jupiter", capabilities: { maturity: "production", settle: "keeper", symbols: ["SOL", "BTC", "ETH"],
      needsOnboarding: false, carryModel: "borrow" },
      ...jupiter.createJupiterReader(), buildOpen: jupiter.buildOpen, buildClose: jupiter.buildClose,
      buildOuterPrelude: jupiter.buildOuterPrelude, settlement: jupiter.settlement,
      decode: jupiter.decode, explainError: jupiter.explainError },
    { ...phoenix.createPhoenixVenue(), capabilities: phoenix.PHOENIX_CAPABILITIES, decode: phoenixWebDecode },
    { id: "percolator", capabilities: { maturity: "experimental", settle: "sync", symbols: ["BTC", "ETH"],
      needsOnboarding: false, carryModel: "funding", collateralCapUsd: "5" },
      ...percolator.createPercolatorReader(), ...percolator.createPercolatorWrite(),
      status: percolator.status, decode: percolator.decode, explainError: percolator.explainError },
  ];
}
