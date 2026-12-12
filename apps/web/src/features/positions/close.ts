/**
 * Close: writes a `perp.close` proposal for one position.
 *
 * 1. The venue adapter builds the vault's inner plan from accounts the device read from two
 *    endpoints and compared (the adapter calls `readVerified`).
 * 2. The plan's instructions are decoded again here, by the decode registry with the venue's
 *    decoder, independently of what the builder says its plan does. Anything other than exactly one
 *    `perp.close` on this position stops the close.
 * 3. Submitting hands the plan to the Squads proposal builder, checks the built bytes with
 *    `verifyPrepared` against an intent made from the draft on screen (multisig, vault, the index
 *    read from both endpoints when the draft was built, the hash of the vault message compiled here
 *    from the draft's plan), decodes the checked bytes again, and only then asks the wallet. What the
 *    wallet returns must carry the same message and the fee payer's signature.
 *
 * No server is in this path; the RPC is the device's own pair. A refusal is always shown.
 */
import type { Address, BuildEnv, Ctx, DecodedAction, InnerPlan, Ix, PerpPosition, PerpsVenue, Rpc, Sig, SquadronSnapshot, VenueId } from "@opensquadron/contracts";
import { createDecoderRegistry, decodeInstructions, decompileStoredMessage, describe } from "@opensquadron/decode";
import { compare, multiply } from "@opensquadron/risk";
import { transactionPda } from "@opensquadron/squads";
import type { VersionedTransaction } from "@solana/web3.js";
import type { BroadcastPairClients, BroadcasterConfig } from "../../data/live/broadcast.ts";
import { checkCloseActions } from "./model.ts";

/** Upper bound on the close price move the request accepts: 1%. */
export const CLOSE_SLIPPAGE_BPS = 100;
export function checkCloseSlippage(value: number) {
  if (!Number.isSafeInteger(value) || value < 0 || value > CLOSE_SLIPPAGE_BPS) {
    throw new Error("Close slippage must be between 0 and 100 basis points.");
  }
}
/** A whole close; partial closes are P1. */
export const CLOSE_FRACTION = "1";

export interface CloseVenue {
  id: VenueId;
  programId: Address;
  buildClose: PerpsVenue["buildClose"];
  decode: PerpsVenue["decode"];
}

export interface CloseDraft {
  readonly maxSlippageBps: number;
  position: PerpPosition;
  env: BuildEnv;
  plan: InnerPlan;
  /** Decoded here from the plan's instructions, not copied from the plan. */
  actions: DecodedAction[];
  close: DecodedAction & { kind: "perp.close" };
  /** The close in the wording table's words: title and lines. */
  words: { title: string; lines: string[] };
}

export function closeEnv(snapshot: Pick<SquadronSnapshot, "multisig" | "vaults" | "transactionIndex" | "timeLockSec">, p: PerpPosition): BuildEnv {
  const vault = snapshot.vaults.find((v) => v.address === p.owner);
  if (!vault) throw new Error("The position's owner is not a vault of this squadron");
  const transactionIndex = (BigInt(snapshot.transactionIndex) + 1n).toString();
  return {
    multisig: snapshot.multisig,
    vault: vault.address,
    vaultIndex: vault.index,
    transactionIndex,
    transactionPda: transactionPda(snapshot.multisig, transactionIndex),
    ephemeralSigners: [],
    timeLockSec: snapshot.timeLockSec,
  };
}

/**
 * The venue's decoder first for its own program, then the base registry. The base registry already
 * has a decoder for some venue programs (Phoenix); the venue's own one reads a stored vault message,
 * where the vault is the writable fee payer.
 */
function decodeWithVenue(instructions: readonly Ix[], venue: Pick<CloseVenue, "programId" | "decode">): DecodedAction[] {
  const registry = createDecoderRegistry();
  return instructions.flatMap((ix) => {
    const action = ix.programId === venue.programId ? venue.decode(ix) : null;
    return action ? [action] : decodeInstructions([ix], {}, registry).actions;
  });
}

/** Decodes a plan's instructions with the base registry plus the venue's decoder. */
export function decodePlan(plan: Pick<InnerPlan, "instructions">, venue: Pick<CloseVenue, "programId" | "decode">): DecodedAction[] {
  return decodeWithVenue(plan.instructions, venue);
}

/** An already-signed close proposal held until confirmed, failed, or proven expired on both endpoints. */
export interface PendingClose {
  readonly draft: CloseDraft;
  readonly signedB64: string;
  readonly signature: Sig;
  readonly lastValidBlockHeight: number;
}

/** Why a close stopped, as the sheet shows it. Endpoints and refusals are Stops; nothing is signed. */
export type CloseFailure =
  | { kind: "endpoints" }
  | { kind: "refused"; message: string }
  | { kind: "undecided"; pending: PendingClose; message: string }
  | { kind: "cancelled" }
  | { kind: "error"; message: string; definitive?: boolean };

export class CloseError extends Error {
  readonly failure: CloseFailure;
  constructor(failure: CloseFailure) {
    super(
      failure.kind === "endpoints" ? "Endpoints disagree. Nothing to sign."
      : failure.kind === "cancelled" ? "Cancelled"
      : failure.message,
    );
    this.name = "CloseError";
    this.failure = failure;
  }
}

/** Any failure as a `CloseFailure`. A two-endpoint disagreement anywhere on the way is a Stop. */
export function closeFailure(e: unknown): CloseFailure {
  if (e instanceof CloseError) return e.failure;
  const text = e instanceof Error ? e.message : String(e);
  if ((e instanceof Error && e.name === "SigningReadError") || /two independent endpoints must agree|endpoints did not match|endpoints disagree/i.test(text)) {
    return { kind: "endpoints" };
  }
  return { kind: "error", message: text };
}

/** The close the checked bytes carry: their stored vault message decoded again, which must be the draft's close. */
export function checkCarriedClose(message: Uint8Array, draft: CloseDraft, venue: Pick<CloseVenue, "programId" | "decode">): void {
  let close: DecodedAction & { kind: "perp.close" };
  try {
    close = checkCloseActions(decodeWithVenue(decompileStoredMessage(message, { encoding: "compact" }), venue), draft.position);
  } catch (e) {
    throw new CloseError({ kind: "refused", message: e instanceof Error ? e.message : String(e) });
  }
  const a = draft.close;
  if (close.limitPrice !== a.limitPrice || close.sizeUsd !== a.sizeUsd || close.sizeBase !== a.sizeBase) {
    throw new CloseError({ kind: "refused", message: "The built close differs from the one shown." });
  }
}

export async function buildCloseDraft(input: { position: PerpPosition; snapshot: SquadronSnapshot; venue: CloseVenue; ctx: Ctx; env?: BuildEnv; maxSlippageBps?: number }): Promise<CloseDraft> {
  const { position, venue, ctx } = input;
  if (position.venue !== venue.id) throw new Error("No close builder for this venue");
  const env = input.env ?? closeEnv(input.snapshot, position);
  const maxSlippageBps = input.maxSlippageBps ?? CLOSE_SLIPPAGE_BPS;
  checkCloseSlippage(maxSlippageBps);
  const plan = await venue.buildClose(ctx, position, CLOSE_FRACTION, maxSlippageBps, env);
  if (plan.vaultIndex !== env.vaultIndex) throw new Error("Close runs as another vault");
  const actions = decodePlan(plan, venue);
  const close = checkCloseActions(actions, position);
  const short = position.side === "short";
  if (!close.limitPrice || compare(close.limitPrice, "0") <= 0 ||
      compare(multiply(close.limitPrice, "10000"), multiply(position.markPrice, String(10000 + (short ? 1 : -1) * maxSlippageBps))) * (short ? 1 : -1) > 0) {
    throw new Error("The proposed limit price exceeds the reviewed slippage. Refresh before closing.");
  }
  const d = describe(close);
  return { maxSlippageBps, position, env, plan, actions, close, words: { title: d.title, lines: [...d.lines] } };
}

/**
 * A plan rebuilt after an index collision may differ only where the index enters (the request
 * address and counter); it must still decode to the same close of the same position at the same limit.
 */
export function checkDraftUnchanged(plan: InnerPlan, draft: CloseDraft, venue: Pick<CloseVenue, "programId" | "decode">): void {
  const close = checkCloseActions(decodePlan(plan, venue), draft.position);
  const a = draft.close;
  if (close.limitPrice !== a.limitPrice || close.sizeUsd !== a.sizeUsd || close.sizeBase !== a.sizeBase || plan.vaultIndex !== draft.plan.vaultIndex) {
    throw new Error("The rebuilt close differs from the one shown");
  }
}

export interface CloseSubmitOptions {
  /** For a linked draft, each fresh venue read must still match its full USD close. */
  readonly acceptsPosition?: (current: PerpPosition) => boolean;
  /** True while the exact sheet, connection and wallet that opened it remain active. */
  readonly current?: () => boolean;
  /** Cancellation signal when the Close sheet closes or unmounts. */
  readonly signal?: AbortSignal;
  /** Called immediately after the wallet returns verified signed bytes, before broadcast completes. */
  readonly onSigned?: (pending: PendingClose) => void;
}

/** What the screen needs from a close source: the venues it can build at, build, and submit. */
export interface ClosePort {
  venues: readonly VenueId[];
  /** Read-only signature status recovery, even after leaving the screen. */
  source?: import("../hedge/engine/receipt.ts").ReceiptSource;
  build(position: PerpPosition, snapshot: SquadronSnapshot, maxSlippageBps?: number): Promise<CloseDraft>;
  /** Creates one proposal. Approval and execution are separate actions. */
  submit(draft: CloseDraft, creator: Address, options?: CloseSubmitOptions): Promise<{ index: string }>;
  /** Keeps watching an already-signed undecided close without re-signing or sending a second proposal. */
  watchPending?(pending: PendingClose, signal?: AbortSignal): Promise<{ index: string }>;
}

export interface ClosePortDeps {
  /** The two endpoints the signing path compares, from settings. */
  pair: { ok: true; pair: readonly [string, string] } | { ok: false };
  /** Fixed for pinned local recordings only. Release builds use the current clock. */
  now?: () => number;
  /** The device's two-endpoint client; built from `pair` when absent. */
  rpc?: Rpc;
  /** Optional two-endpoint broadcaster pair; built from `pair` when absent. */
  broadcast?: BroadcastPairClients;
  /** Optional broadcaster timing overrides (used by tests). */
  broadcastOptions?: Pick<BroadcasterConfig, "resendIntervalMs" | "pollIntervalMs" | "expiryPollIntervalMs" | "confirmTimeoutMs" | "now" | "sleep">;
  /** The connected wallet's signer; absent when nothing can sign. */
  signTransaction?: ((tx: VersionedTransaction) => Promise<VersionedTransaction>) | undefined;
}
