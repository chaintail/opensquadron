/**
 * The signing engine of release builds: the settings' two endpoints, the Squads builders, the
 * decoders of every registered venue and the wording table, all on this device.
 */
import type { DecodedAction, Ix, OuterPrelude, PerpsVenue, RiskFlag, Rpc } from "@opensquadron/contracts";
import { decodeConfigTransaction, decompileStoredMessage } from "@opensquadron/decode";
import { SolanaRpc } from "@opensquadron/solana";
import { buildOuterPrelude as jupiterPrelude, decode as decodeJupiter } from "@opensquadron/venue-jupiter";
import { buildOuterPrelude as percolatorPrelude, decode as decodePercolator } from "@opensquadron/venue-percolator";
import { buildOuterPrelude as phoenixPrelude } from "@opensquadron/venue-phoenix";
import { phoenixWebDecode } from "../../app/venueAdapters.ts";
import { decodeStoredSwap, isJupiterSwap, swapPrelude } from "./swap.ts";
import { blockedPayments, readTokenPayments } from "./tokenPayments.ts";
import { createBroadcastPair } from "../../data/live/broadcast.ts";
import { tokenMetadata } from "../../data/live/metadata.ts";
import { verifiedRpc } from "../../data/live/verified.ts";
import { decodeWithVenues } from "../../data/live/venueDecode.ts";
import type { VenueDecoder } from "../../data/live/venueDecode.ts";
import {
  createSignEngine,
  DEFAULT_CONFIRM_TIMEOUT_MS,
  DEFAULT_RESEND_INTERVAL_MS,
  LIVE_EXPIRY_POLL_INTERVAL_MS,
  LIVE_POLL_INTERVAL_MS,
  LIVE_SEND_POLL_RPC_TIMEOUT_MS,
} from "./engine.ts";
import type { PayloadDecoder, SignEngine, SigningRead } from "./engine.ts";

/** A venue as the signing engine uses it: its decoder, and the prelude it asks for before an execute. */
export interface SigningVenue {
  id: string;
  decode: VenueDecoder;
  prelude: PerpsVenue["buildOuterPrelude"];
}

/**
 * Phoenix decodes through its own programs only (Eternal and Ember), so token instructions keep the
 * general registry's words and flags. Its prelude is empty.
 */
export const SIGNING_VENUES: readonly SigningVenue[] = [
  { id: "jupiter", decode: decodeJupiter, prelude: jupiterPrelude },
  { id: "percolator", decode: decodePercolator, prelude: percolatorPrelude },
  { id: "phoenix", decode: phoenixWebDecode, prelude: phoenixPrelude },
];
const VENUES = SIGNING_VENUES;
const VENUE_DECODERS = VENUES.map((v) => v.decode);

/**
 * Rewrites spending-limit-dependent config actions when the squadron's spending-limit baseline
 * could not be enumerated from both endpoints: shows "Effect unknown" (never an invented empty
 * baseline or "No change") and emits UNKNOWN_PROGRAM so approve and execute are hard-blocked.
 */
function withUnverifiedSpendingLimits(r: ReturnType<typeof decodeConfigTransaction>): { actions: DecodedAction[]; flags: RiskFlag[] } {
  let dependsOnLimits = false;
  const actions: DecodedAction[] = r.actions.map((action, i) => {
    const configAction = r.configActions[i];
    if (!configAction || action.kind !== "config") return action;
    switch (configAction.op) {
      case "removeSpendingLimit":
        dependsOnLimits = true;
        return {
          kind: "config",
          op: "removeSpendingLimit",
          before: "Spending limits unknown",
          after: `Effect unknown: spending limits could not be read from both endpoints (${configAction.spendingLimit})`,
        };
      case "removeMember":
        dependsOnLimits = true;
        if (action.after.startsWith("No change:")) return action;
        return {
          ...action,
          after: `${action.after}; effect unknown for spending limits (retained spending rights could not be checked)`,
        };
      case "addSpendingLimit": {
        dependsOnLimits = true;
        const detail = action.after.replace(/^\d+\s+spending limits?;\s*/i, "");
        return {
          kind: "config",
          op: "addSpendingLimit",
          before: "Spending limits unknown",
          after: detail
            ? `Effect unknown: existing spending limits could not be read (${detail})`
            : "Effect unknown: existing spending limits could not be read",
        };
      }
      default:
        return action;
    }
  });
  const flags: RiskFlag[] = [...r.flags];
  if (dependsOnLimits) {
    flags.push({
      code: "UNKNOWN_PROGRAM",
      severity: "danger",
      enforcement: "advisory",
      evidence: { reason: "Spending limits could not be read from both endpoints" },
    });
  }
  return { actions, flags };
}

/**
 * Decodes exactly the payload the intent hashes: the stored vault message, through its tables.
 * Token amounts are worded from mint decimals and token-account mints read from both endpoints,
 * so an unchecked token transfer decodes and a checked one is held to its mint's decimals.
 */
export const livePayloadDecoder: PayloadDecoder = async (tx, tables, context) => {
  if (tx.kind === "config") {
    // The same account bytes the payload hash covers, decoded by the config decoder.
    const r = decodeConfigTransaction(context.transaction, context.snapshot);
    const { actions, flags } = context.spendingLimitsVerified === true ? r : withUnverifiedSpendingLimits(r);
    return { actions, flags, configActions: r.configActions };
  }
  const instructions = decompileStoredMessage(tx.payload, { encoding: "compact", lookupTables: tables });
  if (instructions.some(isJupiterSwap)) return decodeStoredSwap(tx, tables, context, instructions);
  const reads = verifiedRpc(context.rpc, new AbortController().signal);
  try {
    const payments = await readTokenPayments(tx, instructions, context, reads);
    const tokens = await tokenMetadata(payments?.metadata ?? reads, instructions, context.minContextSlot);
    const actions: DecodedAction[] = [];
    const flags: RiskFlag[] = [];
    for (const ix of instructions) {
      const r = decodeWithVenues(ix, VENUE_DECODERS, tokens);
      payments?.bind(ix, r.actions, actions.length);
      actions.push(...r.actions);
      flags.push(...r.flags);
    }
    return { actions, flags, ...(payments && { tokenPayments: payments.review }) };
  } catch (error) {
    return blockedPayments(error, instructions);
  }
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
    if (read.swap) return swapPrelude();
    const named = venuesOf(read.actions, venues);
    const parts = await Promise.all(named.map((v) => v.prelude({ rpc, now: Date.now() }, { multisig: read.multisig, transactionIndex: read.index, actions: read.actions })));
    const used = parts.filter((p) => p.instructions.length > 0);
    if (used.length === 0) return undefined;
    if (used.length > 1) throw new Error("Two venues ask for a step before this proposal runs; it cannot run in one transaction.");
    return used[0];
  };
}

export interface LiveEngineOptions {
  fetch?: typeof fetch;
  resendIntervalMs?: number;
  pollIntervalMs?: number;
  expiryPollIntervalMs?: number;
  confirmTimeoutMs?: number;
  rpcTimeoutMs?: number;
}

export function createLiveEngine(pair: readonly [string, string], options: LiveEngineOptions = {}): SignEngine {
  const transportOpts = options.fetch ? { fetch: options.fetch } : {};
  const rpc = new SolanaRpc([pair[0], pair[1]], transportOpts);
  // One reader per endpoint of the pair, for spending-limit discovery and two-endpoint reads.
  const readers = [
    new SolanaRpc([pair[0]], transportOpts),
    new SolanaRpc([pair[1]], transportOpts),
  ] as const;
  const pollTimeoutMs = options.rpcTimeoutMs ?? LIVE_SEND_POLL_RPC_TIMEOUT_MS;
  // Single-attempt clients for the shared broadcaster: re-sends identical signed bytes on a bounded
  // interval to primary (and secondary when it accepts sendTransaction) and checks two-endpoint
  // status/expiry until decided.
  const broadcastPair = createBroadcastPair(pair, {
    ...(options.fetch ? { fetch: options.fetch } : {}),
    timeoutMs: pollTimeoutMs,
  });
  return createSignEngine({
    rpc,
    decode: livePayloadDecoder,
    readers,
    broadcastPair,
    prelude: livePrelude(rpc),
    confirmTimeoutMs: options.confirmTimeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS,
    pollIntervalMs: options.pollIntervalMs ?? LIVE_POLL_INTERVAL_MS,
    expiryPollIntervalMs: options.expiryPollIntervalMs ?? LIVE_EXPIRY_POLL_INTERVAL_MS,
    resendIntervalMs: options.resendIntervalMs ?? DEFAULT_RESEND_INTERVAL_MS,
  });
}
