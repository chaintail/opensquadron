/** Only independently decoded, simulated transfers can be proposed. No imported signature is used. */
import { TransactionMessage } from "@solana/web3.js";
import type { VersionedMessage } from "@solana/web3.js";
import { verifiedReadPreimage } from "@opensquadron/contracts";
import type { AccountInfo, Address, DecodedAction, InnerPlan, Ix, RiskFlag, Rpc, SignIntent, SimulationCheck, SquadronSnapshot, VerifiedRead } from "@opensquadron/contracts";
import { decodeInstructions, decodeStoredMessage, decompileStoredMessage, EndpointMismatchError, simulateInnerAsVault } from "@opensquadron/decode";
import { createSquadsWriteBuilders, squadronSnapshot } from "@opensquadron/squads";
import { encodeVaultMessage, PACKET_DATA_SIZE, sha256Hex, vaultPda, verifyPrepared } from "@opensquadron/txcheck";
import type { TxRefusal } from "@opensquadron/txcheck";
import { broadcastTransaction } from "../../data/live/broadcast.ts";
import type { BroadcasterConfig, BroadcastPairClients, BroadcastResult } from "../../data/live/broadcast.ts";
import { compactMessage, proposalDeposit, SendStop } from "../send/engine.ts";
import type { DeviceRpc, Prepared, PreparedTransfer } from "../send/engine.ts";

import { compare } from "@opensquadron/risk";
import { checkEndpointPair, forgetSharedReads } from "@opensquadron/solana";
import { VAULT_RESERVE_LAMPORTS } from "../send/model.ts";
import { readWire } from "./parse.ts";
import { accountOwner, fromB64, inspectTransfer, restrictionFor, sameInstructions, SYSTEM, systemDestination } from "./review.ts";
import type { Recipient } from "./review.ts";
import { creationAccounts, nativeEffectsMatch } from "./payments.ts";

export { EndpointMismatchError, PACKET_DATA_SIZE };

const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";

export type StopCode = "lookupTables" | "outsideSigner" | "nothingToRun" | "notMember" | "vaultMismatch" | "missing" | "tooLarge" | "changed" | "malformed" | "unsupported";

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
  source: Uint8Array;
  sourceHash: string;
  feePayer: Address;
  restriction: string | null;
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
  if (!Number.isInteger(vaultIndex) || vaultIndex < 0 || vaultIndex > 255) throw new ImportStop("vaultMismatch", "Select a valid vault.");
  const vault = vaultPda(multisig, vaultIndex);
  const source = Uint8Array.from(message.serialize());
  const parsed = readWire(source);
  if (parsed?.envelope !== "message") throw new ImportStop("malformed", "Check the message and account list.");
  message = parsed.message;
  const feePayer = message.staticAccountKeys[0]!.toBase58();
  for (const { programIdIndex } of message.compiledInstructions) {
    if (message.isAccountSigner(programIdIndex) || message.isAccountWritable(programIdIndex))
      throw new ImportStop("malformed", "An instruction uses the wrong program permissions.");
  }
  for (const key of message.staticAccountKeys.slice(1, message.header.numRequiredSignatures)) {
    if (key.toBase58() !== vault) throw new ImportStop("outsideSigner", "Only the vault may sign these instructions.", key.toBase58());
  }
  const decompiled = TransactionMessage.decompile(message);
  const all: Ix[] = decompiled.instructions.map((ix) => ({
    programId: ix.programId.toBase58(),
    keys: ix.keys.map((k) => ({ pubkey: k.pubkey.toBase58(), isSigner: k.isSigner, isWritable: k.isWritable })),
    dataB64: b64(Uint8Array.from(ix.data)),
  }));
  const budget = new Set<number>();
  const instructions = all.filter((ix) => {
    if (ix.programId !== COMPUTE_BUDGET) return true;
    const bytes = fromB64(ix.dataB64);
    const tag = bytes[0] ?? -1;
    if (ix.keys.length || budget.has(tag) || ![1, 2, 3, 4].includes(tag) || bytes.length !== (tag === 3 ? 9 : 5))
      throw new ImportStop("malformed", "Remove invalid or repeated compute settings in the source app.");
    budget.add(tag);
    return false;
  });
  for (const ix of instructions) {
    const other = ix.keys.find((k) => k.isSigner && k.pubkey !== vault);
    if (other) throw new ImportStop("outsideSigner", "A signature other than the vault's is needed.", other.pubkey);
  }
  if (instructions.length === 0) throw new ImportStop("nothingToRun", "Nothing is left to run.");
  const decoded = decodeInstructions(instructions);
  const compact = compactMessage(vault, instructions);
  if (!sameInstructions(instructions, decompileStoredMessage(compact, { encoding: "compact" })))
    throw new ImportStop("malformed", "The vault cannot preserve these instruction permissions.");
  return {
    vault, source, sourceHash: sha256Hex(source), feePayer,
    restriction: restrictionFor(instructions, decoded.actions, vault, multisig),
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
  reviewedVault?: Address;
}

export interface PlannedImport {
  input: ImportInput;
  analysis: Analysis;
  recipients: Recipient[];
  stateHash: string;
  plan: InnerPlan;
  /** The reads behind the plan, from two endpoints. */
  read: VerifiedRead;
  squadron: SquadronSnapshot;
}

function changed(reason = "The transaction, vault or account details changed. Review again."): never {
  throw new ImportStop("changed", reason);
}

function checkAnalysis(input: ImportInput, analysis: Analysis): Analysis {
  const parsed = readWire(analysis.source);
  if (parsed?.envelope !== "message" || sha256Hex(parsed.bytes) !== analysis.sourceHash) changed();
  const current = analyse(parsed.message, input.multisig, input.vaultIndex);
  if (current.vault !== analysis.vault || (input.reviewedVault !== undefined && input.reviewedVault !== current.vault))
    throw new ImportStop("vaultMismatch", "The selected vault address differs from its derivation.");
  if (current.restriction) throw new ImportStop("unsupported", current.restriction);
  if (current.payloadHash !== analysis.payloadHash || current.payloadHash !== sha256Hex(analysis.message) ||
      !sameInstructions(current.instructions, analysis.instructions) || current.feePayer !== analysis.feePayer ||
      current.leftOut !== analysis.leftOut || current.restriction !== analysis.restriction ||
      JSON.stringify(current.actions) !== JSON.stringify(analysis.actions) || JSON.stringify(current.flags) !== JSON.stringify(analysis.flags)) changed();
  return current;
}

/** Confirm the configuration and every touched account together, including absent destinations. */
export async function planImport(rpc: Rpc, input: ImportInput, original: Analysis, minContextSlot = 0): Promise<PlannedImport> {
  const analysis = checkAnalysis(input, original);
  const { vault, instructions, actions } = analysis;
  const addresses = [...new Set([input.multisig, vault, ...instructions.flatMap((ix) => ix.keys.map((k) => k.pubkey))])];
  forgetSharedReads();
  const { accounts, read } = await rpc.readVerified(addresses, { commitment: "confirmed", minContextSlot });
  const [a, b] = read.endpoints;
  if (!read.match || !a || !b || !checkEndpointPair(a, b).ok) throw new EndpointMismatchError();
  if (accounts.length !== addresses.length || read.accounts.length !== addresses.length ||
      addresses.some((address, i) => {
        const info = accounts[i];
        const proof = read.accounts[i];
        return proof?.address !== address || !Number.isSafeInteger(proof.slot) || proof.slot < minContextSlot ||
          (info !== null && (info?.address !== address || info.slot !== proof.slot)) ||
          proof.dataHash !== sha256Hex(verifiedReadPreimage(info ? fromB64(info.dataB64) : null));
      })) throw new ImportStop("missing", "Account data is incomplete or out of date. Refresh and try again.");
  if (!accounts[0]) throw new ImportStop("missing", "This squadron could not be found.");
  const squadron = squadronSnapshot(accounts[0], [], [input.vaultIndex]);
  if (!squadron.vaults.some((v) => v.index === input.vaultIndex && v.address === vault))
    throw new ImportStop("vaultMismatch", "The selected vault does not match this squadron.");
  if (!squadron.members.some((m) => m.key === input.creator && m.initiate))
    throw new ImportStop("notMember", "Connect a wallet with permission to create proposals.");
  const get = (address: Address) => accounts[addresses.indexOf(address)] ?? null;
  const source = get(vault);
  if (source && (source.executable || source.dataB64 || source.owner !== SYSTEM))
    throw new ImportStop("unsupported", "The selected vault cannot authorize this transfer.");
  const recipients: Recipient[] = [];
  try {
    actions.forEach((action, i) => {
      if (action.kind === "transfer") recipients.push(inspectTransfer(action, instructions[i]!, instructions, get, vault, input.multisig));
    });
  } catch (error) {
    throw new ImportStop("unsupported", error instanceof Error ? error.message : "Check the recipient accounts.");
  }
  const mints = new Set(actions.flatMap((a) => a.kind === "transfer" && a.asset.mint !== "SOL" ? [a.asset.mint] : []));
  const state = accounts.map((info) => {
    if (!info) return null;
    // A mint's circulating supply can move between slots. Bind the authorities, decimals and all other bytes.
    const data = mints.has(info.address) ? b64(fromB64(info.dataB64).fill(0, 36, 44)) : info.dataB64;
    return [info.address, info.owner, info.lamports, data, info.executable];
  });
  const stateHash = sha256Hex(new TextEncoder().encode(JSON.stringify([read.endpoints, state])));
  const plan: InnerPlan = { vaultIndex: input.vaultIndex, instructions, lookupTables: [], ephemeralSigners: 0, actions };
  return { input: { ...input }, analysis, plan, recipients, stateHash, read, squadron };
}

async function requireCurrent(rpc: Rpc, input: ImportInput, planned: PlannedImport, alsoApprove: boolean) {
  const original = planned.input;
  if (input.multisig !== original.multisig || input.vaultIndex !== original.vaultIndex ||
      input.creator !== original.creator || input.reviewedVault !== original.reviewedVault) changed();
  const floor = Math.max(0, ...planned.read.accounts.map((entry) => entry.slot));
  const current = await planImport(rpc, input, planned.analysis, floor);
  if (current.stateHash !== planned.stateHash || JSON.stringify(current.recipients) !== JSON.stringify(planned.recipients) ||
      JSON.stringify(current.plan) !== JSON.stringify(planned.plan) || current.squadron.transactionIndex !== planned.squadron.transactionIndex)
    changed();
  if (alsoApprove && !current.squadron.members.some((m) => m.key === input.creator && m.vote))
    throw new ImportStop("notMember", "This wallet can propose without approving. Turn off approval.");
  return current;
}

export async function simulateImport(rpc: Rpc, planned: PlannedImport, feePayer: Address): Promise<SimulationCheck> {
  if (planned.input.creator !== feePayer) changed();
  const created = creationAccounts(planned.recipients);
  const { vault, message, actions, instructions } = planned.analysis;
  const payments = actions.filter(action => action.kind === "transfer");
  const targets = new Set([vault, ...created]);
  for (const payment of payments) if (payment.asset.mint === "SOL") targets.add(payment.to);

  // Keep the post-simulation bytes from the very same call that yields the balance
  // deltas. A matching token credit alone cannot tell us who would own the account.
  const post = new Map<Address, AccountInfo>();
  const measured: Rpc = {
    ...rpc,
    getLatestBlockhash: rpc.getLatestBlockhash.bind(rpc),
    readVerified: rpc.readVerified.bind(rpc),
    async simulate(tx, options) {
      const result = await rpc.simulate(tx, options);
      for (const item of result.accounts ?? []) if (item) post.set(item.address, item);
      return result;
    },
  };
  const check = await simulateInnerAsVault(measured, {
    vault, feePayer, message, encoding: "compact",
    // A native transfer and ATA rent share the same SOL source. Measure all native
    // balances together and require the exact per-address equation below.
    actions: created.length ? payments.filter(p => p.asset.mint !== "SOL") : payments,
    balances: created.length ? [...targets].map(account => ({ account, asset: { mint: "SOL", decimals: 9 } })) : [],
    read: planned.read,
  });
  if (check.verdict !== "confirmed") return check;
  const contradicted = (): SimulationCheck => ({ ...check, verdict: "contradicted" });
  const sol = check.diffs.find(d => d.account === vault && d.asset.mint === "SOL");
  if (sol && compare(sol.after, VAULT_RESERVE_LAMPORTS) < 0)
    return { ...check, verdict: "unconfirmed", reason: "insufficientFunds" };
  if (created.length && !nativeEffectsMatch(check, vault, payments, created)) return contradicted();
  let index = 0;
  for (const [i, action] of actions.entries()) {
    if (action.kind !== "transfer") continue;
    const dest = planned.recipients[index++];
    const recipient = post.get(action.to);
    if (!dest || dest.account !== action.to || !recipient) return contradicted();
    if (action.asset.mint === "SOL") {
      if (!systemDestination(recipient) || dest.owner !== action.to) return contradicted();
    } else {
      const source = post.get(action.from);
      const program = instructions[i]!.programId;
      if (!source || accountOwner(source, program, action.asset.mint) !== vault ||
          accountOwner(recipient, program, action.asset.mint) !== dest.owner) return contradicted();
    }
  }
  return index === planned.recipients.length ? check : contradicted();
}

function intentFor(input: ImportInput, planned: PlannedImport, alsoApprove: boolean): SignIntent {
  return {
    action: alsoApprove ? "vault.createAndApprove" : "vault.create",
    multisig: input.multisig, vaultIndex: input.vaultIndex,
    transactionIndex: (BigInt(planned.squadron.transactionIndex) + 1n).toString(),
    payloadHash: planned.analysis.payloadHash,
  };
}

export type PrepareResult = { ok: true; value: PreparedTransfer } | { ok: false; refusal: TxRefusal } | { ok: false; stop: ImportStop };

/**
 * Builds the proposal transaction and checks it against the intent made from what the screen
 * showed: the multisig, the vault, the next index (read again here) and the hash of the message
 * the screen decoded. The prepared bytes are never the source of any field of the intent.
 */
export async function prepareImport(rpc: Rpc, input: ImportInput, planned: PlannedImport, alsoApprove: boolean): Promise<PrepareResult> {
  const current = await requireCurrent(rpc, input, planned, alsoApprove);
  let built;
  try {
    built = await createSquadsWriteBuilders(rpc).createProposal({ multisig: input.multisig, creator: input.creator, plan: current.plan, alsoApprove });
  } catch (error) {
    // The Squads buffer holds 10,128 bytes of inner message; beyond that nothing can carry it.
    if (error instanceof Error && /10128/.test(error.message)) return { ok: false, stop: new ImportStop("tooLarge", "This does not fit one transaction.") };
    throw error;
  }
  const prepared = built[0];
  if (built.length !== 1 || !prepared) return { ok: false, stop: new ImportStop("tooLarge", "This does not fit one transaction.") };
  const intent = intentFor(input, current, alsoApprove);
  const result = verifyPrepared(prepared, input.creator, intent);
  if (!result.ok) return { ok: false, refusal: result.refusal };
  const value = { prepared, checked: result.tx, intent };
  if (wireSize(value) > PACKET_DATA_SIZE) return { ok: false, stop: new ImportStop("tooLarge", "This does not fit one transaction.") };
  if (!carriedActions(value, current)) changed();
  const proposalRent = await proposalDeposit(rpc, input, current, prepared).catch(rentError);
  return { ok: true, value: { ...value, proposalRent, wireHash: sha256Hex(value.checked.bytes) } };
}

function rentError(error: unknown): never {
  if (error instanceof SendStop) throw new ImportStop("changed", error.message);
  throw error;
}

/** The hold can outlive the proposal, account state or simulation. Verify everything again before the wallet. */
export async function recheckImport(
  rpc: Rpc, input: ImportInput, planned: PlannedImport, alsoApprove: boolean,
  reviewed: SimulationCheck, value: PreparedTransfer, broadcast?: BroadcastPairClients,
): Promise<void> {
  if (reviewed.scope !== "innerAsVault" || reviewed.verdict !== "confirmed" ||
      sha256Hex(value.checked.bytes) !== value.wireHash || b64(value.checked.bytes) !== value.prepared.txB64)
    changed("Simulate as the vault again.");
  forgetSharedReads();
  const latest = await simulateImport(rpc, planned, input.creator);
  if (latest.scope !== "innerAsVault" || latest.verdict !== "confirmed" || JSON.stringify(latest.diffs) !== JSON.stringify(reviewed.diffs))
    changed("The simulation changed or could not be verified. Review again.");
  if (await proposalDeposit(rpc, input, planned, value.prepared).catch(rentError) !== value.proposalRent)
    changed("The proposal rent changed. Review the payments again.");
  if (broadcast && (await broadcast.checkBlockhashExpiry(value.prepared.lastValidBlockHeight)).state !== "valid")
    changed("The proposal may have expired. Review again for a new blockhash.");
  const current = await requireCurrent(rpc, input, planned, alsoApprove);
  const intent = intentFor(input, current, alsoApprove);
  const verified = verifyPrepared(value.prepared, input.creator, intent);
  if (!verified.ok || JSON.stringify(value.intent) !== JSON.stringify(intent) ||
      sha256Hex(verified.tx.bytes) !== value.wireHash ||
      !carriedActions({ ...value, checked: verified.tx }, current)) changed();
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
  if (!sameInstructions(decompileStoredMessage(bytes, { encoding: "compact" }), planned.analysis.instructions)) return null;
  const decoded = decodeStoredMessage(bytes, { encoding: "compact" });
  return JSON.stringify(decoded.actions) === JSON.stringify(planned.analysis.actions) ? decoded : null;
}

/** The transaction's size on the wire, in bytes. */
export function wireSize(prepared: Prepared): number {
  return Uint8Array.from(atob(prepared.prepared.txB64), (c) => c.charCodeAt(0)).length;
}

/** An already-signed imported proposal held until confirmed, failed, or proven expired on both endpoints. */
export interface PendingImport {
  readonly value: Prepared;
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
