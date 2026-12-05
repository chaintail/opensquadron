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
import { compare, toRaw } from "@opensquadron/risk";
import { associatedTokenAddress, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from "@opensquadron/solana";
import { createSquadsWriteBuilders, SigningReadError, squadronSnapshot } from "@opensquadron/squads";
import { encodeVaultMessage, sha256Hex, vaultPda, verifyPrepared } from "@opensquadron/txcheck";
import type { CheckedTx, TxRefusal } from "@opensquadron/txcheck";
import { broadcastTransaction } from "../../data/live/broadcast.ts";
import type { BroadcasterConfig, BroadcastPairClients, BroadcastResult } from "../../data/live/broadcast.ts";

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

/** Mint decimals sit at byte 44 of a mint account. */
function mintDecimals(info: AccountInfo): number | null {
  const bytes = fromB64(info.dataB64);
  return bytes.length >= 82 ? (bytes[44] as number) : null;
}

function rawAmount(input: TransferInput): bigint {
  return BigInt(toRaw(input.amount, input.asset.decimals, "towardZero"));
}

export class SendStop extends Error {
  readonly code: "vaultMismatch" | "assetMismatch" | "noSource" | "notMember" | "tooLarge" | "missing" | "planChanged";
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
    a.recipient === input.recipient && a.memo === input.memo;
}

/** A two-endpoint read that stops when the endpoints are the same host or disagree. */
async function verifiedRead(rpc: Rpc, addresses: Address[]) {
  const result = await rpc.readVerified(addresses, { commitment: "confirmed" });
  const [a, b] = result.read.endpoints;
  if (!result.read.match || !a || !b || a === b) throw new EndpointMismatchError();
  return result;
}

/** The multisig as two independent endpoints agree on it. A disagreement is `EndpointMismatchError`, a Stop. */
export async function readSquadronVerified(rpc: Rpc, multisig: Address): Promise<SquadronSnapshot> {
  const { accounts } = await verifiedRead(rpc, [multisig]);
  const info = accounts[0];
  if (!info) throw new SendStop("missing", "The squadron account does not exist.");
  return squadronSnapshot(info, []);
}

/** Builds the inner transfer from accounts read on the device. Throws `SendStop` where the reads contradict the screen. */
export async function planTransfer(rpc: Rpc, input: TransferInput): Promise<PlannedTransfer> {
  const squadron = await readSquadronVerified(rpc, input.multisig);
  const vault = vaultPda(input.multisig, input.vaultIndex);
  const listed = squadron.vaults.find((v) => v.index === input.vaultIndex);
  if (listed && listed.address !== vault) throw new SendStop("vaultMismatch", "The vault address differs from its derivation.");
  const member = squadron.members.find((m) => m.key === input.creator);
  if (!member || !member.initiate) throw new SendStop("notMember", "This key cannot propose.");

  const raw = rawAmount(input);
  let instructions: Ix[];
  let watch: Address[];
  let source: Address = vault;
  let destination: Address = input.recipient;
  let createsAccount = false;
  if (input.asset.mint === "SOL") {
    instructions = [systemTransfer(vault, input.recipient, raw)];
    watch = [vault, input.recipient];
  } else {
    const mint = input.asset.mint;
    const mintRead = await verifiedRead(rpc, [mint]);
    const mintInfo = mintRead.accounts[0];
    if (!mintInfo || (mintInfo.owner !== TOKEN_PROGRAM && mintInfo.owner !== TOKEN_2022_PROGRAM)) throw new SendStop("assetMismatch", "The asset is not a token mint.");
    if (mintDecimals(mintInfo) !== input.asset.decimals) throw new SendStop("assetMismatch", "The asset's decimals differ from the mint.");
    const program = mintInfo.owner;
    source = associatedTokenAddress(vault, mint, program);
    destination = associatedTokenAddress(input.recipient, mint, program);
    const dest = destination;
    const read = await verifiedRead(rpc, [source, dest]);
    if (!read.accounts[0]) throw new SendStop("noSource", "The vault has no account for this asset.");
    createsAccount = read.accounts[1] === null;
    instructions = [
      ...(createsAccount ? [createAtaIdempotent(vault, dest, input.recipient, mint, program)] : []),
      transferChecked(source, mint, dest, vault, raw, input.asset.decimals, program),
    ];
    watch = [source, dest];
  }
  const { read } = await verifiedRead(rpc, watch);
  const decoded = decodeInstructions(instructions);
  const message = compactMessage(vault, instructions);
  const plan: InnerPlan = {
    vaultIndex: input.vaultIndex,
    instructions,
    lookupTables: [],
    ephemeralSigners: 0,
    actions: decoded.actions,
    ...(input.memo.trim() === "" ? {} : { memo: input.memo.trim() }),
  };
  return { input: { ...input }, plan, vault, message, payloadHash: sha256Hex(message), actions: decoded.actions, source, destination, createsAccount, read, squadron };
}

/** The pre-approval simulation as the vault. Never throws except on an endpoint mismatch, which is a Stop. */
export async function simulatePlanned(rpc: Rpc, planned: PlannedTransfer, feePayer: Address): Promise<SimulationCheck> {
  return simulateInnerAsVault(rpc, {
    vault: planned.vault,
    feePayer,
    message: planned.message,
    encoding: "compact",
    // The balance deltas are checked for the transfer. The associated-account create that may precede
    // it is verified by its decoder (the address must derive from owner and mint) and shows in the diffs.
    actions: planned.actions.filter((a) => a.kind === "transfer"),
    read: planned.read,
  });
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
  const fresh = await readSquadronVerified(rpc, input.multisig);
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
  const inner = checked.squads.find((s) => s.name === "vault_transaction_create")?.innerMessage;
  if (!inner) return null;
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
