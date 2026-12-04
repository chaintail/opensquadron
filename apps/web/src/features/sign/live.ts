/**
 * The signing engine of release builds: the settings' two endpoints, the Squads builders, the
 * decoders of every registered venue and the wording table, all on this device.
 */
import type { DecodedAction, Ix, OuterPrelude, PerpsVenue, RiskFlag, Rpc } from "@opensquadron/contracts";
import { decodeConfigTransaction, decompileStoredMessage } from "@opensquadron/decode";
import { SolanaRpc } from "@opensquadron/solana";
import { buildOuterPrelude as jupiterPrelude, decode as decodeJupiter } from "@opensquadron/venue-jupiter";
import { buildOuterPrelude as percolatorPrelude, decode as decodePercolator } from "@opensquadron/venue-percolator";
import { tokenMetadata } from "../../data/live/metadata.ts";
import { verifiedRpc } from "../../data/live/verified.ts";
import { decodeWithVenues } from "../../data/live/venueDecode.ts";
import type { VenueDecoder } from "../../data/live/venueDecode.ts";
import { createSignEngine } from "./engine.ts";
import type { PayloadDecoder, SignEngine, SigningRead } from "./engine.ts";

/** A venue as the signing engine uses it: its decoder, and the prelude it asks for before an execute. */
export interface SigningVenue {
  id: string;
  decode: VenueDecoder;
  prelude: PerpsVenue["buildOuterPrelude"];
}

const VENUES: readonly SigningVenue[] = [
  { id: "jupiter", decode: decodeJupiter, prelude: jupiterPrelude },
  { id: "percolator", decode: decodePercolator, prelude: percolatorPrelude },
];
const VENUE_DECODERS = VENUES.map((v) => v.decode);

/**
 * Decodes exactly the payload the intent hashes: the stored vault message, through its tables.
 * Token amounts are worded from mint decimals and token-account mints read from both endpoints,
 * so an unchecked token transfer decodes and a checked one is held to its mint's decimals.
 */
export const livePayloadDecoder: PayloadDecoder = async (tx, tables, context) => {
  if (tx.kind === "config") {
    // The same account bytes the payload hash covers, decoded by the config decoder.
    const r = decodeConfigTransaction(context.transaction, context.snapshot);
    return { actions: r.actions, flags: r.flags };
  }
  const instructions = decompileStoredMessage(tx.payload, { encoding: "compact", lookupTables: tables });
  const reads = verifiedRpc(context.rpc, new AbortController().signal);
  const tokens = await tokenMetadata(reads, instructions, context.minContextSlot);
  const actions: DecodedAction[] = [];
  const flags: RiskFlag[] = [];
  for (const ix of instructions) {
    const r = decodeWithVenues(ix, VENUE_DECODERS, tokens);
    actions.push(...r.actions);
    flags.push(...r.flags);
  }
  return { actions, flags };
};

/** The instruction an `unknown` action keeps raw, so a venue can say whether the program is its own. */
function rawIx(a: Extract<DecodedAction, { kind: "unknown" }>): Ix {
  const data = (a.dataHex.match(/../g) ?? []).map((h) => String.fromCharCode(parseInt(h, 16))).join("");
  return { programId: a.programId, keys: a.accounts.map((k) => ({ ...k })), dataB64: btoa(data) };
}

/**
 * The venues a proposal's actions belong to: the venue a perp action names, and the venue whose
 * decoder claims the program of an action it left raw (a Percolator matcher trade decodes to
 * `unknown`, yet its LP legs still need a refresh before the execute).
 */
export function venuesOf(actions: readonly DecodedAction[], venues: readonly SigningVenue[] = VENUES): SigningVenue[] {
  const ids = new Set<string>();
  for (const a of actions) {
    if ("venue" in a && typeof a.venue === "string") ids.add(a.venue);
    else if (a.kind === "unknown") {
      const ix = rawIx(a);
      for (const v of venues) if (v.decode(ix)) ids.add(v.id);
    }
  }
  return venues.filter((v) => ids.has(v.id));
}

/**
 * The outer prelude for an execute: what each venue the proposal's actions belong to asks to run
 * first. The Squads builder and `verifyPrepared` hold it to the fixed prelude program list.
 */
export function livePrelude(rpc: Rpc, venues: readonly SigningVenue[] = VENUES): (read: SigningRead) => Promise<OuterPrelude | undefined> {
  return async (read) => {
    const named = venuesOf(read.actions, venues);
    const parts = await Promise.all(named.map((v) => v.prelude({ rpc, now: Date.now() }, { multisig: read.multisig, transactionIndex: read.index, actions: read.actions })));
    const used = parts.filter((p) => p.instructions.length > 0);
    if (used.length === 0) return undefined;
    if (used.length > 1) throw new Error("Two venues ask for a step before this proposal runs; it cannot run in one transaction.");
    return used[0];
  };
}

export function createLiveEngine(pair: readonly [string, string]): SignEngine {
  const rpc = new SolanaRpc([pair[0], pair[1]]);
  // One reader per endpoint of the pair, for spending-limit discovery on config proposals.
  const readers = [new SolanaRpc([pair[0]]), new SolanaRpc([pair[1]])] as const;
  return createSignEngine({
    rpc,
    decode: livePayloadDecoder,
    readers,
    prelude: livePrelude(rpc),
    confirm: (signature, lastValidBlockHeight) => rpc.confirm(signature, { lastValidBlockHeight }),
  });
}
