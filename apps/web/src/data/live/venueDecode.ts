import type { DecodedAction, Ix } from "@opensquadron/contracts";
import { createDecoderRegistry, decodeInstructions } from "@opensquadron/decode";
import type { DecodeContext, DecodeResult } from "@opensquadron/decode";
import { decodeSwapInstruction, JUPITER_AGGREGATOR_PROGRAM_ID } from "@opensquadron/swap";

/** A venue's own instruction decoder: null when the instruction is not its program's. */
export type VenueDecoder = (ix: Ix) => DecodedAction | null;

/** Web decoder registry: built-ins plus Jupiter Aggregator v6 exact-in swaps (fails closed on unverified routes). */
const WEB_DECODER_REGISTRY = createDecoderRegistry().register(
  JUPITER_AGGREGATOR_PROGRAM_ID,
  decodeSwapInstruction,
);

/**
 * One instruction through the registered venues first, then the general registry. A venue that
 * claims its program but returns `unknown` (an operation it does not word) keeps the raw action
 * and gets the same UNKNOWN_PROGRAM warning the general registry raises, so S10 and S11 both
 * ask for the acknowledgement.
 */
export function decodeWithVenues(ix: Ix, venues: readonly VenueDecoder[], context: DecodeContext): DecodeResult {
  for (const decode of venues) {
    const action = decode(ix);
    if (!action) continue;
    if (action.kind !== "unknown") return { actions: [action], flags: [] };
    return {
      actions: [action],
      flags: [{ code: "UNKNOWN_PROGRAM", severity: "danger", enforcement: "advisory", evidence: { programId: ix.programId, reason: "unsupportedOrMalformedInstruction" } }],
    };
  }
  return decodeInstructions([ix], context, WEB_DECODER_REGISTRY);
}
