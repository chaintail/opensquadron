/**
 * Builds the hedge proposal and checks it on this device before anything is signed.
 *
 * 1. Reads the multisig through `readVerified` (two endpoints, compared byte for byte) for the next index.
 * 2. The quote's venue (Jupiter Perps or Phoenix) turns it into the inner plan; its decoded action must be
 *    the planned open. A Phoenix open that first needs collateral becomes a deposit-only proposal: deposit
 *    and open together do not fit one create transaction, so the open is the next proposal.
 * 3. SQ-02's `createProposal` prepares `vault_transaction_create` and `proposal_create`. Approval is separate.
 * 4. `verifyPrepared` checks the bytes against a `SignIntent` built from what the planner showed: the
 *    multisig, vault 0, the index read in step 1 and the hash of the vault message this device compiled.
 * 5. The vault message inside the checked bytes is decoded again and must equal the planned open.
 * Only then does the hold unlock. Nothing here signs or sends; `submit` does, after the hold.
 */
// Squads, its SDK and the venue builders use the Buffer API in their browser paths.
import "../../../data/live/runtime.ts";
import { PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import type { Address, BuildEnv, DecodedAction, InnerPlan, PerpQuote, PerpsVenue, PreparedTx, Rpc, SquadronSnapshot } from "@opensquadron/contracts";
import { compare, multiply } from "@opensquadron/risk";
import { createSquadsWriteBuilders } from "@opensquadron/squads";
import { encodeVaultMessage, sha256Hex, transactionPda, verifyPrepared } from "@opensquadron/txcheck";
import type { CheckedTx, SignIntent, TxRefusal } from "@opensquadron/txcheck";
import { createDecoderRegistry, decodeInstructions, decompileStoredMessage, describe } from "@opensquadron/decode";
import type { Description } from "@opensquadron/decode";
import {
  BROADCAST_EXPIRED_MESSAGE,
  broadcastTransaction,
  bytesToBase64,
} from "../../../data/live/broadcast.ts";
import type { BroadcasterConfig, BroadcastPairClients, BroadcastResult } from "../../../data/live/broadcast.ts";
import { buildOpen as jupiterBuildOpen, decode as jupiterDecode, JUPITER_PROGRAM_ID } from "@opensquadron/venue-jupiter";
import { buildDeposit as phoenixBuildDeposit, buildOpen as phoenixBuildOpen, phoenixTraderAddress } from "@opensquadron/venue-phoenix";
import { phoenixWebDecode } from "../../../app/venueAdapters.ts";
import { errorMessage } from "../../../app/readError.ts";

import { authority, CHANGED, proposalIntent, releaseProposal, requireProposer } from "./guard.ts";
import { verifyHoldings } from "./holdings.ts";
import type { Authority } from "./guard.ts";

export const HEDGE_VAULT_INDEX = 0;
export const QUOTE_TTL = 60_000;

export function verifyQuote(quote: PerpQuote, now: number, latest: PerpQuote = quote): void {
  for (const item of [quote, latest]) {
    const r = item.request;
    if (!Number.isSafeInteger(item.observedAt) || now - item.observedAt >= QUOTE_TTL || item.observedAt > now) {
      throw new Error("The quote expired. Refresh the price and review again.");
    }
    if ((item.venue !== "phoenix" && item.venue !== "jupiter") || r.side !== "short" || r.symbol !== "SOL" ||
        !Number.isInteger(r.maxSlippageBps) || r.maxSlippageBps < 0 || r.maxSlippageBps > 100 ||
        compare(r.notionalUsd, "0") <= 0 || compare(r.collateralUsd, "0") <= 0 ||
        compare(item.limitPrice, "0") <= 0 || compare(item.expectedPrice, "0") <= 0 ||
        compare(item.sizeBase, "0") <= 0 || compare(item.feeUsd, "0") < 0) throw new Error(CHANGED);
  }
  const req = quote.request;
  if (quote.venue !== latest.venue || req.maxSlippageBps !== latest.request.maxSlippageBps ||
      compare(req.notionalUsd, latest.request.notionalUsd) || compare(req.collateralUsd, latest.request.collateralUsd) ||
      compare(latest.expectedPrice, quote.limitPrice) < 0 ||
      compare(multiply(latest.expectedPrice, "10000"), multiply(quote.expectedPrice, String(10000 + req.maxSlippageBps))) > 0 ||
      compare(latest.feeUsd, quote.feeUsd) > 0) {
    throw new Error("The price or fee changed outside the reviewed terms. Refresh the quote.");
  }
}

export interface Prepared {
  readonly creator: Address;
  readonly authority: Authority;
  readonly quote: PerpQuote;
  readonly wireHash: string;
  readonly height: number;
  readonly verifyPlan: (clock: () => number) => Promise<void>;
  index: string;
  prepared: PreparedTx;
  checked: CheckedTx;
  intent: SignIntent;
  plan: InnerPlan;
  /** `deposit`: the proposal moves the collateral to Phoenix; the open is the next proposal. */
  step: "open" | "deposit";
  /** The perp action decoded from the checked bytes: the open, or the deposit into the venue. */
  action: PerpOpen | PerpDeposit;
  /** Its words, from the shared wording table. */
  description: Description;
}

type PerpOpen = DecodedAction & { kind: "perp.open" };
type PerpDeposit = Extract<DecodedAction, { kind: "perp.collateral" }>;

export type PrepareFailure =
  | { kind: "endpoints"; message: string }
  | { kind: "refused"; refusal: TxRefusal }
  | { kind: "mismatch"; message: string }
  | { kind: "error"; message: string };

export class PrepareError extends Error {
  readonly failure: PrepareFailure;
  constructor(failure: PrepareFailure) {
    super(failure.kind === "refused" ? failure.refusal.message : failure.message);
    this.name = "PrepareError";
    this.failure = failure;
  }
}

function fromBase64(text: string): Uint8Array {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** The compact vault message `vault_transaction_create` carries, compiled here from the plan. */
export function compileVaultMessage(plan: InnerPlan, vault: Address): Uint8Array {
  if (plan.lookupTables.length > 0) throw new PrepareError({ kind: "error", message: "lookup tables are not used by this proposal" });
  const instructions = plan.instructions.map((ix) => new TransactionInstruction({
    programId: new PublicKey(ix.programId),
    keys: ix.keys.map((k) => ({ pubkey: new PublicKey(k.pubkey), isSigner: k.isSigner, isWritable: k.isWritable })),
    data: fromBase64(ix.dataB64) as never,
  }));
  const m = new TransactionMessage({ payerKey: new PublicKey(vault), recentBlockhash: PublicKey.default.toBase58(), instructions }).compileToV0Message();
  const n = m.header.numRequiredSignatures;
  return encodeVaultMessage({
    numSigners: n,
    numWritableSigners: n - m.header.numReadonlySignedAccounts,
    numWritableNonSigners: m.staticAccountKeys.length - n - m.header.numReadonlyUnsignedAccounts,
    accountKeys: m.staticAccountKeys.map((k) => k.toBase58()),
    instructions: m.compiledInstructions.map((ix) => ({ programIdIndex: ix.programIdIndex, accountIndexes: [...ix.accountKeyIndexes], data: Uint8Array.from(ix.data) })),
    addressTableLookups: [],
  });
}

/**
 * Decodes a compact vault message with the Jupiter and Phoenix decoders registered. Phoenix's own
 * decoder is needed: in a stored vault message the vault is the fee payer, so it is writable, and the
 * general registry's Phoenix decoder only reads an order whose trader key is read-only.
 */
export function decodeVaultMessage(bytes: Uint8Array): DecodedAction[] {
  const registry = createDecoderRegistry().register(JUPITER_PROGRAM_ID, (ix) => {
    const action = jupiterDecode(ix);
    return action ? { actions: [action], flags: [] } : null;
  });
  return decompileStoredMessage(bytes, { encoding: "compact" }).flatMap((ix) => {
    const phoenix = phoenixWebDecode(ix);
    return phoenix ? [phoenix] : decodeInstructions([ix], {}, registry).actions;
  });
}

/** The open the quote asks for, as the decoder must read it back. */
export function matchesQuote(action: DecodedAction | undefined, quote: PerpQuote): action is PerpOpen {
  if (!action || action.kind !== "perp.open") return false;
  const r = quote.request;
  if (action.venue !== quote.venue || action.market !== r.symbol || action.side !== r.side) return false;
  if (compare(action.limitPrice, quote.limitPrice) !== 0) return false;
  // A Phoenix order carries its size in base lots and no collateral; the deposit is its own step.
  if (quote.venue === "phoenix") return action.sizeBase !== undefined && compare(action.sizeBase, quote.sizeBase) === 0;
  return action.sizeUsd !== undefined && compare(action.sizeUsd, r.notionalUsd) === 0 &&
    action.collateral !== undefined && compare(action.collateral.amount, r.collateralUsd) === 0;
}

/**
 * A Phoenix deposit of `amount` USDC for the vault, as the decoder must read it back: the vault's
 * Phoenix-token account created if missing, the Ember conversion and the Eternal deposit of the same
 * amount to the vault's trader account, and nothing else.
 */
export function matchesDeposit(actions: readonly DecodedAction[], amount: string, vault: Address): boolean {
  if (actions.length !== 3 || actions[0]?.kind !== "token.account.create") return false;
  const trader = phoenixTraderAddress(vault, 0, 0);
  return actions.slice(1).every((a) => a.kind === "perp.collateral" && a.venue === "phoenix" && a.direction === "deposit" &&
    a.account === trader && compare(a.amount, amount) === 0);
}

/** The collateral a Phoenix open plan deposits first, or null when it is the order alone. */
function phoenixShortfall(plan: InnerPlan): string | null {
  const deposit = plan.actions.find((a): a is PerpDeposit => a.kind === "perp.collateral" && a.direction === "deposit");
  return deposit ? deposit.amount : null;
}

function isEndpointError(e: unknown): boolean {
  return e instanceof Error && (e.name === "SigningReadError" || /mismatch|two independent endpoints/i.test(e.message));
}

export interface PrepareInput {
  rpc: Rpc;
  now: number;
  snapshot: SquadronSnapshot;
  quote: PerpQuote;
  creator: Address;
  buildOpen?: PerpsVenue["buildOpen"];
  refreshQuote?: () => Promise<PerpQuote>;
  heldSol?: string;
  ratioPct?: number;
}

export async function prepareHedgeProposal(input: PrepareInput): Promise<Prepared> {
  const { rpc, snapshot, creator } = input;
  const quote = Object.freeze({ ...input.quote, request: Object.freeze({ ...input.quote.request }), warnings: [...input.quote.warnings] });
  const phoenix = quote.venue === "phoenix";
  const buildOpen = input.buildOpen ?? (phoenix ? phoenixBuildOpen : jupiterBuildOpen);
  const ctx = { rpc, now: input.now };
  const multisig = snapshot.multisig;
  try {
    verifyQuote(quote, input.now);
    const read = await authority(rpc, multisig, HEDGE_VAULT_INDEX);
    requireProposer(read, creator);
    const limitToHoldings = (q: PerpQuote) => {
      // A fixed USD suggestion does not use the planner’s ratio or lot-rounding tolerance.
      if (input.heldSol !== undefined && input.ratioPct === undefined &&
          compare(q.request.notionalUsd, multiply(input.heldSol, q.expectedPrice)) > 0) {
        throw new Error("The requested short exceeds the verified SOL holdings at this price.");
      }
    };
    limitToHoldings(quote);
    const holdings = () => input.heldSol === undefined ? undefined : verifyHoldings(rpc, read, snapshot.vaults, input.heldSol, quote, input.ratioPct);
    await holdings();
    const index = BigInt(read.index);
    const vault = read.vault;
    if (snapshot.vaults.find(v => v.index === HEDGE_VAULT_INDEX)?.address !== vault) throw new Error(CHANGED);
    const env = (i: bigint) => ({
      multisig, vault, vaultIndex: HEDGE_VAULT_INDEX, transactionIndex: i.toString(), transactionPda: transactionPda(multisig, i),
      ephemeralSigners: [], timeLockSec: read.timeLockSec,
    });
    let plan = await buildOpen(ctx, quote, env(index));
    // Phoenix: when the trader account holds less than the planned collateral, this proposal deposits
    // the shortfall only, and a rebuild after an index collision rebuilds that same deposit.
    const shortfall = phoenix ? phoenixShortfall(plan) : null;
    const step: Prepared["step"] = shortfall === null ? "open" : "deposit";
    let rebuild = (e: BuildEnv) => buildOpen(ctx, quote, e);
    if (shortfall !== null) {
      plan = await phoenixBuildDeposit(ctx, shortfall, env(index));
      rebuild = (e) => phoenixBuildDeposit(ctx, shortfall, e);
      if (!matchesDeposit(plan.actions, shortfall, vault)) {
        throw new PrepareError({ kind: "mismatch", message: "the venue plan does not match the planned deposit" });
      }
    } else if (plan.actions.length !== 1 || !matchesQuote(plan.actions[0], quote)) {
      throw new PrepareError({ kind: "mismatch", message: "the venue plan does not match the planned open" });
    }
    const builders = createSquadsWriteBuilders(rpc, rebuild);
    const txs = await builders.createProposal({ multisig, creator, plan, alsoApprove: false });
    if (txs.length !== 1) throw new PrepareError({ kind: "error", message: "the proposal needs a buffer" });
    const prepared = txs[0]!;
    const intent = proposalIntent(read, compileVaultMessage(plan, vault));
    const result = verifyPrepared(prepared, creator, intent);
    if (!result.ok) throw new PrepareError({ kind: "refused", refusal: result.refusal });
    const create = result.tx.squads.find((s) => s.name === "vault_transaction_create");
    const message = create?.decoded.name === "vault_transaction_create" ? create.decoded.args.transactionMessage : undefined;
    if (!message) throw new PrepareError({ kind: "mismatch", message: "the checked bytes carry no vault message" });
    const actions = decodeVaultMessage(message);
    let action: PerpOpen | PerpDeposit;
    if (shortfall !== null) {
      if (!matchesDeposit(actions, shortfall, vault)) {
        throw new PrepareError({ kind: "mismatch", message: "the checked bytes do not decode to the planned deposit" });
      }
      action = actions[2] as PerpDeposit;
    } else {
      const open = actions[0];
      if (actions.length !== 1 || !matchesQuote(open, quote)) {
        throw new PrepareError({ kind: "mismatch", message: "the checked bytes do not decode to the planned open" });
      }
      action = open;
    }
    const verifyPlan = async (clock: () => number) => {
      await holdings();
      const latest = await input.refreshQuote?.();
      const now = clock();
      verifyQuote(quote, now, latest);
      limitToHoldings(latest ?? quote);
      const fresh = { rpc, now };
      const rebuilt = await buildOpen(fresh, quote, env(index));
      const needed = phoenix ? phoenixShortfall(rebuilt) : null;
      if (shortfall !== needed || sha256Hex(compileVaultMessage(plan, vault)) !== intent.payloadHash) throw new Error(CHANGED);
      const actual = needed === null ? rebuilt : await phoenixBuildDeposit(fresh, needed, env(index));
      if (sha256Hex(compileVaultMessage(actual, vault)) !== intent.payloadHash) throw new Error(CHANGED);
    };
    return Object.freeze({
      index: index.toString(), prepared, checked: result.tx, intent, plan, step, action,
      creator, authority: read, quote, wireHash: sha256Hex(result.tx.bytes), height: prepared.lastValidBlockHeight,
      verifyPlan, description: describe(action),
    });
  } catch (e) {
    if (e instanceof PrepareError) throw e;
    if (isEndpointError(e)) throw new PrepareError({ kind: "endpoints", message: (e as Error).message });
    throw new PrepareError({ kind: "error", message: errorMessage(e) });
  }
}

/** An already-signed hedge proposal held until confirmed, failed, or proven expired on both endpoints. */
export interface PendingHedge {
  readonly prepared: Prepared;
  readonly signedB64: string;
  readonly signature: string;
  readonly lastValidBlockHeight: number;
}

export type HedgeSubmitErrorKind = "notSent" | "failed" | "expired" | "undecided" | "cancelled";

export class HedgeSubmitError extends Error {
  readonly kind: HedgeSubmitErrorKind;
  readonly pending?: PendingHedge;
  constructor(kind: HedgeSubmitErrorKind, message: string, pending?: PendingHedge) {
    super(message);
    this.name = "HedgeSubmitError";
    this.kind = kind;
    this.pending = pending;
  }
}

export interface SubmitInput {
  rpc: Rpc;
  /** Optional single-attempt two-endpoint pair for the shared web broadcaster. */
  broadcast?: BroadcastPairClients;
  /** Optional broadcaster timing overrides (used by tests). */
  broadcastOptions?: Pick<BroadcasterConfig, "resendIntervalMs" | "pollIntervalMs" | "expiryPollIntervalMs" | "confirmTimeoutMs" | "now" | "sleep">;
  prepared: Prepared;
  current?: () => boolean;
  now?: () => number;
  /** The wallet: signs the exact bytes it is given. */
  signTransaction(tx: VersionedTransaction): Promise<VersionedTransaction>;
  pollMs: number;
  /** Status reads before giving up, for a client that cannot wait for blockhash expiry. */
  maxPolls?: number;
  /** Cancellation signal when the sheet closes or unmounts. */
  signal?: AbortSignal;
  /** Called immediately after the wallet returns verified signed bytes, before broadcast completes. */
  onSigned?: (pending: PendingHedge) => void;
}

export interface WatchInput {
  rpc: Rpc;
  broadcast?: BroadcastPairClients;
  broadcastOptions?: Pick<BroadcasterConfig, "resendIntervalMs" | "pollIntervalMs" | "expiryPollIntervalMs" | "confirmTimeoutMs" | "now" | "sleep">;
  pending: PendingHedge;
  signal?: AbortSignal;
}

function handleHedgeBroadcast(
  result: BroadcastResult,
  prepared: Prepared,
  signedB64: string,
  lastValidBlockHeight: number,
): { signature: string } {
  switch (result.state) {
    case "confirmed":
      return { signature: result.signature };
    case "notSent":
      throw new HedgeSubmitError("notSent", result.message);
    case "failed":
      throw new HedgeSubmitError("failed", "The transaction failed on chain. Review the latest state.");
    case "expired":
      throw new HedgeSubmitError("expired", BROADCAST_EXPIRED_MESSAGE);
    case "cancelled":
      throw new HedgeSubmitError("cancelled", "Cancelled");
    case "undecided":
      throw new HedgeSubmitError("undecided", result.message, {
        prepared,
        signedB64,
        signature: result.signature,
        lastValidBlockHeight,
      });
  }
}

/** Keeps watching an already-signed undecided hedge proposal without re-signing. */
export async function watchHedgeProposal(input: WatchInput): Promise<{ signature: string }> {
  const { rpc, broadcast, broadcastOptions, pending, signal } = input;
  const result = await broadcastTransaction({
    rpc,
    ...(broadcast ? { endpoints: broadcast.endpoints, checkBlockhashExpiry: broadcast.checkBlockhashExpiry } : {}),
    ...broadcastOptions,
    signed: pending.signedB64,
    signature: pending.signature,
    lastValidBlockHeight: pending.lastValidBlockHeight,
    resumeOnly: true,
    ...(signal ? { signal } : {}),
  });
  return handleHedgeBroadcast(result, pending.prepared, pending.signedB64, pending.lastValidBlockHeight);
}

/** Signs the checked bytes, broadcasts them through the shared web broadcaster and waits until decided. */
export async function submitHedgeProposal(input: SubmitInput): Promise<{ signature: string }> {
  const review = input.prepared;
  const now = input.now ?? Date.now;
  const current = () => {
    verifyQuote(review.quote, now());
    return input.current?.() ?? true;
  };
  const { signature, signed: out } = await releaseProposal({
    rpc: input.rpc, read: review.authority, creator: review.creator, prepared: review.prepared,
    intent: review.intent, reviewedWireHash: review.wireHash, reviewedHeight: review.height,
    sign: input.signTransaction, current, signal: input.signal, broadcast: input.broadcast,
    verifyPlan: () => review.verifyPlan(now),
  });
  const signedB64 = bytesToBase64(out);
  const lastValidBlockHeight = review.height;
  input.onSigned?.({ prepared: review, signedB64, signature, lastValidBlockHeight });
  const hasConfirm = typeof (input.rpc as { confirm?: unknown }).confirm === "function";
  const result = await broadcastTransaction({
    rpc: input.rpc,
    ...(input.broadcast ? { endpoints: input.broadcast.endpoints, checkBlockhashExpiry: input.broadcast.checkBlockhashExpiry } : {}),
    ...(!input.broadcast && !hasConfirm
      ? { pollIntervalMs: input.pollMs, confirmTimeoutMs: Math.max(input.pollMs * (input.maxPolls ?? 60), 1_000) }
      : {}),
    ...input.broadcastOptions,
    signed: out,
    signature,
    lastValidBlockHeight,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  if (result.state === "confirmed" && (result.signature !== signature || result.status.signature !== signature)) throw new Error(CHANGED);
  return handleHedgeBroadcast(result, input.prepared, signedB64, lastValidBlockHeight);
}
