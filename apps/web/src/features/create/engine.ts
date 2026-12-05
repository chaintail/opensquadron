/**
 * The signing-path half of S04: read the creation fee from ProgramConfig on two endpoints, build the
 * creation on this device, check it with `verifyPrepared` against an intent made from the arguments the
 * screen showed, decode what the bytes carry and compare it with the form, and only then hand the bytes
 * to the wallet. Nothing here reads a server.
 *
 * The create key is drawn inside the builder and never returned. It is the one thing the form cannot
 * show, so the squadron's address is derived from the second signer slot of the built transaction and
 * `verifyPrepared` refuses any transaction whose multisig is not that key's derivation. Change request:
 * the builder returns the create key's public key, so the intent can name the address before the build.
 */
import { VersionedTransaction } from "@solana/web3.js";
import type { Address, CreateSquadronArgs, PreparedTx, ReadOptions, Rpc, SignatureStatus, SignIntent } from "@opensquadron/contracts";
import type { BlockhashExpiryDecision } from "@opensquadron/solana";
import { EndpointMismatchError } from "@opensquadron/decode";
import { rawToExact } from "@opensquadron/ui-web";
import { createSquadsCreateBuilders } from "@opensquadron/squads";
import { programConfigPda, SQUADS_PROGRAM_ID, sha256Hex, vaultPda, verifyPrepared } from "@opensquadron/txcheck";
import type { CheckedTx, TxRefusal } from "@opensquadron/txcheck";
import { isEndpointBehindError } from "../../data/live/index.ts";
import { multisigOf, shownHash } from "./model.ts";

export { EndpointMismatchError };

/** The device's `Rpc` plus confirmation and two-endpoint expiry helpers `packages/solana` adds. */
export type DeviceRpc = Rpc & {
  confirm(signature: string, o?: { lastValidBlockHeight?: number; timeoutMs?: number }): Promise<SignatureStatus>;
  checkBlockhashExpiry?(lastValidBlockHeight: number, o?: ReadOptions): Promise<BlockhashExpiryDecision>;
};

export class CreateStop extends Error {
  readonly code: "unfunded" | "tooLarge" | "failed";
  constructor(code: CreateStop["code"], message: string) {
    super(message);
    this.name = "CreateStop";
    this.code = code;
  }
}

function fromB64(text: string): Uint8Array {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export function toBase64(tx: VersionedTransaction): string {
  let s = "";
  for (const b of tx.serialize()) s += String.fromCharCode(b);
  return btoa(s);
}

export function toTransaction(prepared: PreparedTx): VersionedTransaction {
  return VersionedTransaction.deserialize(fromB64(prepared.txB64));
}

// ---------- the creation fee ----------

/** `sha256("account:ProgramConfig")` first 8 bytes, as the Squads program writes them. */
const CONFIG_TAG = sha256Hex(new TextEncoder().encode("account:ProgramConfig")).slice(0, 16);
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

export interface Fee {
  lamports: string;
  /** The fee as an exact decimal of SOL: "0.01". */
  sol: string;
  slot: number;
}

/** A two-endpoint read that stops when the endpoints are the same host or disagree. */
async function verifiedRead(rpc: Rpc, addresses: Address[]) {
  const result = await rpc.readVerified(addresses, { commitment: "confirmed" });
  const [a, b] = result.read.endpoints;
  if (!result.read.match || !a || !b || a === b) throw new EndpointMismatchError();
  return result;
}

/** The creation fee in ProgramConfig, read on both endpoints. A mismatch is `EndpointMismatchError`. */
export async function readCreationFee(rpc: Rpc): Promise<Fee> {
  const { accounts } = await verifiedRead(rpc, [programConfigPda()]);
  const info = accounts[0];
  if (!info || info.owner !== SQUADS_PROGRAM_ID) throw new Error("ProgramConfig was not found.");
  const data = fromB64(info.dataB64);
  if (data.length < 88 || hex(data.subarray(0, 8)) !== CONFIG_TAG) throw new Error("ProgramConfig has an unexpected layout.");
  // Layout: tag 8, authority 32, multisig_creation_fee u64 at 40, treasury 32.
  const lamports = new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(40, true).toString();
  return { lamports, sol: rawToExact(lamports, 9), slot: info.slot };
}

// ---------- build and check ----------

export interface Prepared {
  prepared: PreparedTx;
  checked: CheckedTx;
  intent: SignIntent;
  /** The squadron the transaction creates, derived from its create key. */
  multisig: Address;
  /** The create key's signature, which the wallet must leave in place. */
  createSignature: Uint8Array;
}

export type PrepareResult = { ok: true; value: Prepared } | { ok: false; refusal: TxRefusal };

/** Mask bits as the program stores them. */
const mask = (m: { initiate: boolean; vote: boolean; execute: boolean }) => (m.initiate ? 1 : 0) | (m.vote ? 2 : 0) | (m.execute ? 4 : 0);

/**
 * What the checked bytes carry, compared with the form. True only when the transaction creates an
 * autonomous squadron with exactly these members, threshold, time lock and rent collector.
 */
export function carriesSquadron(checked: CheckedTx, args: CreateSquadronArgs, multisig: Address): boolean {
  const ix = checked.squads[0];
  if (checked.squads.length !== 1 || !ix || ix.name !== "multisig_create_v2" || ix.decoded.name !== "multisig_create_v2") return false;
  const a = ix.decoded.args;
  const wantCollector = args.rentCollector === "vault0" ? vaultPda(multisig, 0) : (args.rentCollector ?? null);
  return (
    a.configAuthority === null &&
    a.threshold === args.threshold &&
    a.timeLock === (args.timeLockSec ?? 0) &&
    a.rentCollector === wantCollector &&
    a.members.length === args.members.length &&
    a.members.every((m, i) => {
      const want = args.members[i];
      return want !== undefined && m.key === want.key && m.mask === mask(want);
    })
  );
}

/**
 * Builds the creation transaction and checks it against the form. The intent's hash is of the
 * arguments as the screen showed them; the multisig is the derivation of the device's own create key.
 */
export async function prepareCreation(rpc: Rpc, args: CreateSquadronArgs): Promise<PrepareResult> {
  let prepared: PreparedTx;
  try {
    prepared = await createSquadsCreateBuilders(rpc).createSquadron(args);
  } catch (error) {
    if (error instanceof EndpointMismatchError || isEndpointBehindError(error)) throw error;
    const text = error instanceof Error ? error.message : "";
    if (
      (error instanceof Error && error.name === "SigningReadError") ||
      /Signing read mismatch|two independent endpoints must agree/i.test(text)
    ) {
      throw new EndpointMismatchError();
    }
    if (/Insufficient funds|creator account/i.test(text)) throw new CreateStop("unfunded", text);
    if (/1232-byte/.test(text)) throw new CreateStop("tooLarge", text);
    throw new CreateStop("failed", text);
  }
  const [creator, createKey] = prepared.requiredSigners;
  if (prepared.requiredSigners.length !== 2 || creator !== args.creator || createKey === undefined) {
    throw new CreateStop("failed", "The transaction needs signers the form did not name.");
  }
  const multisig = multisigOf(createKey);
  const intent: SignIntent = { action: "squadron.create", multisig, vaultIndex: null, transactionIndex: null, payloadHash: shownHash(args, multisig) };
  const result = verifyPrepared(prepared, args.creator, intent);
  if (!result.ok) return { ok: false, refusal: result.refusal };
  const tx = toTransaction(prepared);
  const createSignature = tx.signatures[1];
  if (!createSignature || createSignature.every((b) => b === 0)) throw new CreateStop("failed", "The create key did not sign.");
  return { ok: true, value: { prepared, checked: result.tx, intent, multisig, createSignature } };
}

/** True when the wallet returned the very message that was checked, with the create key's signature in place. */
export function sameMessage(value: Prepared, signed: VersionedTransaction): boolean {
  const a = toTransaction(value.prepared).message.serialize();
  const b = signed.message.serialize();
  const slot = signed.signatures[1];
  return a.length === b.length && a.every((x, i) => x === b[i]) && slot !== undefined && slot.length === value.createSignature.length && slot.every((x, i) => x === value.createSignature[i]);
}
