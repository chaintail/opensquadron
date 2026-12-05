/**
 * The chain half of Import. Two parts:
 *
 * - `analyse` is pure. From the pasted message it makes the instructions the proposal would run,
 *   decodes them with the wording table's decoder, and stops on what a proposal cannot carry: lookup
 *   tables, and any signer other than the vault.
 * - `planImport`, `simulateImport` and `prepareImport` read the multisig from two endpoints,
 *   simulate as the vault, build the proposal transaction on this device and check it with
 *   `verifyPrepared` against the intent made from what the screen showed.
 *
 * Nothing here reads a server. The compact vault message and the two-endpoint reads are Send's own
 * (`../send/engine.ts`); only what differs for a pasted transaction is written here.
 */
import { TransactionMessage } from "@solana/web3.js";
import type { VersionedMessage } from "@solana/web3.js";
import type { Address, DecodedAction, InnerPlan, Ix, RiskFlag, Rpc, SignIntent, SimulationCheck, SquadronSnapshot, VerifiedRead } from "@opensquadron/contracts";
import { decodeInstructions, decodeStoredMessage, EndpointMismatchError, simulateInnerAsVault } from "@opensquadron/decode";
import { createSquadsWriteBuilders } from "@opensquadron/squads";
import { encodeVaultMessage, PACKET_DATA_SIZE, sha256Hex, vaultPda, verifyPrepared } from "@opensquadron/txcheck";
import type { TxRefusal } from "@opensquadron/txcheck";
import { broadcastTransaction } from "../../data/live/broadcast.ts";
import type { BroadcasterConfig, BroadcastPairClients, BroadcastResult } from "../../data/live/broadcast.ts";
import { compactMessage, readSquadronVerified } from "../send/engine.ts";
import type { DeviceRpc, Prepared } from "../send/engine.ts";

export { EndpointMismatchError, PACKET_DATA_SIZE };

const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";

export type StopCode = "lookupTables" | "outsideSigner" | "nothingToRun" | "notMember" | "vaultMismatch" | "missing" | "tooLarge" | "changed";

/** Something a proposal cannot carry, or reads that contradict the screen. Never acknowledged. */
export class ImportStop extends Error {
  readonly code: StopCode;
  /** The key that has to sign, for `outsideSigner`. */
  readonly key: Address | null;
  constructor(code: StopCode, message: string, key: Address | null = null) {
    super(message);
    this.name = "ImportStop";
    this.code = code;
    this.key = key;
  }
}

function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export interface Analysis {
  vault: Address;
  /** What the proposal will run: the pasted instructions less the compute budget ones. */
  instructions: Ix[];
  /** How many compute budget instructions were left out. */
  leftOut: number;
  actions: DecodedAction[];
  flags: RiskFlag[];
  /** The compact vault message the proposal will store, and its hash. */
  message: Uint8Array;
  payloadHash: string;
}

/** The instructions of the pasted message as a vault would run them. Throws `ImportStop`. */
export function analyse(message: VersionedMessage, multisig: Address, vaultIndex: number): Analysis {
  if (message.version !== "legacy" && message.addressTableLookups.length > 0) {
    throw new ImportStop("lookupTables", "This transaction uses lookup tables.");
  }
  const vault = vaultPda(multisig, vaultIndex);
  const decompiled = TransactionMessage.decompile(message);
  const all: Ix[] = decompiled.instructions.map((ix) => ({
    programId: ix.programId.toBase58(),
    keys: ix.keys.map((k) => ({ pubkey: k.pubkey.toBase58(), isSigner: k.isSigner, isWritable: k.isWritable })),
    dataB64: b64(Uint8Array.from(ix.data)),
  }));
  const instructions = all.filter((ix) => ix.programId !== COMPUTE_BUDGET);
  for (const ix of instructions) {
    const other = ix.keys.find((k) => k.isSigner && k.pubkey !== vault);
    if (other) throw new ImportStop("outsideSigner", "A signature other than the vault's is needed.", other.pubkey);
  }
  if (instructions.length === 0) throw new ImportStop("nothingToRun", "Nothing is left to run.");
  const decoded = decodeInstructions(instructions);
  const compact = compactMessage(vault, instructions);
  return {
    vault,
    instructions,
    leftOut: all.length - instructions.length,
    actions: decoded.actions,
    flags: decoded.flags,
    message: compact,
    payloadHash: sha256Hex(compact),
  };
}

export interface ImportInput {
  multisig: Address;
  vaultIndex: number;
  /** The connected key: fee payer, creator and rent payer. */
  creator: Address;
}

export interface PlannedImport {
  analysis: Analysis;
  plan: InnerPlan;
  /** The reads behind the plan, from two endpoints. */
  read: VerifiedRead;
  squadron: SquadronSnapshot;
}

async function verifiedRead(rpc: Rpc, addresses: Address[]) {
  const result = await rpc.readVerified(addresses, { commitment: "confirmed" });
  const [a, b] = result.read.endpoints;
  if (!result.read.match || !a || !b || a === b) throw new EndpointMismatchError();
  return result;
}

/** Reads the multisig and the touched accounts from two endpoints and checks the key may propose. */
export async function planImport(rpc: Rpc, input: ImportInput, analysis: Analysis): Promise<PlannedImport> {
  const squadron = await readSquadronVerified(rpc, input.multisig);
  if (vaultPda(input.multisig, input.vaultIndex) !== analysis.vault) throw new ImportStop("vaultMismatch", "The vault address differs from its derivation.");
  const listed = squadron.vaults.find((v) => v.index === input.vaultIndex);
  if (listed && listed.address !== analysis.vault) throw new ImportStop("vaultMismatch", "The vault address differs from its derivation.");
  const member = squadron.members.find((m) => m.key === input.creator);
  if (!member || !member.initiate) throw new ImportStop("notMember", "This key cannot propose.");
  const touched = [...new Set(analysis.instructions.flatMap((ix) => ix.keys.map((k) => k.pubkey)))];
  const { read } = await verifiedRead(rpc, touched);
  const plan: InnerPlan = {
    vaultIndex: input.vaultIndex,
    instructions: analysis.instructions,
    lookupTables: [],
    ephemeralSigners: 0,
    actions: analysis.actions,
  };
  return { analysis, plan, read, squadron };
}

/** The pre-approval simulation as the vault. Throws only `EndpointMismatchError`, which is a Stop. */
export async function simulateImport(rpc: Rpc, planned: PlannedImport, feePayer: Address): Promise<SimulationCheck> {
  return simulateInnerAsVault(rpc, {
    vault: planned.analysis.vault,
    feePayer,
    message: planned.analysis.message,
    encoding: "compact",
    // The associated-account create that may sit in a transfer is verified by its decoder (the
    // address must derive from owner and mint). Every other kind is passed on, so an action the
    // simulation cannot measure leaves the verdict unconfirmed instead of passing as measured.
    actions: planned.analysis.actions.filter((a) => a.kind !== "token.account.create"),
    read: planned.read,
  });
}

export type PrepareResult = { ok: true; value: Prepared } | { ok: false; refusal: TxRefusal } | { ok: false; stop: ImportStop };

/**
 * Builds the proposal transaction and checks it against the intent made from what the screen
 * showed: the multisig, the vault, the next index (read again here) and the hash of the message
 * the screen decoded. The prepared bytes are never the source of any field of the intent.
 */
export async function prepareImport(rpc: Rpc, input: ImportInput, planned: PlannedImport, alsoApprove: boolean): Promise<PrepareResult> {
  const fresh = await readSquadronVerified(rpc, input.multisig);
  const index = (BigInt(fresh.transactionIndex) + 1n).toString();
  let built;
  try {
    built = await createSquadsWriteBuilders(rpc).createProposal({ multisig: input.multisig, creator: input.creator, plan: planned.plan, alsoApprove });
  } catch (error) {
    // The Squads buffer holds 10,128 bytes of inner message; beyond that nothing can carry it.
    if (error instanceof Error && /10128/.test(error.message)) return { ok: false, stop: new ImportStop("tooLarge", "This does not fit one transaction.") };
    throw error;
  }
  const prepared = built[0];
  if (built.length !== 1 || !prepared) return { ok: false, stop: new ImportStop("tooLarge", "This does not fit one transaction.") };
  const intent: SignIntent = {
    action: alsoApprove ? "vault.createAndApprove" : "vault.create",
    multisig: input.multisig,
    vaultIndex: input.vaultIndex,
    transactionIndex: index,
    payloadHash: planned.analysis.payloadHash,
  };
  const result = verifyPrepared(prepared, input.creator, intent);
  if (!result.ok) return { ok: false, refusal: result.refusal };
  return { ok: true, value: { prepared, checked: result.tx, intent } };
}

/**
 * What the built proposal carries, decoded from the checked bytes rather than from the plan: null
 * unless it is exactly the message the screen showed.
 */
export function carriedActions(prepared: Prepared, planned: PlannedImport): { actions: DecodedAction[]; flags: RiskFlag[] } | null {
  const inner = prepared.checked.squads.find((s) => s.name === "vault_transaction_create")?.innerMessage;
  if (!inner) return null;
  const bytes = encodeVaultMessage(inner);
  if (sha256Hex(bytes) !== planned.analysis.payloadHash) return null;
  return decodeStoredMessage(bytes, { encoding: "compact" });
}

/** The transaction's size on the wire, in bytes. */
export function wireSize(prepared: Prepared): number {
  return Uint8Array.from(atob(prepared.prepared.txB64), (c) => c.charCodeAt(0)).length;
}

/** An already-signed imported proposal held until confirmed, failed, or proven expired on both endpoints. */
export interface PendingImport {
  readonly value: Prepared;
  readonly titles: string[];
  readonly signedB64: string;
  readonly signature: string;
}

export interface BroadcastImportOptions {
  readonly rpc: DeviceRpc;
  readonly broadcast?: BroadcastPairClients;
  readonly broadcastOptions?: Pick<BroadcasterConfig, "resendIntervalMs" | "pollIntervalMs" | "expiryPollIntervalMs" | "confirmTimeoutMs" | "now" | "sleep">;
  readonly signedB64: string;
  readonly signature?: string;
  readonly lastValidBlockHeight: number;
  readonly resumeOnly?: boolean;
  readonly signal?: AbortSignal;
}

/** Broadcasts (or resumes watching) a signed imported proposal through the shared web broadcaster. */
export function broadcastPreparedImport(options: BroadcastImportOptions): Promise<BroadcastResult> {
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
