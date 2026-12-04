/**
 * The signing engine of release builds: the settings' two endpoints, the Squads builders, the
 * decoders of every registered venue and the wording table, all on this device.
 */
import type { AccountInfo, Address, DecodedAction, ReadOptions, RiskFlag, Rpc, VerifiedRead } from "@opensquadron/contracts";
import { decodeConfigTransaction, decodeInstructions, decompileStoredMessage } from "@opensquadron/decode";
import { SolanaRpc } from "@opensquadron/solana";
import { decode as decodeJupiter } from "@opensquadron/venue-jupiter";
import { decode as decodePercolator } from "@opensquadron/venue-percolator";
import { createSignEngine } from "./engine.ts";
import type { PayloadDecoder, SignEngine } from "./engine.ts";

const VENUE_DECODERS = [decodeJupiter, decodePercolator];

/** Decodes exactly the payload the intent hashes: the stored vault message, through its tables. */
export const livePayloadDecoder: PayloadDecoder = (tx, tables, context) => {
  if (tx.kind === "config") {
    // The same account bytes the payload hash covers, decoded by the config decoder.
    const r = decodeConfigTransaction(context.transaction, context.snapshot);
    return { actions: r.actions, flags: r.flags };
  }
  const instructions = decompileStoredMessage(tx.payload, { encoding: "compact", lookupTables: tables });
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
      const r = decodeInstructions([ix]);
      actions.push(...r.actions);
      flags.push(...r.flags);
    }
  }
  return { actions, flags };
};

/**
 * `readVerified` with no accounts has nothing to compare; the Squads builders ask for it when a
 * message names no lookup table. Answer it here without a network call; every other read goes to
 * both endpoints unchanged.
 */
function emptyReadsAgree(rpc: SolanaRpc, pair: readonly [string, string]): Rpc {
  return new Proxy(rpc, {
    get(target, prop, receiver) {
      if (prop === "readVerified") {
        return async (addresses: Address[], o?: ReadOptions): Promise<{ accounts: (AccountInfo | null)[]; read: VerifiedRead }> => {
          if (addresses.length === 0) return { accounts: [], read: { match: true, endpoints: [pair[0], pair[1]], accounts: [] } };
          return target.readVerified(addresses, o);
        };
      }
      const value = Reflect.get(target, prop, receiver) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  }) as Rpc;
}

export function createLiveEngine(pair: readonly [string, string]): SignEngine {
  const rpc = new SolanaRpc([pair[0], pair[1]]);
  return createSignEngine({
    rpc: emptyReadsAgree(rpc, pair),
    decode: livePayloadDecoder,
    confirm: (signature, lastValidBlockHeight) => rpc.confirm(signature, { lastValidBlockHeight }),
  });
}
