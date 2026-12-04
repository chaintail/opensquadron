/**
 * Builds the hedge proposal and checks it on this device before anything is signed.
 *
 * 1. Reads the multisig through `readVerified` (two endpoints, compared byte for byte) for the next index.
 * 2. Jupiter's `buildOpen` turns the quote into the inner plan; its decoded action must be the planned open.
 * 3. SQ-02's `createProposal` prepares `vault_transaction_create`, `proposal_create`, `proposal_approve`.
 * 4. `verifyPrepared` checks the bytes against a `SignIntent` built from what the planner showed: the
 *    multisig, vault 0, the index read in step 1 and the hash of the vault message this device compiled.
 * 5. The vault message inside the checked bytes is decoded again and must equal the planned open.
 * Only then does the hold unlock. Nothing here signs or sends; `submit` does, after the hold.
 */
// Squads, its SDK and the venue builders use the Buffer API in their browser paths.
import "../../../data/live/runtime.ts";
import { PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import type { Address, DecodedAction, InnerPlan, PerpQuote, PerpsVenue, PreparedTx, Rpc, SquadronSnapshot } from "@opensquadron/contracts";
import { compare } from "@opensquadron/risk";
import { createSquadsWriteBuilders, decodeSquadsAccount } from "@opensquadron/squads";
import { encodeVaultMessage, sha256Hex, transactionPda, vaultPda, verifyPrepared } from "@opensquadron/txcheck";
import type { CheckedTx, SignIntent, TxRefusal } from "@opensquadron/txcheck";
import { createDecoderRegistry, decodeStoredMessage, describe } from "@opensquadron/decode";
import type { Description } from "@opensquadron/decode";
import { buildOpen as jupiterBuildOpen, decode as jupiterDecode, JUPITER_PROGRAM_ID } from "@opensquadron/venue-jupiter";

export const HEDGE_VAULT_INDEX = 0;

export interface Prepared {
  index: string;
  prepared: PreparedTx;
  checked: CheckedTx;
  intent: SignIntent;
  plan: InnerPlan;
  /** The perp action decoded from the checked bytes. */
  action: Extract<DecodedAction, { kind: "perp.open" }>;
  /** Its words, from the shared wording table. */
  description: Description;
}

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

function base64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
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

/** Decodes a compact vault message with the Jupiter decoder registered. */
export function decodeVaultMessage(bytes: Uint8Array): DecodedAction[] {
  const registry = createDecoderRegistry().register(JUPITER_PROGRAM_ID, (ix) => {
    const action = jupiterDecode(ix);
    return action ? { actions: [action], flags: [] } : null;
  });
  return decodeStoredMessage(bytes, { encoding: "compact", registry }).actions;
}

/** The open the quote asks for, as the decoder must read it back. */
export function matchesQuote(action: DecodedAction | undefined, quote: PerpQuote): action is Extract<DecodedAction, { kind: "perp.open" }> {
  if (!action || action.kind !== "perp.open") return false;
  const r = quote.request;
  return action.venue === quote.venue && action.market === r.symbol && action.side === r.side &&
    action.sizeUsd !== undefined && compare(action.sizeUsd, r.notionalUsd) === 0 &&
    action.collateral !== undefined && compare(action.collateral.amount, r.collateralUsd) === 0 &&
    compare(action.limitPrice, quote.limitPrice) === 0;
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
}

export async function prepareHedgeProposal(input: PrepareInput): Promise<Prepared> {
  const { rpc, snapshot, quote, creator } = input;
  const buildOpen = input.buildOpen ?? jupiterBuildOpen;
  const ctx = { rpc, now: input.now };
  const multisig = snapshot.multisig;
  try {
    const read = await rpc.readVerified([multisig]);
    const { match, endpoints } = read.read;
    if (!match || endpoints[0] === endpoints[1]) throw new PrepareError({ kind: "endpoints", message: "endpoints disagree" });
    const account = read.accounts[0];
    if (!account) throw new PrepareError({ kind: "error", message: "the multisig account is missing" });
    // Owner and discriminator checked; the Squads program only writes a Multisig at its own PDA.
    const state = decodeSquadsAccount(account, "Multisig");
    const index = BigInt(state.transactionIndex.toString()) + 1n;
    const vault = vaultPda(multisig, HEDGE_VAULT_INDEX);
    const env = (i: bigint) => ({
      multisig, vault, vaultIndex: HEDGE_VAULT_INDEX, transactionIndex: i.toString(), transactionPda: transactionPda(multisig, i),
      ephemeralSigners: [], timeLockSec: state.timeLock,
    });
    const plan = await buildOpen(ctx, quote, env(index));
    if (plan.actions.length !== 1 || !matchesQuote(plan.actions[0], quote)) {
      throw new PrepareError({ kind: "mismatch", message: "the venue plan does not match the planned open" });
    }
    const builders = createSquadsWriteBuilders(rpc, (e) => buildOpen(ctx, quote, e));
    const txs = await builders.createProposal({ multisig, creator, plan, alsoApprove: true });
    if (txs.length !== 1) throw new PrepareError({ kind: "error", message: "the proposal needs a buffer" });
    const prepared = txs[0]!;
    const intent: SignIntent = {
      action: "vault.createAndApprove", multisig, vaultIndex: HEDGE_VAULT_INDEX, transactionIndex: index.toString(),
      payloadHash: sha256Hex(compileVaultMessage(plan, vault)),
    };
    const result = verifyPrepared(prepared, creator, intent);
    if (!result.ok) throw new PrepareError({ kind: "refused", refusal: result.refusal });
    const create = result.tx.squads.find((s) => s.name === "vault_transaction_create");
    const message = create?.decoded.name === "vault_transaction_create" ? create.decoded.args.transactionMessage : undefined;
    if (!message) throw new PrepareError({ kind: "mismatch", message: "the checked bytes carry no vault message" });
    const actions = decodeVaultMessage(message);
    const action = actions[0];
    if (actions.length !== 1 || !matchesQuote(action, quote)) {
      throw new PrepareError({ kind: "mismatch", message: "the checked bytes do not decode to the planned open" });
    }
    return { index: index.toString(), prepared, checked: result.tx, intent, plan, action, description: describe(action) };
  } catch (e) {
    if (e instanceof PrepareError) throw e;
    if (isEndpointError(e)) throw new PrepareError({ kind: "endpoints", message: (e as Error).message });
    throw new PrepareError({ kind: "error", message: e instanceof Error ? e.message : String(e) });
  }
}

export interface SubmitInput {
  rpc: Rpc;
  prepared: Prepared;
  /** The wallet: signs the exact bytes it is given. */
  signTransaction(tx: VersionedTransaction): Promise<VersionedTransaction>;
  pollMs: number;
  /** Status reads before giving up. */
  maxPolls?: number;
}

/** Signs the checked bytes, sends them and waits until the signature is confirmed. */
export async function submitHedgeProposal(input: SubmitInput): Promise<{ signature: string }> {
  const bytes = input.prepared.checked.bytes;
  const signed = await input.signTransaction(VersionedTransaction.deserialize(bytes));
  const out = signed.serialize();
  // The wallet may add its signature and nothing else: the message must be the one that was checked.
  const sent = VersionedTransaction.deserialize(out);
  const checked = VersionedTransaction.deserialize(bytes);
  const a = sent.message.serialize();
  const b = checked.message.serialize();
  if (a.length !== b.length || a.some((x, i) => x !== b[i])) throw new Error("The wallet changed the transaction");
  const signature = await input.rpc.send(base64(out), { skipPreflight: false });
  const polls = input.maxPolls ?? 60;
  for (let i = 0; i < polls; i++) {
    const [status] = await input.rpc.getSignatureStatuses([signature]);
    if (status?.err) throw new Error(`The transaction failed: ${status.err}`);
    if (status && (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized")) return { signature };
    await new Promise((r) => setTimeout(r, input.pollMs));
  }
  throw new Error("The transaction was not confirmed in time");
}
