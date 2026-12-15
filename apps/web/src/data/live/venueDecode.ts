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

/** Programs whose context-aware core decoders and risk flags must never be bypassed by context-free venue adapters. */
const CORE_AUTHORITATIVE_PROGRAMS = new Set<string>([
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
  "EUj4Jj8SY3MpkboazJWLeUMmZjCAwwaUhkAGXZQNfLnB",
]);

/**
 * One instruction through context-authoritative core decoders (Token/Token-2022/System/Percolator),
 * then registered venues, then the general registry. This ensures vault/portfolio context and
 * core risk flags (like TOKEN_DELEGATE_OR_CLOSE or closeRentRecipientNotVault) are never dropped
 * by context-free venue adapters.
 */
export function decodeWithVenues(ix: Ix, venues: readonly VenueDecoder[], context: DecodeContext): DecodeResult {
  if (CORE_AUTHORITATIVE_PROGRAMS.has(ix.programId)) {
    return decodeInstructions([ix], context, WEB_DECODER_REGISTRY);
  }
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
