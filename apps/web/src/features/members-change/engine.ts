/**
 * The signing-path half of the change flow: read the squadron from two endpoints, find the spending
 * limits it holds from the same two endpoints, build the config proposal on this device, and check
 * it with `verifyPrepared` against an intent made from what the screen showed. Nothing here reads a
 * server (AGENTS.md, two paths).
 *
 * Order (PLAN 3.3): the squadron account and the limit accounts are read from both endpoints and
 * must agree; the screen shows the actions and their before and after; the builder makes the
 * transaction; `verifyPrepared` compares its payload with the hash of the actions that were shown;
 * the actions are decoded again from the checked bytes and must be those shown; only then does the
 * hold unlock.
 */
import { grantProblem } from "../../data/live/agentAuthority.ts";
import { VersionedTransaction } from "@solana/web3.js";
import type { AccountInfo, Address, ConfigAction, PreparedTx, Rpc, SignIntent, SignatureStatus, SquadronSnapshot } from "@opensquadron/contracts";
import { EndpointMismatchError } from "@opensquadron/decode";
import { checkEndpointPair, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from "@opensquadron/solana";
import { createSquadsConfigBuilders, loadSpendingLimitsVerified, spendingLimitPda, squadronSnapshot } from "@opensquadron/squads";
import { sha256Hex, verifyPrepared } from "@opensquadron/txcheck";
import type { CheckedTx, TxRefusal } from "@opensquadron/txcheck";
import { broadcastTransaction } from "../../data/live/broadcast.ts";
import type { BroadcasterConfig, BroadcastPairClients, BroadcastResult } from "../../data/live/broadcast.ts";
import { encodeConfigActions } from "./borsh.ts";
import { withCleanup } from "./model.ts";
import { isEndpointDisagreement } from "../sign/engine.ts";

export { EndpointMismatchError };

/** The device's `Rpc` plus the confirmation helper `packages/solana` adds. */
export type DeviceRpc = Rpc & {
  confirm(signature: string, o?: { lastValidBlockHeight?: number; timeoutMs?: number }): Promise<SignatureStatus>;
};

/**
 * What the device reads and signs with. `rpc` reads from both endpoints; `readers` are the same two
 * endpoints, one client each, for the discovery of spending limits (the builder requires them when a
 * proposal removes a member, and their endpoints must be those of the verified read).
 */
export interface Device {
  rpc: DeviceRpc;
  readers: readonly [Rpc, Rpc];
  /** Optional single-attempt endpoint pair for the shared web broadcaster. */
  broadcast?: BroadcastPairClients;
  multisig: Address;
}

/** What the screen knows that the chain does not store: which keys are agents, which vaults exist. */
export interface Known {
  agentKeys: readonly Address[];
  vaultIndexes: readonly number[];
}

export class ChangeStop extends Error {
  readonly code: "missing" | "changed" | "tooLarge" | "carries";
  constructor(code: ChangeStop["code"], message: string) {
    super(message);
    this.name = "ChangeStop";
    this.code = code;
  }
}

const trim = (endpoint: string) => endpoint.replace(/\/+$/, "");

/** Match the two independent Settings endpoints and the presence-tagged receipts from readVerified. */
export async function verifiedAccounts(device: Device, keys: Address[], minContextSlot = 0): Promise<(AccountInfo | null)[]> {
  const { accounts, read } = await device.rpc.readVerified(keys, { minContextSlot, commitment: "confirmed" });
  const [first, second] = read.endpoints.map(trim);
  const pinned = device.readers.map((r) => trim(r.endpoint)).sort();
  if (!read.match || !first || !second || read.endpoints.length !== 2 || !checkEndpointPair(first, second).ok ||
      pinned.join("\n") !== [first, second].sort().join("\n") ||
      accounts.length !== keys.length || read.accounts.length !== keys.length) throw new EndpointMismatchError();
  for (const [i, key] of keys.entries()) {
    const info = accounts[i];
    const receipt = read.accounts[i];
    const bytes = info ? fromB64(info.dataB64) : new Uint8Array();
    const tagged = new Uint8Array(bytes.length + 1);
    tagged[0] = info ? 1 : 0;
    tagged.set(bytes, 1);
    if (info === undefined || !receipt || receipt.address !== key || !Number.isSafeInteger(receipt.slot) ||
        receipt.slot < minContextSlot || receipt.dataHash !== sha256Hex(tagged) ||
        (info && (info.address !== key || info.slot !== receipt.slot))) throw new EndpointMismatchError();
  }
  return accounts;
}

/** Both account discovery lists must agree, followed by a dual read of every limit they name. */
export async function readState(device: Device, known: Known, minContextSlot = 0): Promise<SquadronSnapshot> {
  const [info] = await verifiedAccounts(device, [device.multisig], minContextSlot);
  if (!info) throw new ChangeStop("missing", "The squadron account does not exist.");
  try {
    const limits = await loadSpendingLimitsVerified(device.rpc, device.readers, device.multisig, info.slot);
    return squadronSnapshot(info, limits, [...known.vaultIndexes], [...known.agentKeys]);
  } catch (error) {
    if (isEndpointDisagreement(error)) throw new EndpointMismatchError();
    throw error;
  }
}

/** On-chain permissions, proposal index and exact limit state must still match the review. */
export function sameControlState(a: SquadronSnapshot, b: SquadronSnapshot): boolean {
  const state = ({ slot: _slot, ...snapshot }: SquadronSnapshot) => JSON.stringify(snapshot);
  return state(a) === state(b);
}

export const NATIVE_SOL = "11111111111111111111111111111111";
export function mintPrecision(info: AccountInfo, mint: Address): number {
  const data = Uint8Array.from(atob(info.dataB64), (ch) => ch.charCodeAt(0));
  const legacy = info.owner === TOKEN_PROGRAM;
  const extensions = info.owner === TOKEN_2022_PROGRAM;
  if (info.address !== mint || info.executable || (!legacy && !extensions) || data[45] !== 1 ||
      (data.length !== 82 && !(extensions && data.length >= 166 && data[165] === 1))) {
    throw new ChangeStop("changed", "The token mint is invalid or uninitialized.");
  }
  return data[44]!;
}

export interface CreateInput {
  /** The connected key: fee payer, creator and rent payer. */
  creator: Address;
  /** What the person entered. */
  entered: readonly ConfigAction[];
  /** What the screen showed: the entered actions and the cleanup. The intent's hash covers this list. */
  shown: readonly ConfigAction[];
  alsoApprove: boolean;
  /** The exact unit shown for a new spending cap, validated from the mint before signing. */
  precision?: { mint: Address; decimals: number };
}

export interface Prepared {
  state: SquadronSnapshot;
  debitLamports: string;
  prepared: PreparedTx;
  checked: CheckedTx;
  intent: SignIntent;
  /** The actions decoded from the checked bytes. */
  carried: ConfigAction[];
}

export type PrepareResult = { ok: true; value: Prepared } | { ok: false; refusal: TxRefusal } | { ok: false; stop: ChangeStop };

/** A config action as the checked bytes carry it, in the contract's shape. */
export function fromArgs(a: Extract<CheckedTx["squads"][number]["decoded"], { name: "config_transaction_create" }>["args"]["actions"][number]): ConfigAction {
  switch (a.op) {
    case "AddMember":
      return { op: "addMember", newMember: { key: a.newMember.key, initiate: (a.newMember.mask & 1) !== 0, vote: (a.newMember.mask & 2) !== 0, execute: (a.newMember.mask & 4) !== 0 } };
    case "RemoveMember":
      return { op: "removeMember", oldMember: a.oldMember };
    case "ChangeThreshold":
      return { op: "changeThreshold", newThreshold: a.newThreshold };
    case "SetTimeLock":
      return { op: "setTimeLock", newTimeLock: a.newTimeLock };
    case "AddSpendingLimit":
      return {
        op: "addSpendingLimit", createKey: a.createKey, vaultIndex: a.vaultIndex, mint: a.mint === "11111111111111111111111111111111" ? "SOL" : a.mint,
        amount: a.amount.toString(), period: (["oneTime", "day", "week", "month"] as const)[a.period] ?? "oneTime", members: a.members, destinations: a.destinations,
      };
    case "RemoveSpendingLimit":
      return { op: "removeSpendingLimit", spendingLimit: a.spendingLimit };
    case "SetRentCollector":
      return { op: "setRentCollector", newRentCollector: a.newRentCollector };
  }
}

/**
 * Builds the proposal transaction and checks it against the intent made from what the screen showed:
 * the multisig of the route, the next index (read again here) and the hash of the actions shown. The
 * squadron is read again first; if the cleanup it needs is no longer the list that was shown, nothing
 * is built.
 */
export async function prepareCreate(device: Device, known: Known, input: CreateInput, reviewed?: SquadronSnapshot): Promise<PrepareResult> {
  const fresh = await readState(device, known, reviewed?.slot);
  if (reviewed && !sameControlState(reviewed, fresh)) return { ok: false, stop: new ChangeStop("changed", "The account or a spending limit changed. Refresh and review it again.") };
  await validateTerms(device, fresh, input, known);
  const again = withCleanup(input.entered, fresh);
  if (JSON.stringify(again) !== JSON.stringify(input.shown)) return { ok: false, stop: new ChangeStop("changed", "The squadron changed since it was shown.") };
  const index = (BigInt(fresh.transactionIndex) + 1n).toString();
  const builders = createSquadsConfigBuilders(device.rpc, device.readers);
  let prepared: PreparedTx;
  try {
    prepared = await builders.createConfigProposal({ multisig: device.multisig, creator: input.creator, actions: [...input.shown], alsoApprove: input.alsoApprove });
  } catch (error) {
    // The builder reads the squadron and its limits again from both endpoints; a disagreement there
    // is the same Stop, by the rule the sign sheet uses.
    if (isEndpointDisagreement(error)) throw new EndpointMismatchError();
    throw error;
  }
  const intent: SignIntent = {
    action: input.alsoApprove ? "config.createAndApprove" : "config.create",
    multisig: device.multisig,
    vaultIndex: null,
    transactionIndex: index,
    payloadHash: sha256Hex(encodeConfigActions(input.shown)),
  };
  const result = verifyPrepared(prepared, input.creator, intent);
  if (!result.ok) return { ok: false, refusal: result.refusal };
  const create = result.tx.squads.find((s) => s.decoded.name === "config_transaction_create");
  if (!create || create.decoded.name !== "config_transaction_create") return { ok: false, stop: new ChangeStop("carries", "The proposal does not carry the change shown.") };
  const carried = create.decoded.args.actions.map(fromArgs);
  if (JSON.stringify(carried) !== JSON.stringify(input.shown)) return { ok: false, stop: new ChangeStop("carries", "The proposal does not carry the change shown.") };
  const debitLamports = await payerCost(device, prepared, input.creator, fresh.slot);
  return { ok: true, value: { prepared, checked: result.tx, intent, carried, debitLamports, state: fresh } };
}

/** Confirm the selected mint and intended allowance PDA, never a symbol from catalog metadata. */
async function validateTerms(device: Device, state: SquadronSnapshot, input: CreateInput, known: Known) {
  if (state.configAuthority !== null) throw new ChangeStop("changed", "This multisig has a config authority. Members cannot change its settings by proposal.");
  const signer = state.members.find((m) => m.key === input.creator);
  if (signer?.kind !== "human" || !signer.initiate || (input.alsoApprove && !signer.vote)) {
    throw new ChangeStop("changed", "The connected member cannot create this proposal.");
  }
  for (const action of input.shown) {
    if (action.op === "removeSpendingLimit" && !state.spendingLimits.some((l) => l.address === action.spendingLimit)) {
      throw new ChangeStop("changed", "This limit has already changed or been removed.");
    }
    if (action.op !== "addSpendingLimit") continue;
    if (!state.vaults.some((v) => v.index === action.vaultIndex) || action.members.length === 0 ||
        action.createKey === NATIVE_SOL || action.destinations.includes(NATIVE_SOL) ||
        action.members.some((key) => !state.members.some((m) => m.key === key && m.kind === "human")) ||
        new Set(action.members).size !== action.members.length || new Set(action.destinations).size !== action.destinations.length ||
        !/^[1-9]\d*$/.test(action.amount) || BigInt(action.amount) > 18_446_744_073_709_551_615n || action.mint === NATIVE_SOL) {
      throw new ChangeStop("changed", "Review the cap, vault and authorized keys before proposing.");
    }
    const id = spendingLimitPda(device.multisig, action.createKey);
    const keys = action.mint === "SOL" ? [id] : [id, action.mint];
    const [limit, mint] = await verifiedAccounts(device, keys, state.slot);
    if (limit) throw new ChangeStop("changed", "This spending limit address is already in use. Start again.");
    const decimals = action.mint === "SOL" ? 9 : mint && mintPrecision(mint, action.mint);
    if (decimals == null || input.precision?.mint !== action.mint || input.precision.decimals !== decimals) {
      throw new ChangeStop("changed", "The mint or its precision changed. Review the token amount again.");
    }
  }
  // A new member may already be a registered agent even before appearing in the on-chain roster.
  const denied = grantProblem(input.shown, known.agentKeys);
  if (denied) throw new ChangeStop("changed", denied);
}

/** Simulate the exact final transaction on both endpoints, preserving its actual blockhash. */
async function payerCost(device: Device, tx: PreparedTx, payer: Address, minContextSlot: number): Promise<string> {
  const [before] = await verifiedAccounts(device, [payer], minContextSlot);
  if (!before || before.executable || before.owner !== NATIVE_SOL) throw new ChangeStop("missing", "The wallet needs a funded SOL account.");
  const costs = await Promise.all(device.readers.map(async (reader) => {
    const sim = await reader.simulate(tx.txB64, {
      commitment: "confirmed", sigVerify: false, replaceRecentBlockhash: false, accounts: [payer],
    });
    const after = sim.accounts?.[0];
    if (sim.err !== null || !after || after.address !== payer || after.owner !== before.owner ||
        after.executable || sim.slot < before.slot || after.slot !== sim.slot ||
        !Number.isSafeInteger(sim.unitsConsumed) || !sim.unitsConsumed || sim.unitsConsumed > tx.computeUnitLimit) {
      throw new ChangeStop("changed", "The wallet cost could not be confirmed. Refresh and check the wallet balance.");
    }
    const cost = BigInt(before.lamports) - BigInt(after.lamports);
    if (cost <= 0n) throw new ChangeStop("changed", "The wallet balance changed during simulation. Try again.");
    return cost.toString();
  }));
  if (costs[0] !== costs[1]) throw new EndpointMismatchError();
  return costs[0]!;
}

/** Hold-to-wallet boundary. A changed account, payload, blockhash or simulated cost starts over. */
export async function recheckCreate(device: Device, known: Known, input: CreateInput, value: Prepared): Promise<void> {
  const current = await readState(device, known, value.state.slot);
  const action = input.alsoApprove ? "config.createAndApprove" : "config.create";
  if (!sameControlState(current, value.state) || device.multisig !== value.intent.multisig ||
      value.intent.action !== action || value.intent.transactionIndex !== (BigInt(current.transactionIndex) + 1n).toString() ||
      sha256Hex(encodeConfigActions(input.shown)) !== value.intent.payloadHash ||
      !verifyPrepared(value.prepared, input.creator, value.intent).ok) {
    throw new ChangeStop("changed", "The reviewed proposal changed. Close this sheet and refresh.");
  }
  await validateTerms(device, current, input, known);
  const debit = await payerCost(device, value.prepared, input.creator, current.slot);
  if (debit !== value.debitLamports) throw new ChangeStop("changed", "The wallet cost changed. Review it again.");
}

// ---- the wallet step ----

function fromB64(text: string): Uint8Array {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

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
  let s = "";
  for (const b of tx.serialize()) s += String.fromCharCode(b);
  return btoa(s);
}

/** The review context remains in memory. Only the public receipt is persisted. */
export interface PendingConfig {
  readonly value: Prepared;
  readonly receipt: import("../send/receipt.ts").Submission;
  readonly receiptKey: string;
}

export interface BroadcastConfigOptions {
  readonly device: Device;
  readonly broadcastOptions?: Pick<BroadcasterConfig, "resendIntervalMs" | "pollIntervalMs" | "expiryPollIntervalMs" | "confirmTimeoutMs" | "now" | "sleep">;
  readonly signedB64: string;
  readonly signature?: string;
  readonly lastValidBlockHeight: number;
  readonly resumeOnly?: boolean;
  readonly signal?: AbortSignal;
}

/** Broadcasts (or resumes watching) a signed config proposal through the shared web broadcaster. */
export function broadcastPreparedConfig(options: BroadcastConfigOptions): Promise<BroadcastResult> {
  const { device, broadcastOptions, signedB64, signature, lastValidBlockHeight, resumeOnly = false, signal } = options;
  return broadcastTransaction({
    rpc: device.rpc,
    ...(device.broadcast ? { endpoints: device.broadcast.endpoints, checkBlockhashExpiry: device.broadcast.checkBlockhashExpiry } : {}),
    ...broadcastOptions,
    signed: resumeOnly ? "" : signedB64,
    ...(signature ? { signature } : {}),
    lastValidBlockHeight,
    resumeOnly,
    ...(signal ? { signal } : {}),
  });
}
