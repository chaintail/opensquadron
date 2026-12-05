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
import { VersionedTransaction } from "@solana/web3.js";
import type { AccountInfo, Address, ConfigAction, PreparedTx, Rpc, SignIntent, SignatureStatus, SquadronSnapshot } from "@opensquadron/contracts";
import { EndpointMismatchError } from "@opensquadron/decode";
import { SQUADS_PROGRAM_ID, accountFilters, createSquadsConfigBuilders, spendingLimitView, squadronSnapshot } from "@opensquadron/squads";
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

/**
 * The squadron and every spending limit it holds, as two independent endpoints agree on them. A
 * disagreement, or the same host twice, is `EndpointMismatchError`: a Stop that cannot be acknowledged.
 */
export async function readState(device: Device, known: Known): Promise<SquadronSnapshot> {
  const { accounts, read } = await device.rpc.readVerified([device.multisig], { commitment: "confirmed" });
  const [first, second] = read.endpoints.map(trim);
  if (!read.match || !first || !second || first === second) throw new EndpointMismatchError();
  const info = accounts[0];
  if (!info) throw new ChangeStop("missing", "The squadron account does not exist.");
  if (info.address !== device.multisig) throw new EndpointMismatchError();
  const pinned = device.readers.map((r) => trim(r.endpoint)).sort();
  if (pinned[0] !== [first, second].sort()[0] || pinned[1] !== [first, second].sort()[1]) throw new EndpointMismatchError();

  const lists = await Promise.all(
    device.readers.map((r) => r.getProgramAccounts(SQUADS_PROGRAM_ID, accountFilters("SpendingLimit", device.multisig), { minContextSlot: info.slot })),
  );
  const canonical = lists.map((list) =>
    list
      .slice()
      .sort((a, b) => a.address.localeCompare(b.address))
      .map((a): AccountInfo => ({ address: a.address, owner: a.owner, lamports: a.lamports, executable: a.executable, dataB64: a.dataB64, slot: 0 })),
  );
  if (JSON.stringify(canonical[0]) !== JSON.stringify(canonical[1])) throw new EndpointMismatchError();
  const addresses = (lists[0] ?? []).map((a) => a.address);
  if (new Set(addresses).size !== addresses.length) throw new EndpointMismatchError();
  const limits = (lists[0] ?? []).slice().sort((a, b) => a.address.localeCompare(b.address)).map((a) => spendingLimitView(a, device.multisig));
  return squadronSnapshot(info, limits, [...known.vaultIndexes], [...known.agentKeys]);
}

export interface CreateInput {
  /** The connected key: fee payer, creator and rent payer. */
  creator: Address;
  /** What the person entered. */
  entered: readonly ConfigAction[];
  /** What the screen showed: the entered actions and the cleanup. The intent's hash covers this list. */
  shown: readonly ConfigAction[];
  alsoApprove: boolean;
}

export interface Prepared {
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
export async function prepareCreate(device: Device, known: Known, input: CreateInput): Promise<PrepareResult> {
  const fresh = await readState(device, known);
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
  return { ok: true, value: { prepared, checked: result.tx, intent, carried } };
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

/** An already-signed config proposal held until confirmed, failed, or proven expired on both endpoints. */
export interface PendingConfig {
  readonly value: Prepared;
  readonly signedB64: string;
  readonly signature: string;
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
    signed: signedB64,
    ...(signature ? { signature } : {}),
    lastValidBlockHeight,
    resumeOnly,
    ...(signal ? { signal } : {}),
  });
}
