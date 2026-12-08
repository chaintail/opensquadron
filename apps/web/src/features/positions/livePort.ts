/**
 * Release builds: the close source on the device's own RPC pair (Settings, "the two endpoints the
 * signing path compares") and the connected wallet. No server builds, holds or signs anything here.
 *
 * Build: the multisig is read from both endpoints for the next index; the cached squadron list is
 * never the source of an index that is signed.
 *
 * Submit: the Squads builder prepares `vault_transaction_create`, `proposal_create` and
 * `proposal_approve` in one transaction. `verifyPrepared` checks it against the intent of the draft
 * on screen, the checked vault message is decoded again and must be the draft's close, and only
 * then does the wallet see the bytes. The wallet's answer must carry the same message and the fee
 * payer's signature; it is broadcast through the shared web broadcaster until confirmed, failed on
 * chain, or proven expired on both endpoints.
 */
import "./nodeGlobals.ts";
import type { Address, Ctx, PerpPosition, Rpc, SignIntent, SquadronSnapshot, VenueId } from "@opensquadron/contracts";
import { createSquadsWriteBuilders, squadronSnapshot } from "@opensquadron/squads";
import { SolanaRpc } from "@opensquadron/solana";
import { sha256Hex, verifyPrepared } from "@opensquadron/txcheck";
import { JUPITER_PROGRAM_ID, buildClose, decode } from "@opensquadron/venue-jupiter";
import { PHOENIX_ETERNAL_PROGRAM_ID, buildClose as phoenixBuildClose } from "@opensquadron/venue-phoenix";
import { phoenixWebDecode } from "../../app/venueAdapters.ts";
import { VersionedTransaction } from "@solana/web3.js";
import {
  BROADCAST_EXPIRED_MESSAGE,
  broadcastTransaction,
  bytesToBase64,
  createBroadcastPair,
  extractSignature,
} from "../../data/live/broadcast.ts";
import type { BroadcastPairClients, BroadcastResult } from "../../data/live/broadcast.ts";
import { compileVaultMessage } from "../hedge/engine/build.ts";
import { payerSigned, sameMessage } from "../sign/intent.ts";
import { buildCloseDraft, checkCarriedClose, checkDraftUnchanged, CloseError, closeFailure, CLOSE_FRACTION, CLOSE_SLIPPAGE_BPS } from "./close.ts";
import type { CloseDraft, ClosePort, ClosePortDeps, CloseSubmitOptions, CloseVenue, PendingClose } from "./close.ts";

const JUPITER: CloseVenue = { id: "jupiter", programId: JUPITER_PROGRAM_ID, buildClose, decode };
/** Phoenix closes with a reduce-only order on its Eternal program (proof/ven07.json, proof/gates/x1b.json). */
const PHOENIX: CloseVenue = { id: "phoenix", programId: PHOENIX_ETERNAL_PROGRAM_ID, buildClose: phoenixBuildClose, decode: phoenixWebDecode };
const CLOSE_VENUES: Partial<Record<VenueId, CloseVenue>> = { jupiter: JUPITER, phoenix: PHOENIX };

/** The close builder for a position's venue. */
export function closeVenueFor(venue: VenueId): CloseVenue {
  const v = CLOSE_VENUES[venue];
  if (!v) throw new CloseError({ kind: "error", message: "No close builder for this venue" });
  return v;
}

function rpcFor(deps: ClosePortDeps): Rpc {
  if (deps.rpc) return deps.rpc;
  if (!deps.pair.ok) throw new Error("Settings name no second endpoint");
  return new SolanaRpc([...deps.pair.pair]);
}

function broadcastPairFor(deps: ClosePortDeps): BroadcastPairClients | undefined {
  if (deps.broadcast) return deps.broadcast;
  if (!deps.rpc && deps.pair.ok) return createBroadcastPair(deps.pair.pair);
  return undefined;
}

/** The multisig as both endpoints hold it now: the next index and the time lock come from here. */
async function freshSquadron(rpc: Rpc, multisig: Address): Promise<SquadronSnapshot> {
  const read = await rpc.readVerified([multisig]);
  const [a, b] = read.read.endpoints;
  if (!read.read.match || !a || !b || a === b) throw new CloseError({ kind: "endpoints" });
  const info = read.accounts[0];
  if (!info || info.address !== multisig) throw new CloseError({ kind: "error", message: "The squadron account was not found on both endpoints." });
  return squadronSnapshot(info, []);
}

function handleBroadcastResult(
  result: BroadcastResult,
  draft: CloseDraft,
  signedB64: string,
  lastValidBlockHeight: number,
): { index: string } {
  switch (result.state) {
    case "confirmed":
      return { index: draft.env.transactionIndex };
    case "notSent":
      throw new CloseError({ kind: "error", message: result.message });
    case "failed":
      throw new CloseError({ kind: "error", message: `The transaction failed: ${result.err}` });
    case "expired":
      throw new CloseError({ kind: "error", message: BROADCAST_EXPIRED_MESSAGE });
    case "cancelled":
      throw new CloseError({ kind: "cancelled" });
    case "undecided":
      throw new CloseError({
        kind: "undecided",
        pending: { draft, signedB64, signature: result.signature, lastValidBlockHeight },
        message: result.message,
      });
  }
}

/** Keeps watching an already-signed undecided close transaction without re-signing. */
export async function watchPendingClose(
  deps: ClosePortDeps,
  pending: PendingClose,
  signal?: AbortSignal,
): Promise<{ index: string }> {
  const rpc = rpcFor(deps);
  const broadcastPair = broadcastPairFor(deps);
  const result = await broadcastTransaction({
    rpc,
    ...(broadcastPair ? { endpoints: broadcastPair.endpoints, checkBlockhashExpiry: broadcastPair.checkBlockhashExpiry } : {}),
    ...deps.broadcastOptions,
    signed: pending.signedB64,
    signature: pending.signature,
    lastValidBlockHeight: pending.lastValidBlockHeight,
    resumeOnly: true,
    ...(signal ? { signal } : {}),
  });
  return handleBroadcastResult(result, pending.draft, pending.signedB64, pending.lastValidBlockHeight);
}

/** Builds, checks, signs and broadcasts one close. Exported for tests; the screen uses `createClosePort`. */
export async function submitClose(
  deps: ClosePortDeps,
  draft: CloseDraft,
  creator: Address,
  options: CloseSubmitOptions = {},
): Promise<{ index: string }> {
  const sign = deps.signTransaction;
  if (!sign) throw new Error("No wallet to sign with");
  const rpc = rpcFor(deps);
  const broadcastPair = broadcastPairFor(deps);
  const ctx: Ctx = { rpc, now: Date.now() };
  const venue = closeVenueFor(draft.position.venue);
  // The intent comes from the draft on screen, never from the prepared transaction.
  const intent: SignIntent = {
    action: "vault.createAndApprove",
    multisig: draft.env.multisig,
    vaultIndex: draft.env.vaultIndex,
    transactionIndex: draft.env.transactionIndex,
    payloadHash: sha256Hex(compileVaultMessage(draft.plan, draft.env.vault)),
  };
  let checked: Uint8Array;
  let lastValidBlockHeight: number;
  try {
    // After an index collision the request address moves with the index; the rebuilt plan must
    // decode to the same close. The check below still refuses any index but the one shown.
    const builders = createSquadsWriteBuilders(rpc, async (env) => {
      const plan = await venue.buildClose(ctx, draft.position, CLOSE_FRACTION, CLOSE_SLIPPAGE_BPS, env);
      checkDraftUnchanged(plan, draft, venue);
      return plan;
    });
    const txs = await builders.createProposal({ multisig: draft.env.multisig, creator, plan: draft.plan, alsoApprove: true });
    const prepared = txs[0];
    if (txs.length !== 1 || !prepared) throw new CloseError({ kind: "error", message: "The close does not fit one transaction." });
    const result = verifyPrepared(prepared, creator, intent);
    if (!result.ok) throw new CloseError({ kind: "refused", message: result.refusal.message });
    const create = result.tx.squads.find((s) => s.name === "vault_transaction_create");
    const message = create?.decoded.name === "vault_transaction_create" ? create.decoded.args.transactionMessage : undefined;
    if (!message) throw new CloseError({ kind: "refused", message: "The checked bytes carry no vault message." });
    checkCarriedClose(message, draft, venue);
    checked = result.tx.bytes;
    lastValidBlockHeight = prepared.lastValidBlockHeight;
  } catch (e) {
    throw new CloseError(closeFailure(e));
  }
  const signed = (await sign(VersionedTransaction.deserialize(checked))).serialize();
  if (!sameMessage(checked, signed) || !payerSigned(signed)) {
    throw new CloseError({ kind: "refused", message: "The wallet changed the transaction message." });
  }
  const signedB64 = bytesToBase64(signed);
  const signature = extractSignature(signed);
  if (signature) {
    options.onSigned?.({ draft, signedB64, signature, lastValidBlockHeight });
  }
  const broadcastResult = await broadcastTransaction({
    rpc,
    ...(broadcastPair ? { endpoints: broadcastPair.endpoints, checkBlockhashExpiry: broadcastPair.checkBlockhashExpiry } : {}),
    ...deps.broadcastOptions,
    signed,
    ...(signature ? { signature } : {}),
    lastValidBlockHeight,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  return handleBroadcastResult(broadcastResult, draft, signedB64, lastValidBlockHeight);
}

export function createClosePort(deps: ClosePortDeps): ClosePort {
  return {
    venues: ["jupiter", "phoenix"],
    async build(position: PerpPosition, snapshot: SquadronSnapshot) {
      const rpc = rpcFor(deps);
      const ctx: Ctx = { rpc, now: Date.now() };
      try {
        const fresh = await freshSquadron(rpc, snapshot.multisig);
        const current = { ...snapshot, transactionIndex: fresh.transactionIndex, timeLockSec: fresh.timeLockSec };
        return await buildCloseDraft({ position, snapshot: current, ctx, venue: closeVenueFor(position.venue) });
      } catch (e) {
        throw new CloseError(closeFailure(e));
      }
    },
    submit: (draft, creator, options) => submitClose(deps, draft, creator, options),
    watchPending: (pending, signal) => watchPendingClose(deps, pending, signal),
  };
}
