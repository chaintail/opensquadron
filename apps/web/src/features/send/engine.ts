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
import { add, compare, fromRaw, subtract, sum } from "@opensquadron/risk";
import { associatedTokenAddress, checkEndpointPair, forgetSharedReads, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from "@opensquadron/solana";
import { createSquadsWriteBuilders, SigningReadError, squadronSnapshot } from "@opensquadron/squads";
import { encodeVaultMessage, PACKET_DATA_SIZE, proposalPda, sha256Hex, SQUADS_PROGRAM_ID, transactionPda, vaultPda, verifyPrepared } from "@opensquadron/txcheck";
import type { CheckedTx, TxRefusal } from "@opensquadron/txcheck";
import { broadcastTransaction } from "../../data/live/broadcast.ts";
import type { BroadcasterConfig, BroadcastPairClients, BroadcastResult } from "../../data/live/broadcast.ts";

import { verifySignedTransaction } from "../sign/intent.ts";
import { memoIssue, paymentsOf, rawOf, readRecipient, RECIPIENT_LIMIT, VAULT_RESERVE_LAMPORTS } from "./model.ts";
import type { Payment } from "./model.ts";

export { EndpointMismatchError };

/** The device's `Rpc` plus the confirmation helper `packages/solana` adds. */
export type DeviceRpc = Rpc & {
  confirm(signature: string, o?: { lastValidBlockHeight?: number; timeoutMs?: number }): Promise<SignatureStatus>;
};

const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";

export interface TransferInput extends Payment {
  multisig: Address;
  vaultIndex: number;
  /** The connected key: fee payer, creator and rent payer. */
  creator: Address;
  asset: AssetRef;
  additional?: readonly Payment[];
  /** The raw balance visible in the form. A projection can block a stale review, never authorize one. */
  balanceRaw?: string;
  reviewedVault?: Address;
  /** A veto only. The verified mint owner and derived vault always determine the instruction source. */
  reviewedSource?: { address: Address; program: Address };
  /** Don't accept signing reads below the source snapshot's slot. */
  minContextSlot?: number;
  memo: string;
}

type Delivery = Payment & { destination: Address; createsAccount: boolean };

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
  deliveries: readonly Delivery[];
  /** The first destination, retained for single payment callers. */
  destination: Address;
  /** At least one token account is created inside the proposal. */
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

function rawAmount(payment: Payment, asset: AssetRef): bigint {
  if (asset.mint === "SOL" && asset.decimals !== 9)
    throw new SendStop("assetMismatch", "SOL must have nine decimal places.");
  try {
    return BigInt(rawOf(payment.amount, asset));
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
    a.asset.mint === input.asset.mint && a.asset.decimals === input.asset.decimals &&
    a.memo === input.memo && a.balanceRaw === input.balanceRaw && a.reviewedVault === input.reviewedVault &&
    a.reviewedSource?.address === input.reviewedSource?.address && a.reviewedSource?.program === input.reviewedSource?.program &&
    (!input.reviewedSource || (planned.source === input.reviewedSource.address && planned.tokenProgram === input.reviewedSource.program)) &&
    a.minContextSlot === input.minContextSlot && JSON.stringify(paymentsOf(a)) === JSON.stringify(paymentsOf(input));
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

/** One paired read covers the vault, member permissions, mint and every destination. */
async function transferState(rpc: Rpc, input: TransferInput, minContextSlot = 0) {
  const { multisig, vaultIndex, asset: { mint, decimals } } = input;
  if (!Number.isInteger(vaultIndex) || vaultIndex < 0 || vaultIndex > 255) throw new SendStop("vaultMismatch", "Invalid vault index.");
  const vault = vaultPda(multisig, vaultIndex);
  if (input.reviewedVault !== undefined && vault !== input.reviewedVault)
    throw new SendStop("vaultMismatch", "The vault differs from the selected balance. Refresh before continuing.");
  const payments = paymentsOf(input);
  if (payments.length > RECIPIENT_LIMIT)
    throw new SendStop("tooLarge", `Use up to ${RECIPIENT_LIMIT} recipients in one proposal.`);
  const memoError = memoIssue(input.memo);
  if (memoError) throw new SendStop("tooLarge", memoError);
  const recipients = payments.map(line => line.recipient);
  if (new Set(recipients).size !== recipients.length)
    throw new SendStop("recipient", "Each recipient must have a different address.");
  for (const line of payments) {
    const recipient = readRecipient(line.recipient);
    if (recipient.kind !== "ok" || recipient.address !== line.recipient ||
        [multisig, vault, mint].includes(line.recipient))
      throw new SendStop("recipient", "Choose a different wallet or vault address.");
    if (mint === "SOL" && line.recipient === input.creator)
      throw new SendStop("recipient", "SOL to the wallet paying the fee can’t be simulated. Connect another member wallet.");
    rawAmount(line, input.asset);
  }
  const candidates = mint === "SOL" ? [] : [TOKEN_PROGRAM, TOKEN_2022_PROGRAM].map(program => ({
    program, source: associatedTokenAddress(vault, mint, program),
    destinations: recipients.map(owner => associatedTokenAddress(owner, mint, program)),
  }));
  const tokenAccounts = candidates.flatMap(c => [c.source, ...c.destinations]);
  if (recipients.some(recipient => tokenAccounts.includes(recipient)))
    throw new SendStop("recipient", "Use the wallet owner’s address instead of a token account.");
  const addresses = [...new Set([multisig, vault, ...recipients, ...(mint === "SOL" ? [] : [mint]), ...tokenAccounts])];
  const floor = Math.max(input.minContextSlot ?? 0, minContextSlot);
  if (!Number.isSafeInteger(floor) || floor < 0) throw new SendStop("missing", "Refresh balances and review again.");
  const { accounts, read } = await verifiedRead(rpc, addresses, floor);
  const account = (address: Address) => accounts[addresses.indexOf(address)] ?? null;
  const squad = account(multisig);
  if (!squad) throw new SendStop("missing", "The squadron account does not exist.");
  const squadron = squadronSnapshot(squad, [], [vaultIndex]);
  const member = squadron.members.find(m => m.key === input.creator);
  if (!member?.initiate) throw new SendStop("notMember", "This wallet cannot propose in this squadron.");
  for (const [index, address] of recipients.entries()) {
    const owner = account(address);
    if (owner && (owner.executable || owner.owner !== SYSTEM_PROGRAM || owner.dataB64 !== ""))
      throw new SendStop("recipient", `Recipient ${index + 1} is a program or token account. Enter the wallet owner’s address.`);
  }
  const vaultInfo = account(vault);
  if (vaultInfo && (vaultInfo.owner !== SYSTEM_PROGRAM || vaultInfo.executable || vaultInfo.dataB64 !== ""))
    throw new SendStop("vaultMismatch", "The vault is not a system account.");
  let tokenProgram: Address | null = null;
  let source = vault;
  let deliveries: Delivery[] = payments.map(p => ({ ...p, destination: p.recipient, createsAccount: false }));
  let balanceRaw = vaultInfo?.lamports ?? "0";
  let mintState: string | null = null;
  if (mint !== "SOL") {
    const mintInfo = account(mint);
    const candidate = candidates.find(c => c.program === mintInfo?.owner);
    const bytes = fromB64(mintInfo?.dataB64 ?? "");
    if (!mintInfo || !candidate || mintInfo.executable || bytes[44] !== decimals || bytes[45] !== 1 ||
        (bytes.length !== 82 && !(candidate.program === TOKEN_2022_PROGRAM && bytes[165] === 1)))
      throw new SendStop("assetMismatch", "The mint, token program or decimal places do not match this asset.");
    if (payments.length > 1 && bytes.length !== 82)
      throw new SendStop("assetMismatch", "This token has extensions. Multiple recipients aren’t supported for this mint.");
    tokenProgram = candidate.program;
    source = candidate.source;
    const src = account(source);
    if (!src) throw new SendStop("noSource", "The vault has no associated account for this token.");
    balanceRaw = tokenAmount(src, tokenProgram, mint, vault);
    deliveries = payments.map((payment, index) => {
      const destination = candidate.destinations[index]!;
      const dest = account(destination);
      if (dest) tokenAmount(dest, candidate.program, mint, payment.recipient);
      return { ...payment, destination, createsAccount: !dest };
    });
    // Supply changes are independent of the transfer. Bind authorities, precision and any extensions.
    bytes.fill(0, 36, 44);
    mintState = b64(bytes);
  }
  if (input.reviewedSource && (tokenProgram !== input.reviewedSource.program || source !== input.reviewedSource.address ||
      input.balanceRaw === undefined || input.reviewedVault !== vault))
    throw new SendStop("assetMismatch", "The associated token account differs from the one selected. Refresh balances.");
  if (input.balanceRaw !== undefined && input.balanceRaw !== balanceRaw)
    throw new SendStop("planChanged", "The vault balance differs from the form. Refresh balances and review again.");
  const total = sum(payments.map(p => rawOf(p.amount, input.asset)));
  if ((payments.length > 1 || input.balanceRaw !== undefined) &&
      compare(add(total, mint === "SOL" ? VAULT_RESERVE_LAMPORTS : "0"), balanceRaw) > 0)
    throw new SendStop("invalidAmount", "The combined amount exceeds the available vault balance.");
  // VerifiedRead data hashes alone exclude lamports. Bind every owner and destination, including absent accounts.
  const bound = [multisig, vault, source, ...recipients, ...deliveries.map(d => d.destination)].map(address => {
    const a = account(address);
    return [address, a && [a.owner, a.executable, a.lamports, a.dataB64]];
  });
  const stateHash = sha256Hex(new TextEncoder().encode(JSON.stringify([bound, tokenProgram, mintState, read.endpoints])));
  return { vault, squadron, source, destination: deliveries[0]!.destination, deliveries,
    createsAccount: deliveries.some(p => p.createsAccount), tokenProgram, read, stateHash };
}

function transferInstructions(input: TransferInput, vault: Address, tokenProgram: Address | null, deliveries: readonly Delivery[]): Ix[] {
  const mint = input.asset.mint;
  return paymentsOf(input).flatMap((payment, i) => {
    const raw = rawAmount(payment, input.asset);
    if (mint === "SOL") return [systemTransfer(vault, payment.recipient, raw)];
    if (tokenProgram !== TOKEN_PROGRAM && tokenProgram !== TOKEN_2022_PROGRAM) throw new SendStop("assetMismatch", "Unknown token program.");
    const source = associatedTokenAddress(vault, mint, tokenProgram);
    const destination = associatedTokenAddress(payment.recipient, mint, tokenProgram);
    return [
      ...(deliveries[i]?.createsAccount ? [createAtaIdempotent(vault, destination, payment.recipient, mint, tokenProgram)] : []),
      transferChecked(source, mint, destination, vault, raw, input.asset.decimals, tokenProgram),
    ];
  });
}

/** Prepare one ordered list. Copy every line so a later edit cannot alter a pending review. */
export async function planTransfer(rpc: Rpc, form: TransferInput, minContextSlot = 0): Promise<PlannedTransfer> {
  const input = { ...form, asset: { ...form.asset },
    ...(form.additional ? { additional: form.additional.map(p => ({ ...p })) } : {}) };
  const state = await transferState(rpc, input, minContextSlot);
  const instructions = transferInstructions(input, state.vault, state.tokenProgram, state.deliveries);
  const decoded = decodeInstructions(instructions);
  if (decoded.flags.length || decoded.actions.length !== instructions.length)
    throw new SendStop("planChanged", "One or more payments couldn’t be decoded.");
  const message = compactMessage(state.vault, instructions);
  const plan: InnerPlan = {
    vaultIndex: input.vaultIndex,
    instructions,
    lookupTables: [],
    ephemeralSigners: 0,
    actions: decoded.actions,
    ...(input.memo.trim() === "" ? {} : { memo: input.memo.trim() }),
  };
  return { ...state, input, plan, message, payloadHash: sha256Hex(message), actions: decoded.actions };
}

const native = { mint: "SOL", decimals: 9 } as const;

/** Check each token credit and the total debit. Bind every new account's SOL funding separately. */
export async function simulatePlanned(rpc: Rpc, planned: PlannedTransfer, feePayer: Address): Promise<SimulationCheck> {
  const creates = planned.deliveries.filter(d => d.createsAccount);
  const check = await simulateInnerAsVault(rpc, {
    vault: planned.vault,
    feePayer,
    message: planned.message,
    encoding: "compact",
    actions: planned.actions.filter((a) => a.kind === "transfer"),
    balances: creates.length ? [planned.vault, ...creates.map(d => d.destination)].map(account => ({ account, asset: native })) : [],
    read: planned.read,
  });
  if (check.verdict === "confirmed") {
    const sol = check.diffs.find(d => d.account === planned.vault && d.asset.mint === "SOL");
    if (sol && compare(sol.after, VAULT_RESERVE_LAMPORTS) < 0)
      return { ...check, verdict: "unconfirmed", reason: "insufficientFunds" };
    if (creates.length) {
      const rents: string[] = [];
      for (const { destination } of creates) {
        const cost = check.diffs.find(d => d.account === destination && d.asset.mint === "SOL");
        if (!cost || cost.before !== "0" || compare(cost.after, "0") <= 0)
          return { ...check, verdict: "contradicted" };
        rents.push(cost.after);
      }
      if (!sol || compare(subtract(sol.before, sol.after), sum(rents)) !== 0)
        return { ...check, verdict: "contradicted" };
    }
  }
  return check;
}

/** The vault funds each new token account when the approved proposal executes. */
export function accountRent(planned: PlannedTransfer, check: SimulationCheck, destination?: Address): Exact | null {
  if (!planned.createsAccount || check.verdict !== "confirmed") return null;
  const sol = check.diffs.find(d => d.account === (destination ?? planned.vault) && d.asset.mint === "SOL");
  return sol ? fromRaw(destination ? subtract(sol.after, sol.before) : subtract(sol.before, sol.after), 9) : null;
}

/** One final, two-endpoint snapshot. A new proposal index, owner, authority or balance requires review. */
async function requireCurrent(rpc: Rpc, input: TransferInput, planned: PlannedTransfer, alsoApprove: boolean) {
  if (!plannedFor(planned, input)) throw new SendStop("planChanged", "The form changed. Review the transfer again.");
  const minSlot = Math.max(...planned.read.accounts.map(a => a.slot));
  const fresh = await planTransfer(rpc, input, minSlot);
  if (alsoApprove && !fresh.squadron.members.some(m => m.key === input.creator && m.vote))
    throw new SendStop("notMember", "This wallet cannot approve proposals.");
  if (fresh.stateHash !== planned.stateHash || fresh.tokenProgram !== planned.tokenProgram ||
      fresh.createsAccount !== planned.createsAccount || fresh.vault !== planned.vault ||
      fresh.source !== planned.source || fresh.destination !== planned.destination ||
      JSON.stringify(fresh.deliveries) !== JSON.stringify(planned.deliveries) ||
      JSON.stringify(fresh.plan) !== JSON.stringify(planned.plan) || JSON.stringify(fresh.actions) !== JSON.stringify(planned.actions) ||
      fresh.payloadHash !== planned.payloadHash || fresh.payloadHash !== sha256Hex(planned.message))
    throw new SendStop("planChanged", "The vault, a recipient or the squadron changed. Review the transfer again.");
  return fresh.squadron;
}

export interface Prepared {
  prepared: PreparedTx;
  checked: CheckedTx;
  intent: SignIntent;
}

export interface PreparedTransfer extends Prepared {
  proposalRent: Exact;
  /** Includes the blockhash, complete budget, fee payer, inner instructions and approval choice. */
  wireHash: string;
}

/** Read the deposit from the outer simulation. Proposal data grows with each instruction and member. */
export async function proposalDeposit(
  rpc: Rpc, input: Pick<TransferInput, "multisig">, planned: Pick<PlannedTransfer, "read">, prepared: PreparedTx,
): Promise<Exact> {
  const index = BigInt(prepared.transactionIndex!);
  const addresses = [transactionPda(input.multisig, index), proposalPda(input.multisig, index)];
  const response = await rpc.simulate(prepared.txB64, {
    sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed", accounts: addresses,
  });
  const values = response.accounts;
  if (response.err !== null || !Number.isSafeInteger(response.slot) ||
      response.slot < Math.max(...planned.read.accounts.map(a => a.slot)) ||
      !values || values.length !== addresses.length || addresses.some((address, i) => {
        const account = values[i];
        return !account || account.address !== address || account.slot !== response.slot ||
          account.executable || account.owner !== SQUADS_PROGRAM_ID || !/^[1-9]\d{0,19}$/.test(account.lamports);
      }))
    throw new SendStop("planChanged", "Couldn’t verify the proposal rent. Check the wallet’s SOL balance and review again.");
  return fromRaw(sum(values.map(a => a!.lamports)), 9);
}

export type PrepareResult = { ok: true; value: PreparedTransfer } | { ok: false; refusal: TxRefusal } | { ok: false; stop: SendStop };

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
  if (result.tx.bytes.length > PACKET_DATA_SIZE)
    return { ok: false, stop: new SendStop("tooLarge", "These payments do not fit one proposal. Remove a recipient or shorten the memo.") };
  if (!carriedTransfers(result.tx, input, planned))
    throw new SendStop("planChanged", "The proposal differs from the reviewed payments.");
  const proposalRent = await proposalDeposit(rpc, input, planned, prepared);
  return { ok: true, value: { prepared, checked: result.tx, intent, proposalRent, wireHash: sha256Hex(result.tx.bytes) } };
}

/**
 * The hold can last arbitrarily long. Re-simulate the same transfer and check both endpoints
 * one last time after the hold. The wallet must receive the exact bytes the sheet reviewed.
 */
export async function recheckForWallet(
  rpc: Rpc, input: TransferInput, planned: PlannedTransfer, alsoApprove: boolean,
  reviewed: SimulationCheck, value: PreparedTransfer, broadcast?: BroadcastPairClients,
): Promise<void> {
  if (reviewed.verdict !== "confirmed" || reviewed.scope !== "innerAsVault" || !plannedFor(planned, input) ||
      sha256Hex(value.checked.bytes) !== value.wireHash || b64(value.checked.bytes) !== value.prepared.txB64)
    throw new SendStop("planChanged", "Review and simulate the transfer again.");
  forgetSharedReads();
  const now = await simulatePlanned(rpc, planned, input.creator);
  if (now.verdict !== "confirmed" || JSON.stringify(now.diffs) !== JSON.stringify(reviewed.diffs))
    throw new SendStop("planChanged", "The simulation changed or could not be verified. Review the transfer again.");
  if (await proposalDeposit(rpc, input, planned, value.prepared) !== value.proposalRent)
    throw new SendStop("planChanged", "The proposal rent changed. Review the payments again.");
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
  if (!verified.ok || sha256Hex(verified.tx.bytes) !== value.wireHash ||
      !carriedTransfers(verified.tx, input, planned))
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
export interface PendingSend<Value extends Prepared = Prepared> {
  readonly value: Value;
  readonly signedB64: string;
  readonly signature: string;
}

/** Capture the wallet wire once. Verify exactly those bytes, then retain only immutable strings. */
export function verifiedReply<Value extends Prepared>(value: Value, payer: Address, signed: VersionedTransaction): PendingSend<Value> | null {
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

/** Decode every transfer from the reviewed bytes in order, matching exact amounts and derived accounts. */
export function carriedTransfers(checked: CheckedTx, input: TransferInput, planned: PlannedTransfer) {
  if (!plannedFor(planned, input)) return null;
  const create = checked.squads.find((s) => s.name === "vault_transaction_create");
  const inner = create?.innerMessage;
  if (!inner || create?.decoded.name !== "vault_transaction_create" || create.decoded.args.memo !== (input.memo.trim() || null)) return null;
  const vault = vaultPda(input.multisig, input.vaultIndex);
  const payments = paymentsOf(input);
  if (payments.length !== planned.deliveries.length || payments.length > RECIPIENT_LIMIT || vault !== planned.vault) return null;
  const expected = compactMessage(vault, transferInstructions(input, vault, planned.tokenProgram, planned.deliveries));
  const message = encodeVaultMessage(inner);
  if (sha256Hex(message) !== sha256Hex(expected) || sha256Hex(message) !== planned.payloadHash) return null;
  const { actions, flags } = decodeStoredMessage(message, { encoding: "compact" });
  if (flags.length > 0 || actions.some(a => a.kind !== "transfer" && a.kind !== "token.account.create")) return null;
  const transfers = actions.filter((a): a is Extract<DecodedAction, { kind: "transfer" }> => a.kind === "transfer");
  if (transfers.length !== payments.length) return null;
  const mint = input.asset.mint;
  const program = planned.tokenProgram;
  if (mint !== "SOL" && program !== TOKEN_PROGRAM && program !== TOKEN_2022_PROGRAM) return null;
  const source = mint === "SOL" ? vault : associatedTokenAddress(vault, mint, program!);
  return transfers.every((action, index) => {
    const delivery = planned.deliveries[index]!;
    const payment = payments[index]!;
    const destination = mint === "SOL" ? payment.recipient : associatedTokenAddress(payment.recipient, mint, program!);
    return delivery.amount === payment.amount && delivery.recipient === payment.recipient &&
      action.from === source && source === planned.source && action.to === destination && delivery.destination === destination &&
      action.asset.mint === mint && action.asset.decimals === input.asset.decimals && compare(action.amount, payment.amount) === 0;
  }) ? transfers : null;
}

/** Single transfer callers must never report only part of a payment list. */
export function carriedTransfer(checked: CheckedTx, input: TransferInput, planned: PlannedTransfer) {
  const transfers = carriedTransfers(checked, input, planned);
  return transfers?.length === 1 ? transfers[0]! : null;
}
