/**
 * The signing engine of release builds: the settings' two endpoints, the Squads builders, the
 * decoders of every registered venue and the wording table, all on this device.
 */
import type { DecodedAction, OuterPrelude, RiskFlag, Rpc } from "@opensquadron/contracts";
import { decodeConfigTransaction, decodeInstructions, decompileStoredMessage } from "@opensquadron/decode";
import { SolanaRpc } from "@opensquadron/solana";
import { buildOuterPrelude as jupiterPrelude, decode as decodeJupiter } from "@opensquadron/venue-jupiter";
import { buildOuterPrelude as percolatorPrelude, decode as decodePercolator } from "@opensquadron/venue-percolator";
import { tokenMetadata } from "../../data/live/metadata.ts";
import { verifiedRpc } from "../../data/live/verified.ts";
import { createSignEngine } from "./engine.ts";
import type { PayloadDecoder, SignEngine, SigningRead } from "./engine.ts";

const VENUE_DECODERS = [decodeJupiter, decodePercolator];
const VENUE_PRELUDES = { jupiter: jupiterPrelude, percolator: percolatorPrelude } as const;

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
    let venue: DecodedAction | null = null;
    for (const d of VENUE_DECODERS) {
      venue = d(ix);
      if (venue) break;
    }
    if (venue) actions.push(venue);
    else {
      const r = decodeInstructions([ix], tokens);
      actions.push(...r.actions);
      flags.push(...r.flags);
    }
  }
  return { actions, flags };
};

/**
 * The outer prelude for an execute: what each venue named in the proposal's perp actions asks to
 * run first. The Squads builder and `verifyPrepared` hold it to the fixed prelude program list.
 */
export function livePrelude(rpc: Rpc): (read: SigningRead) => Promise<OuterPrelude | undefined> {
  return async (read) => {
    const venues = [...new Set(read.actions.flatMap((a) => ("venue" in a && (a.venue === "jupiter" || a.venue === "percolator") ? [a.venue] : [])))];
    const parts = await Promise.all(venues.map((v) => VENUE_PRELUDES[v]({ rpc, now: Date.now() }, { multisig: read.multisig, transactionIndex: read.index, actions: read.actions })));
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
