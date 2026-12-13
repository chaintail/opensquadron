/** A close creates exactly one proposal. Read the trader again before the wallet and
 * after its reply. Only a verified fee-payer signature over the reviewed message can leave. */
import "./nodeGlobals.ts";
import type { Address, PerpPosition, Rpc, SignIntent, SquadronSnapshot, VenueId } from "@opensquadron/contracts";
import { createSquadsWriteBuilders } from "@opensquadron/squads";
import { SolanaRpc } from "@opensquadron/solana";
import { sha256Hex, verifyPrepared } from "@opensquadron/txcheck";
import { JUPITER_PROGRAM_ID, buildClose, decode } from "@opensquadron/venue-jupiter";
import { PHOENIX_ETERNAL_PROGRAM_ID, buildClose as phoenixBuildClose } from "@opensquadron/venue-phoenix";
import { phoenixWebDecode } from "../../app/venueAdapters.ts";
import { compare } from "@opensquadron/risk";
import {
  BROADCAST_EXPIRED_MESSAGE,
  broadcastTransaction,
  createBroadcastPair,
} from "../../data/live/broadcast.ts";
import type { BroadcastPairClients, BroadcastResult } from "../../data/live/broadcast.ts";
import { compileVaultMessage } from "../hedge/engine/build.ts";
import { verifyOutcome, verifyPerpNetwork } from "../hedge/engine/receipt.ts";
import { endpointPair } from "../../app/settings.ts";
import { authority, CHANGED, proposalIntent, REFUSED, releaseProposal, requireProposer, type Authority } from "../hedge/engine/guard.ts";
import { checkPosition, currentPosition, verifiedContext } from "./verifiedClose.ts";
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
  const pair = endpointPair(deps.settings);
  if (!pair.ok) throw new Error("Settings name no second endpoint");
  return new SolanaRpc([...pair.pair]);
}

function broadcastPairFor(deps: ClosePortDeps): BroadcastPairClients | undefined {
  if (deps.broadcast) return deps.broadcast;
  const pair = endpointPair(deps.settings);
  if (!deps.rpc && pair.ok) return createBroadcastPair(pair.pair);
  return undefined;
}

interface Proof {
  readonly state: Authority;
  readonly intent: SignIntent;
  readonly reviewedAt: number;
}
const proofs = new WeakMap<CloseDraft, Proof>();
const REVIEW_MS = 90_000;

function validatePlan(draft: CloseDraft, proof: Proof) {
  const { position, plan, env, close } = draft;
  if (plan.instructions.length !== 1 || plan.lookupTables.length || plan.ephemeralSigners !== 0 ||
      env.multisig !== proof.state.multisig || env.transactionIndex !== proof.state.index ||
      env.vault !== proof.state.vault || env.vaultIndex !== proof.state.vaultIndex ||
      !close.limitPrice || compare(close.limitPrice, "0") <= 0 ||
      (position.venue === "jupiter" && (close.sizeUsd !== undefined || close.sizeBase !== undefined)) ||
      (position.venue === "phoenix" && (!close.sizeBase || compare(close.sizeBase, position.sizeBase)))) throw new Error(CHANGED);
  const message = compileVaultMessage(plan, env.vault);
  if (sha256Hex(message) !== proof.intent.payloadHash) throw new Error(CHANGED);
  checkCarriedClose(message, draft, closeVenueFor(position.venue));
}

function handleBroadcastResult(
  result: BroadcastResult,
  pending: PendingClose,
): { index: string } {
  switch (result.state) {
    case "confirmed":
      return { index: pending.index };
    case "notSent":
      throw new CloseError({ kind: "error", definitive: true, message: result.message });
    case "failed":
      throw new CloseError({ kind: "error", definitive: true, message: "The proposal failed on chain. Review the current position." });
    case "expired":
      throw new CloseError({ kind: "error", definitive: true, message: BROADCAST_EXPIRED_MESSAGE });
    case "cancelled":
      throw new CloseError({ kind: "cancelled" });
    case "undecided":
      throw new CloseError({
        kind: "undecided",
        pending,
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
  const session = { settings: deps.settings, signal };
  await verifyPerpNetwork(session);
  const rpc = rpcFor(deps);
  const broadcastPair = broadcastPairFor(deps);
  const result = await broadcastTransaction({
    rpc,
    ...(broadcastPair ? { endpoints: broadcastPair.endpoints, checkBlockhashExpiry: broadcastPair.checkBlockhashExpiry } : {}),
    ...deps.broadcastOptions,
    signed: "",
    signature: pending.signature,
    lastValidBlockHeight: pending.lastValidBlockHeight,
    resumeOnly: true,
    ...(signal ? { signal } : {}),
  });
  await verifyOutcome(session, result, pending.signature, true);
  return handleBroadcastResult(result, pending);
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
  const venue = closeVenueFor(draft.position.venue);
  const proof = proofs.get(draft);
  if (!proof) throw new CloseError({ kind: "refused", message: CHANGED });
  const { state, intent } = proof;
  const now = deps.now ?? Date.now;
  const current = () => now() >= proof.reviewedAt && now() - proof.reviewedAt < REVIEW_MS && (options.current?.() ?? true);
  let signed: Uint8Array, signature: string, lastValidBlockHeight: number;
  try {
    requireProposer(state, creator);
    validatePlan(draft, proof);
    const rebuild = async (env: CloseDraft["env"]) => {
      const ctx = verifiedContext(rpc, state, now(), options.signal);
      const position = await currentPosition(ctx, draft.position, state, draft.maxSlippageBps);
      if (options.acceptsPosition && !options.acceptsPosition(position)) throw new Error(CHANGED);
      checkPosition(draft.position, position, draft.close.limitPrice!, draft.maxSlippageBps);
      const plan = await venue.buildClose(ctx, draft.position, CLOSE_FRACTION, draft.maxSlippageBps, env);
      checkDraftUnchanged(plan, draft, venue);
      return plan;
    };
    const builders = createSquadsWriteBuilders(rpc, rebuild);
    const txs = await builders.createProposal({ multisig: state.multisig, creator, plan: draft.plan, alsoApprove: false });
    const prepared = txs[0];
    if (txs.length !== 1 || !prepared) throw new CloseError({ kind: "error", message: "The close does not fit one transaction." });
    const result = verifyPrepared(prepared, creator, intent);
    if (!result.ok) throw new CloseError({ kind: "refused", message: result.refusal.message });
    const create = result.tx.squads.find(s => s.name === "vault_transaction_create");
    const message = create?.decoded.name === "vault_transaction_create" ? create.decoded.args.transactionMessage : undefined;
    if (!message) throw new CloseError({ kind: "refused", message: "The checked bytes carry no vault message." });
    checkCarriedClose(message, draft, venue);
    lastValidBlockHeight = prepared.lastValidBlockHeight;
    ({ signed, signature } = await releaseProposal({
      rpc, read: state, creator, prepared, intent, sign, current, signal: options.signal, broadcast: broadcastPair,
      reviewedWireHash: sha256Hex(result.tx.bytes), reviewedHeight: lastValidBlockHeight,
      verifyPlan: async () => {
        validatePlan(draft, proof);
        const plan = await rebuild(draft.env);
        if (sha256Hex(compileVaultMessage(plan, state.vault)) !== intent.payloadHash) throw new Error(CHANGED);
      },
    }));
  } catch (e) {
    if (e instanceof Error && (e.message === CHANGED || e.message === REFUSED)) throw new CloseError({ kind: "refused", message: e.message });
    throw new CloseError(closeFailure(e));
  }
  const session = { settings: deps.settings, signal: options.signal, current: options.current };
  await verifyPerpNetwork({ ...session, current });
  const pending = { index: draft.env.transactionIndex, signature, lastValidBlockHeight };
  options.onSigned?.(pending);
  const broadcastResult = await broadcastTransaction({
    rpc,
    ...(broadcastPair ? { endpoints: broadcastPair.endpoints, checkBlockhashExpiry: broadcastPair.checkBlockhashExpiry } : {}),
    ...deps.broadcastOptions,
    signed,
    signature,
    lastValidBlockHeight,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  await verifyOutcome(session, broadcastResult, signature, false);
  return handleBroadcastResult(broadcastResult, pending);
}

export function createClosePort(deps: ClosePortDeps): ClosePort {
  return {
    venues: ["jupiter", "phoenix"],
    source: {
      rpc: () => rpcFor(deps),
      ...((deps.broadcast || (!deps.rpc && endpointPair(deps.settings).ok)) ? { broadcastPair: () => broadcastPairFor(deps)! } : {}),
    },
    async build(position: PerpPosition, snapshot: SquadronSnapshot, maxSlippageBps = CLOSE_SLIPPAGE_BPS) {
      const rpc = rpcFor(deps);
      const now = (deps.now ?? Date.now)();
      try {
        const vault = snapshot.vaults.find(v => v.address === position.owner);
        if (!vault) throw new Error(CHANGED);
        const state = await authority(rpc, snapshot.multisig, vault.index);
        const ctx = verifiedContext(rpc, state, now);
        const fresh = await currentPosition(ctx, position, state, maxSlippageBps);
        const current = { ...snapshot, transactionIndex: (BigInt(state.index) - 1n).toString(), timeLockSec: state.timeLockSec };
        const draft = await buildCloseDraft({ maxSlippageBps, position: fresh, snapshot: current, ctx, venue: closeVenueFor(fresh.venue) });
        const intent = proposalIntent(state, compileVaultMessage(draft.plan, state.vault));
        const proof = { state, intent, reviewedAt: now };
        validatePlan(draft, proof);
        Object.freeze(draft.env);
        Object.freeze(draft.close);
        proofs.set(draft, proof);
        return Object.freeze(draft);
      } catch (e) {
        throw new CloseError(closeFailure(e));
      }
    },
    submit: (draft, creator, options) => submitClose(deps, draft, creator, options),
    watchPending: (pending, signal) => watchPendingClose(deps, pending, signal),
  };
}
