/** Only independently decoded, simulated transfers can be proposed. No imported signature is used. */
import { TransactionMessage } from "@solana/web3.js";
import type { VersionedMessage } from "@solana/web3.js";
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
import { forgetSharedReads } from "@opensquadron/solana";
import { VAULT_RESERVE_LAMPORTS } from "../send/model.ts";
import { readWire } from "./parse.ts";
import type { Pasted } from "./parse.ts";
import { lookupIds, lookupPayload, LOOKUP_CHANGED, readBatch, resolveLookups, sameLookups } from "./lookups.ts";
import type { LookupProof } from "./lookups.ts";
import { ImportStop } from "./stops.ts";
import { readTokenAccount, fromB64, inspectTransfer, restrictionFor, sameInstructions, SYSTEM, systemDestination } from "./review.ts";
import type { Recipient } from "./review.ts";
import { creationAccounts, nativeEffectsMatch } from "./payments.ts";

export { EndpointMismatchError, PACKET_DATA_SIZE, ImportStop };
export type { StopCode } from "./stops.ts";

const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";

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
  lookups?: LookupProof;
  lookupPayloadHash?: string;
}

export interface PendingLookup {
  requiresLookup: true;
  source: Uint8Array;
  sourceHash: string;
  count: number;
}

/** The unsigned website or paste is the only source of table references. */
export function startAnalysis(pasted: Extract<Pasted, { kind: "ok" }>, multisig: Address, vaultIndex: number): Analysis | PendingLookup {
  const { message } = pasted;
  if (!message.addressTableLookups.length) return analyse(message, multisig, vaultIndex);
  if (pasted.signatures) throw new ImportStop("lookupTables", "Ask for an unsigned lookup transaction.");
  const ids = lookupIds(message, vaultPda(multisig, vaultIndex), multisig);
  const source = Uint8Array.from(message.serialize());
  return { requiresLookup: true, source, sourceHash: sha256Hex(source), count: ids.length };
}

function originalMessage({ source, sourceHash }: Pick<Analysis, "source" | "sourceHash">) {
  const parsed = readWire(source);
  if (parsed?.envelope !== "message" || sha256Hex(parsed.bytes) !== sourceHash) changed();
  return parsed.message;
}

/** Resolve once to discover the complete account list. The planner reads the tables
 * again together with every account before these instructions can be reviewed. */
export async function resolveSource(rpc: Rpc, input: ImportInput, pending: PendingLookup) {
  const message = originalMessage(pending);
  const ids = lookupIds(message, vaultPda(input.multisig, input.vaultIndex), input.multisig);
  if (ids.length !== pending.count || !ids.length) changed();
  const batch = await readBatch(rpc, ids, 0, true);
  const proof = resolveLookups(message, input.multisig, ids, batch);
  return analyseResolved(message, input.multisig, input.vaultIndex, proof);
}

/** The instructions of the pasted message as a vault would run them. Throws `ImportStop`. */
export function analyse(message: VersionedMessage, multisig: Address, vaultIndex: number): Analysis {
  return analyseResolved(message, multisig, vaultIndex);
}

function analyseResolved(message: VersionedMessage, multisig: Address, vaultIndex: number, lookups?: LookupProof): Analysis {
  if (!!message.addressTableLookups.length !== !!lookups)
    throw new ImportStop("lookupTables", "Verify the address lookup tables with both RPC providers.");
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
  const decompiled = TransactionMessage.decompile(message, { addressLookupTableAccounts: lookups?.tables ?? [] });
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
  const restriction = restrictionFor(instructions, decoded.actions, vault, multisig);
  if (lookups && restriction) throw new ImportStop("unsupported", restriction);
  const compact = compactMessage(vault, instructions);
  const lookupPayloadHash = lookups && lookupPayload(vault, instructions, lookups);
  if (!sameInstructions(instructions, decompileStoredMessage(compact, { encoding: "compact" })))
    throw new ImportStop("malformed", "The vault cannot preserve these instruction permissions.");
  return {
    vault, source, sourceHash: sha256Hex(source), feePayer,
    restriction, ...(lookups && { lookups }), ...(lookupPayloadHash && { lookupPayloadHash }),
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

function checkAnalysis(input: ImportInput, analysis: Analysis, message: VersionedMessage, proof?: LookupProof): Analysis {
  if (!sameLookups(analysis.lookups, proof)) changed(LOOKUP_CHANGED);
  const current = analyseResolved(message, input.multisig, input.vaultIndex, proof);
  if (current.sourceHash !== analysis.sourceHash || current.sourceHash !== sha256Hex(analysis.source)) changed();
  if (current.lookupPayloadHash !== analysis.lookupPayloadHash) changed(LOOKUP_CHANGED);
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
  const message = originalMessage(original);
  const vault = vaultPda(input.multisig, input.vaultIndex);
  const ids = lookupIds(message, vault, input.multisig);
  if (!!ids.length !== !!original.lookups) changed(LOOKUP_CHANGED);
  const candidate = ids.length ? original : checkAnalysis(input, original, message);
  const addresses = [...new Set([input.multisig, vault, ...candidate.instructions.flatMap((ix) => ix.keys.map((k) => k.pubkey))])];
  if (ids.some(id => addresses.includes(id))) changed(LOOKUP_CHANGED);
  const batch = await readBatch(rpc, [...addresses, ...ids], Math.max(minContextSlot, original.lookups?.slot ?? 0), !!ids.length);
  const proof = ids.length ? resolveLookups(message, input.multisig, ids, batch, addresses.length) : undefined;
  const analysis = proof ? checkAnalysis(input, original, message, proof) : candidate;
  const { instructions, actions } = analysis;
  const { accounts, read } = batch;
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
  const stateHash = sha256Hex(new TextEncoder().encode(JSON.stringify([read.endpoints, analysis.sourceHash, state])));
  const plan: InnerPlan = { vaultIndex: input.vaultIndex, instructions,
    lookupTables: analysis.lookupPayloadHash ? ids : [], ephemeralSigners: 0, actions };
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
    lookupTables: planned.analysis.lookupPayloadHash ? planned.analysis.lookups!.tables : [],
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
      if (!source) return contradicted();
      try {
        const from = readTokenAccount(source, program, action.asset.mint);
        const to = readTokenAccount(recipient, program, action.asset.mint);
        if (from.owner !== vault || to.owner !== dest.owner ||
            from.immutableOwner !== (dest.token2022?.sourceImmutable ?? false) ||
            to.immutableOwner !== (dest.token2022?.destinationImmutable ?? false)) return contradicted();
      } catch { return contradicted(); }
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

/** Only the two locally derived encodings can match the wallet transaction. */
function verifyPlan(input: ImportInput, planned: PlannedImport, alsoApprove: boolean, prepared: Prepared["prepared"]) {
  const intent = intentFor(input, planned, alsoApprove);
  const result = verifyPrepared(prepared, input.creator, intent);
  if (result.ok || !planned.analysis.lookupPayloadHash) return { intent, result };
  const compressed = { ...intent, payloadHash: planned.analysis.lookupPayloadHash };
  return { intent: compressed, result: verifyPrepared(prepared, input.creator, compressed) };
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
  const { intent, result } = verifyPlan(input, current, alsoApprove, prepared);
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
  // Resolve before using a possibly old lookup in simulation and once more as the
  // final read before wallet handoff or broadcast. Both must still match the review.
  const bound = planned.analysis.lookups ? await requireCurrent(rpc, input, planned, alsoApprove) : planned;
  const latest = await simulateImport(rpc, bound, input.creator);
  if (latest.scope !== "innerAsVault" || latest.verdict !== "confirmed" || JSON.stringify(latest.diffs) !== JSON.stringify(reviewed.diffs))
    changed("The simulation changed or could not be verified. Review again.");
  if (await proposalDeposit(rpc, input, bound, value.prepared).catch(rentError) !== value.proposalRent)
    changed("The proposal rent changed. Review the payments again.");
  if (broadcast && (await broadcast.checkBlockhashExpiry(value.prepared.lastValidBlockHeight)).state !== "valid")
    changed("The proposal may have expired. Review again for a new blockhash.");
  const current = await requireCurrent(rpc, input, bound, alsoApprove);
  const { intent, result: verified } = verifyPlan(input, current, alsoApprove, value.prepared);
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
  const hash = sha256Hex(bytes);
  if (hash !== prepared.intent.payloadHash ||
      (hash !== planned.analysis.payloadHash && hash !== planned.analysis.lookupPayloadHash)) return null;
  const options = { encoding: "compact" as const, lookupTables: planned.analysis.lookups?.tables ?? [] };
  if (!sameInstructions(decompileStoredMessage(bytes, options), planned.analysis.instructions)) return null;
  const decoded = decodeStoredMessage(bytes, options);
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
