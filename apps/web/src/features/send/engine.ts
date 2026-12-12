/**
 * The signing-path half of Send: build the inner transfer, simulate it as the vault, build the
 * proposal transaction, check it with `verifyPrepared` against what the screen showed, and only
 * then hand the bytes to the wallet. Nothing here reads a server; every account comes from the
 * device's two-endpoint `Rpc`.
 */
import { PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import type {
  AccountInfo, Address, AssetRef, DecodedAction, Exact, InnerPlan, Ix, PreparedTx, Rpc, SignIntent,
  SimulationCheck, SquadronSnapshot, VerifiedRead, SignatureStatus,
} from "@opensquadron/contracts";
import { decodeInstructions, decodeStoredMessage, simulateInnerAsVault, EndpointMismatchError } from "@opensquadron/decode";
import { compare, fromRaw, subtract } from "@opensquadron/risk";
import { associatedTokenAddress, checkEndpointPair, forgetSharedReads, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from "@opensquadron/solana";
import { createSquadsWriteBuilders, SigningReadError, squadronSnapshot } from "@opensquadron/squads";
import { encodeVaultMessage, sha256Hex, vaultPda, verifyPrepared } from "@opensquadron/txcheck";
import type { CheckedTx, TxRefusal } from "@opensquadron/txcheck";
import { broadcastTransaction } from "../../data/live/broadcast.ts";
import type { BroadcasterConfig, BroadcastPairClients, BroadcastResult } from "../../data/live/broadcast.ts";

import { verifySignedTransaction } from "../sign/intent.ts";
import { rawOf, readRecipient, VAULT_RESERVE_LAMPORTS } from "./model.ts";

export { EndpointMismatchError };

/** The device's `Rpc` plus the confirmation helper `packages/solana` adds. */
export type DeviceRpc = Rpc & {
  confirm(signature: string, o?: { lastValidBlockHeight?: number; timeoutMs?: number }): Promise<SignatureStatus>;
};

const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";

export interface TransferInput {
  multisig: Address;
  vaultIndex: number;
  /** The connected key: fee payer, creator and rent payer. */
  creator: Address;
  asset: AssetRef;
  amount: Exact;
  /** The raw balance visible in the form. A projection can block a stale review, never authorize one. */
  balanceRaw?: string;
  reviewedVault?: Address;
  recipient: Address;
  memo: string;
}

export interface PlannedTransfer {
  /** The input this plan was built from. A plan serves only this input. */
  input: TransferInput;
  plan: InnerPlan;
  vault: Address;
  /** The compact vault message the proposal will store. */
  message: Uint8Array;
  payloadHash: string;
  actions: DecodedAction[];
  /** Where the amount leaves and where it lands: system accounts for SOL, token accounts for a token. */
  source: Address;
  destination: Address;
  /** The recipient's token account is created inside the proposal. */
  createsAccount: boolean;
  /** The reads behind the plan, from two endpoints. */
  read: VerifiedRead;
  squadron: SquadronSnapshot;
  stateHash: string;
  tokenProgram: Address | null;
}

function le64(value: bigint): number[] {
  const out: number[] = [];
  for (let i = 0n; i < 8n; i++) out.push(Number((value >> (8n * i)) & 0xffn));
  return out;
}

function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function fromB64(text: string): Uint8Array {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

const meta = (pubkey: Address, isSigner: boolean, isWritable: boolean) => ({ pubkey, isSigner, isWritable });

function systemTransfer(from: Address, to: Address, lamports: bigint): Ix {
  const data = Uint8Array.from([2, 0, 0, 0, ...le64(lamports)]);
  return { programId: SYSTEM_PROGRAM, keys: [meta(from, true, true), meta(to, false, true)], dataB64: b64(data) };
}

function createAtaIdempotent(payer: Address, ata: Address, owner: Address, mint: Address, tokenProgram: Address): Ix {
  return {
    programId: ATA_PROGRAM,
    keys: [meta(payer, true, true), meta(ata, false, true), meta(owner, false, false), meta(mint, false, false), meta(SYSTEM_PROGRAM, false, false), meta(tokenProgram, false, false)],
    dataB64: b64(Uint8Array.of(1)),
  };
}

function transferChecked(source: Address, mint: Address, dest: Address, authority: Address, raw: bigint, decimals: number, tokenProgram: Address): Ix {
  const data = Uint8Array.from([12, ...le64(raw), decimals]);
  return {
    programId: tokenProgram,
    keys: [meta(source, false, true), meta(mint, false, false), meta(dest, false, true), meta(authority, true, false)],
    dataB64: b64(data),
  };
}

/** The compact vault message of the plan's instructions, encoded by txcheck's own encoder. */
export function compactMessage(vault: Address, instructions: readonly Ix[]): Uint8Array {
  const message = new TransactionMessage({
    payerKey: new PublicKey(vault),
    recentBlockhash: SYSTEM_PROGRAM,
    instructions: instructions.map((ix) => ({
      programId: new PublicKey(ix.programId),
      keys: ix.keys.map((k) => ({ ...k, pubkey: new PublicKey(k.pubkey) })),
      data: fromB64(ix.dataB64) as never,
    })),
  }).compileToLegacyMessage();
  const h = message.header;
  const keys = message.accountKeys.map((k) => k.toBase58());
  return encodeVaultMessage({
    numSigners: h.numRequiredSignatures,
    numWritableSigners: h.numRequiredSignatures - h.numReadonlySignedAccounts,
    numWritableNonSigners: keys.length - h.numRequiredSignatures - h.numReadonlyUnsignedAccounts,
    accountKeys: keys,
    instructions: message.compiledInstructions.map((c) => ({ programIdIndex: c.programIdIndex, accountIndexes: [...c.accountKeyIndexes], data: Uint8Array.from(c.data) })),
    addressTableLookups: [],
  });
}

function rawAmount(input: TransferInput): bigint {
  if (input.asset.mint === "SOL" && input.asset.decimals !== 9)
    throw new SendStop("assetMismatch", "SOL must have nine decimal places.");
  try {
    return BigInt(rawOf(input.amount, input.asset));
  } catch {
    throw new SendStop("invalidAmount", "Enter a positive amount in whole base units.");
  }
}

export class SendStop extends Error {
  readonly code: "invalidAmount" | "recipient" | "vaultMismatch" | "assetMismatch" | "noSource" | "notMember" | "tooLarge" | "missing" | "planChanged";
  constructor(code: SendStop["code"], message: string) {
    super(message);
    this.name = "SendStop";
    this.code = code;
  }
}

/**
 * True for any two-endpoint disagreement on the way to a signature: this screen's own reads
 * (`EndpointMismatchError`) and the Squads builder's (`SigningReadError`). Both are a Stop.
 */
export function isEndpointMismatch(error: unknown): boolean {
  return error instanceof EndpointMismatchError || error instanceof SigningReadError;
}

/** True when `planned` was built for exactly this input. */
export function plannedFor(planned: PlannedTransfer, input: TransferInput): boolean {
  const a = planned.input;
  return a.multisig === input.multisig && a.vaultIndex === input.vaultIndex && a.creator === input.creator &&
    a.asset.mint === input.asset.mint && a.asset.decimals === input.asset.decimals && a.amount === input.amount &&
    a.recipient === input.recipient && a.memo === input.memo && a.balanceRaw === input.balanceRaw && a.reviewedVault === input.reviewedVault;
}

/** A two-endpoint read that stops when the endpoints are the same host or disagree. */
async function verifiedRead(rpc: Rpc, addresses: Address[], minContextSlot = 0) {
  forgetSharedReads();
  const result = await rpc.readVerified(addresses, { commitment: "confirmed", minContextSlot });
  const [a, b] = result.read.endpoints;
  if (!result.read.match || !a || !b || !checkEndpointPair(a, b).ok) throw new EndpointMismatchError();
  if (result.accounts.length !== addresses.length || result.read.accounts.length !== addresses.length ||
      addresses.some((address, index) => {
        const account = result.accounts[index];
        const proof = result.read.accounts[index];
        return proof?.address !== address || !Number.isSafeInteger(proof.slot) || proof.slot < minContextSlot ||
          (account !== null && (account?.address !== address || account.slot < minContextSlot));
      })) throw new SendStop("missing", "Account data is incomplete or out of date. Refresh and try again.");
  return result;
}

/** The multisig as two independent endpoints agree on it. A disagreement is `EndpointMismatchError`, a Stop. */
export async function readSquadronVerified(rpc: Rpc, multisig: Address): Promise<SquadronSnapshot> {
  const { accounts } = await verifiedRead(rpc, [multisig]);
  const info = accounts[0];
  if (!info) throw new SendStop("missing", "The squadron account does not exist.");
  return squadronSnapshot(info, []);
}

/** A derived ATA may have changed authority. Its address alone says nothing about who owns it today. */
function tokenAmount(info: AccountInfo, program: Address, mint: Address, owner: Address): string {
  const bytes = fromB64(info.dataB64);
  if (info.owner !== program || info.executable || bytes.length < 165 || bytes[108] !== 1 ||
      (bytes.length > 165 && (program !== TOKEN_2022_PROGRAM || bytes[165] !== 2)) ||
      new PublicKey(bytes.subarray(0, 32)).toBase58() !== mint ||
      new PublicKey(bytes.subarray(32, 64)).toBase58() !== owner)
    throw new SendStop("assetMismatch", "A token account is frozen or its mint, program or owner does not match.");
  return new DataView(bytes.buffer, bytes.byteOffset).getBigUint64(64, true).toString();
}

/** Fetch the complete transfer together. Both ATA pairs are derived locally before the mint program is known. */
async function transferState(rpc: Rpc, input: TransferInput, minContextSlot = 0) {
  const { multisig, vaultIndex, recipient, asset: { mint, decimals } } = input;
  if (!Number.isInteger(vaultIndex) || vaultIndex < 0 || vaultIndex > 255) throw new SendStop("vaultMismatch", "Invalid vault index.");
  const vault = vaultPda(multisig, vaultIndex);
  if (input.reviewedVault !== undefined && vault !== input.reviewedVault)
    throw new SendStop("vaultMismatch", "The vault differs from the selected balance. Refresh before continuing.");
  if (readRecipient(recipient).kind !== "ok" || recipient === multisig || recipient === vault || recipient === mint)
    throw new SendStop("recipient", "Choose a different wallet or vault address.");
  const candidates = mint === "SOL" ? [] : [TOKEN_PROGRAM, TOKEN_2022_PROGRAM].map(program => ({
    program, source: associatedTokenAddress(vault, mint, program), destination: associatedTokenAddress(recipient, mint, program),
  }));
  const addresses = [...new Set([multisig, vault, recipient, ...(mint === "SOL" ? [] : [mint]),
    ...candidates.flatMap(c => [c.source, c.destination])])];
  const { accounts, read } = await verifiedRead(rpc, addresses, minContextSlot);
  const account = (address: Address) => accounts[addresses.indexOf(address)] ?? null;
  const squad = account(multisig);
  if (!squad) throw new SendStop("missing", "The squadron account does not exist.");
  const squadron = squadronSnapshot(squad, [], [vaultIndex]);
  const member = squadron.members.find(m => m.key === input.creator);
  if (!member?.initiate) throw new SendStop("notMember", "This wallet cannot propose in this squadron.");
  const owner = account(recipient);
  if (owner && (owner.executable || owner.owner !== SYSTEM_PROGRAM || owner.dataB64 !== ""))
    throw new SendStop("recipient", "Use a wallet or vault address. This address belongs to a program or token account.");
  const vaultInfo = account(vault);
  if (vaultInfo && (vaultInfo.owner !== SYSTEM_PROGRAM || vaultInfo.executable || vaultInfo.dataB64 !== ""))
    throw new SendStop("vaultMismatch", "The vault is not a system account.");
  let tokenProgram: Address | null = null;
  let source = vault;
  let destination = recipient;
  let createsAccount = false;
  let balanceRaw = vaultInfo?.lamports ?? "0";
  let mintState: string | null = null;
  if (mint !== "SOL") {
    const mintInfo = account(mint);
    const candidate = candidates.find(c => c.program === mintInfo?.owner);
    const bytes = fromB64(mintInfo?.dataB64 ?? "");
    if (!mintInfo || !candidate || mintInfo.executable || bytes[44] !== decimals || bytes[45] !== 1 ||
        (bytes.length !== 82 && !(candidate.program === TOKEN_2022_PROGRAM && bytes[165] === 1)))
      throw new SendStop("assetMismatch", "The mint, token program or decimal places do not match this asset.");
    tokenProgram = candidate.program;
    source = candidate.source;
    destination = candidate.destination;
    const src = account(source);
    if (!src) throw new SendStop("noSource", "The vault has no associated account for this token.");
    balanceRaw = tokenAmount(src, tokenProgram, mint, vault);
    const dest = account(destination);
    if (dest) tokenAmount(dest, tokenProgram, mint, recipient);
    createsAccount = !dest;
    // Supply changes are independent of the transfer. Bind authorities, precision and any extensions.
    bytes.fill(0, 36, 44);
    mintState = b64(bytes);
  }
  if (input.balanceRaw !== undefined && input.balanceRaw !== balanceRaw)
    throw new SendStop("planChanged", "The vault balance differs from the form. Refresh balances and review again.");
  // Include native lamports explicitly. VerifiedRead data hashes cover only presence and account bytes.
  const bound = [squad, vaultInfo, owner, account(source), account(destination)].map(a =>
    a && [a.address, a.owner, a.executable, a.lamports, a.dataB64]);
  const stateHash = sha256Hex(new TextEncoder().encode(JSON.stringify([bound, tokenProgram, mintState, read.endpoints])));
  return { vault, squadron, source, destination, createsAccount, tokenProgram, read, stateHash };
}

function transferInstructions(input: TransferInput, vault: Address, tokenProgram: Address | null, createsAccount: boolean): Ix[] {
  const raw = rawAmount(input);
  if (input.asset.mint === "SOL") return [systemTransfer(vault, input.recipient, raw)];
  if (tokenProgram !== TOKEN_PROGRAM && tokenProgram !== TOKEN_2022_PROGRAM) throw new SendStop("assetMismatch", "Unknown token program.");
  const mint = input.asset.mint;
  const source = associatedTokenAddress(vault, mint, tokenProgram);
  const destination = associatedTokenAddress(input.recipient, mint, tokenProgram);
  return [
    ...(createsAccount ? [createAtaIdempotent(vault, destination, input.recipient, mint, tokenProgram)] : []),
    transferChecked(source, mint, destination, vault, raw, input.asset.decimals, tokenProgram),
  ];
}

/** Builds the inner transfer from accounts read on the device. */
export async function planTransfer(rpc: Rpc, input: TransferInput): Promise<PlannedTransfer> {
  const state = await transferState(rpc, input);
  const instructions = transferInstructions(input, state.vault, state.tokenProgram, state.createsAccount);
  const decoded = decodeInstructions(instructions);
  const message = compactMessage(state.vault, instructions);
  const plan: InnerPlan = {
    vaultIndex: input.vaultIndex,
    instructions,
    lookupTables: [],
    ephemeralSigners: 0,
    actions: decoded.actions,
    ...(input.memo.trim() === "" ? {} : { memo: input.memo.trim() }),
  };
  return { ...state, input: { ...input, asset: { ...input.asset } }, plan, message, payloadHash: sha256Hex(message), actions: decoded.actions };
}

/** The pre-approval simulation as the vault. Never throws except on an endpoint mismatch, which is a Stop. */
export async function simulatePlanned(rpc: Rpc, planned: PlannedTransfer, feePayer: Address): Promise<SimulationCheck> {
  const check = await simulateInnerAsVault(rpc, {
    vault: planned.vault,
    feePayer,
    message: planned.message,
    encoding: "compact",
    // The balance deltas are checked for the transfer. The associated-account create that may precede
    // it is verified by its decoder (the address must derive from owner and mint) and shows in the diffs.
    actions: planned.actions.filter((a) => a.kind === "transfer"),
    balances: planned.createsAccount ? [{ account: planned.vault, asset: { mint: "SOL", decimals: 9 } }] : [],
    read: planned.read,
  });
  if (check.verdict === "confirmed") {
    const sol = check.diffs.find(d => d.account === planned.vault && d.asset.mint === "SOL");
    if (sol && compare(sol.after, VAULT_RESERVE_LAMPORTS) < 0)
      return { ...check, verdict: "unconfirmed", reason: "insufficientFunds" };
    if (planned.createsAccount && (!sol || compare(sol.before, sol.after) <= 0))
      return { ...check, verdict: "contradicted" };
  }
  return check;
}

/** SOL paid by the vault for the recipient's new token account, separate from the creator's fee. */
export function accountRent(planned: PlannedTransfer, check: SimulationCheck): Exact | null {
  if (!planned.createsAccount || check.verdict !== "confirmed") return null;
  const sol = check.diffs.find(d => d.account === planned.vault && d.asset.mint === "SOL");
  return sol ? fromRaw(subtract(sol.before, sol.after), 9) : null;
}

/** One final, two-endpoint snapshot. A new proposal index, owner, authority or balance requires review. */
async function requireCurrent(rpc: Rpc, input: TransferInput, planned: PlannedTransfer, alsoApprove: boolean) {
  if (!plannedFor(planned, input)) throw new SendStop("planChanged", "The form changed. Review the transfer again.");
  const minSlot = Math.max(...planned.read.accounts.map(a => a.slot));
  const fresh = await transferState(rpc, input, minSlot);
  if (alsoApprove && !fresh.squadron.members.some(m => m.key === input.creator && m.vote))
    throw new SendStop("notMember", "This wallet cannot approve proposals.");
  if (fresh.stateHash !== planned.stateHash || fresh.tokenProgram !== planned.tokenProgram ||
      fresh.createsAccount !== planned.createsAccount || fresh.vault !== planned.vault)
    throw new SendStop("planChanged", "The vault, recipient or squadron changed. Review the transfer again.");
  return fresh.squadron;
}

export interface Prepared {
  prepared: PreparedTx;
  checked: CheckedTx;
  intent: SignIntent;
}

export type PrepareResult = { ok: true; value: Prepared } | { ok: false; refusal: TxRefusal } | { ok: false; stop: SendStop };

/**
 * Builds the proposal transaction and checks it against the intent made from what the screen
 * showed: the multisig, vault, next index (read again here) and the hash of the message shown.
 */
export async function prepareCreate(rpc: Rpc, input: TransferInput, planned: PlannedTransfer, alsoApprove: boolean): Promise<PrepareResult> {
  // The hash in the intent is the plan's; a plan made for other input would sign what was not shown.
  if (!plannedFor(planned, input)) return { ok: false, stop: new SendStop("planChanged", "The form changed after the simulation. Simulate again.") };
  const fresh = await requireCurrent(rpc, input, planned, alsoApprove);
  const index = (BigInt(fresh.transactionIndex) + 1n).toString();
  let built: PreparedTx[];
  try {
    built = await createSquadsWriteBuilders(rpc).createProposal({ multisig: input.multisig, creator: input.creator, plan: planned.plan, alsoApprove });
  } catch (error) {
    // The builder reads the multisig again from both endpoints; a disagreement there is the same Stop.
    if (error instanceof SigningReadError) throw new EndpointMismatchError();
    throw error;
  }
  const prepared = built[0];
  if (built.length !== 1 || !prepared) return { ok: false, stop: new SendStop("tooLarge", "The transfer does not fit one transaction.") };
  const intent: SignIntent = {
    action: alsoApprove ? "vault.createAndApprove" : "vault.create",
    multisig: input.multisig,
    vaultIndex: input.vaultIndex,
    transactionIndex: index,
    payloadHash: planned.payloadHash,
  };
  const result = verifyPrepared(prepared, input.creator, intent);
  if (!result.ok) return { ok: false, refusal: result.refusal };
  return { ok: true, value: { prepared, checked: result.tx, intent } };
}

/**
 * The hold can last arbitrarily long. Re-simulate the same transfer and check both endpoints
 * one last time after the hold. The wallet must receive the exact bytes the sheet reviewed.
 */
export async function recheckForWallet(
  rpc: Rpc, input: TransferInput, planned: PlannedTransfer, alsoApprove: boolean,
  reviewed: SimulationCheck, value: Prepared, broadcast?: BroadcastPairClients,
): Promise<void> {
  if (reviewed.verdict !== "confirmed" || reviewed.scope !== "innerAsVault" || !plannedFor(planned, input))
    throw new SendStop("planChanged", "Review and simulate the transfer again.");
  forgetSharedReads();
  const now = await simulatePlanned(rpc, planned, input.creator);
  if (now.verdict !== "confirmed" || JSON.stringify(now.diffs) !== JSON.stringify(reviewed.diffs))
    throw new SendStop("planChanged", "The simulation changed or could not be verified. Review the transfer again.");
  if (broadcast) {
    const expiry = await broadcast.checkBlockhashExpiry(value.prepared.lastValidBlockHeight);
    if (expiry.state !== "valid")
      throw new SendStop("planChanged", "The transaction may have expired. Review it again for a fresh blockhash.");
  }
  const fresh = await requireCurrent(rpc, input, planned, alsoApprove);
  const verified = verifyPrepared(value.prepared, input.creator, {
    action: alsoApprove ? "vault.createAndApprove" : "vault.create", multisig: input.multisig,
    vaultIndex: input.vaultIndex, transactionIndex: (BigInt(fresh.transactionIndex) + 1n).toString(),
    payloadHash: planned.payloadHash,
  });
  if (!verified.ok || sha256Hex(verified.tx.bytes) !== sha256Hex(value.checked.bytes) ||
      !carriedTransfer(verified.tx, input, planned))
    throw new SendStop("planChanged", "The transaction differs from the review. Nothing was sent.");
}

/** The transaction as the wallet will see it. */
export function toTransaction(prepared: PreparedTx): VersionedTransaction {
  return VersionedTransaction.deserialize(fromB64(prepared.txB64));
}

/** True when a signed transaction carries the very message that was checked. */
export function sameMessage(prepared: PreparedTx, signed: VersionedTransaction): boolean {
  const a = toTransaction(prepared).message.serialize();
  const b = signed.message.serialize();
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

export function toBase64(tx: VersionedTransaction): string {
  return b64(tx.serialize());
}

/** An already-signed send proposal held until confirmed, failed, or proven expired on both endpoints. */
export interface PendingSend {
  readonly value: Prepared;
  readonly signedB64: string;
  readonly signature: string;
}

/** Capture the wallet wire once. Verify exactly those bytes, then retain only immutable strings. */
export function verifiedReply(value: Prepared, payer: Address, signed: VersionedTransaction): PendingSend | null {
  try {
    if (value.prepared.feePayer !== payer || !sameMessage(value.prepared, signed)) return null;
    const wire = Uint8Array.from(signed.serialize());
    const result = verifySignedTransaction(value.checked.bytes, wire, payer);
    if (!result.ok) return null;
    return { value, signedB64: b64(wire), signature: result.signature };
  } catch {
    return null;
  }
}

/** Only a verified wallet result may reserve a durable receipt. */
export function verifiedSubmission(entry: PendingSend): boolean {
  try {
    const { prepared, checked, intent } = entry.value;
    if (prepared.transactionIndex !== intent.transactionIndex || b64(checked.bytes) !== prepared.txB64) return false;
    const result = verifySignedTransaction(checked.bytes, fromB64(entry.signedB64), prepared.feePayer);
    return result.ok && result.signature === entry.signature;
  } catch {
    return false;
  }
}

export interface BroadcastTransferOptions {
  readonly rpc: DeviceRpc;
  readonly broadcast?: BroadcastPairClients;
  readonly broadcastOptions?: Pick<BroadcasterConfig, "resendIntervalMs" | "pollIntervalMs" | "expiryPollIntervalMs" | "confirmTimeoutMs" | "now" | "sleep">;
  readonly signedB64: string;
  readonly signature?: string;
  readonly lastValidBlockHeight: number;
  readonly resumeOnly?: boolean;
  readonly signal?: AbortSignal;
}

/** Broadcasts (or resumes watching) a signed send proposal through the shared web broadcaster. */
export function broadcastPreparedTransfer(options: BroadcastTransferOptions): Promise<BroadcastResult> {
  const { rpc, broadcast, broadcastOptions, signedB64, signature, lastValidBlockHeight, resumeOnly = false, signal } = options;
  return broadcastTransaction({
    rpc,
    ...(broadcast ? { endpoints: broadcast.endpoints, checkBlockhashExpiry: broadcast.checkBlockhashExpiry } : {}),
    ...broadcastOptions,
    signed: signedB64,
    ...(signature ? { signature } : {}),
    lastValidBlockHeight,
    resumeOnly,
    ...(signal ? { signal } : {}),
  });
}

/**
 * Where the entered transfer must leave and land, derived from the input alone: the vault and the
 * recipient for SOL; for a token, their associated token accounts under one token program.
 */
function expectedEnds(input: TransferInput): { from: Address; to: Address }[] {
  const vault = vaultPda(input.multisig, input.vaultIndex);
  if (input.asset.mint === "SOL") return [{ from: vault, to: input.recipient }];
  const mint = input.asset.mint;
  return [TOKEN_PROGRAM, TOKEN_2022_PROGRAM].map((program) => ({
    from: associatedTokenAddress(vault, mint, program),
    to: associatedTokenAddress(input.recipient, mint, program),
  }));
}

/**
 * What the built proposal carries, decoded from the checked bytes (not from the plan the screen made).
 * Returns the one transfer when it is exactly the entered one, otherwise null: the screen then stops.
 * The expected source and destination come from the input the screen shows, never from the plan.
 */
export function carriedTransfer(checked: CheckedTx, input: TransferInput, planned: PlannedTransfer): Extract<DecodedAction, { kind: "transfer" }> | null {
  if (!plannedFor(planned, input)) return null;
  const create = checked.squads.find((s) => s.name === "vault_transaction_create");
  const inner = create?.innerMessage;
  if (!inner || create?.decoded.name !== "vault_transaction_create" || create.decoded.args.memo !== (input.memo.trim() || null)) return null;
  const vault = vaultPda(input.multisig, input.vaultIndex);
  const expected = compactMessage(vault, transferInstructions(input, vault, planned.tokenProgram, planned.createsAccount));
  if (sha256Hex(encodeVaultMessage(inner)) !== sha256Hex(expected)) return null;
  const { actions, flags } = decodeStoredMessage(encodeVaultMessage(inner), { encoding: "compact" });
  if (flags.length > 0) return null;
  const transfers = actions.filter((a): a is Extract<DecodedAction, { kind: "transfer" }> => a.kind === "transfer");
  const only = transfers[0];
  if (transfers.length !== 1 || !only) return null;
  if (actions.some((a) => a.kind !== "transfer" && a.kind !== "token.account.create")) return null;
  const same =
    only.asset.mint === input.asset.mint &&
    only.asset.decimals === input.asset.decimals &&
    compare(only.amount, input.amount) === 0 &&
    expectedEnds(input).some((end) => end.from === only.from && end.to === only.to);
  return same ? only : null;
}
