/**
 * The intent the sheet checks a transaction against: built only from what the sheet showed the
 * person, never from the prepared transaction. The route names the multisig and the index; the
 * device's two-endpoint read names the vault; the payload hash covers the exact bytes the sheet
 * decoded and rendered.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import type { Address, PreparedTx, Rpc, Sig, SignatureStatus, SignIntent, U64 } from "@opensquadron/contracts";
import { PACKET_DATA_SIZE, parseTransaction, sha256Hex, verifyPrepared } from "@opensquadron/txcheck";
import type { TxRefusal } from "@opensquadron/txcheck";
import { decodeBase58 } from "../../app/address.ts";
import type { SheetAction } from "./engine.ts";

/** What the sheet put on screen, and nothing else. */
export interface Shown {
  action: SheetAction;
  /** From the route the person opened. */
  multisig: Address;
  index: U64;
  /** From the device read; null for a config transaction. */
  vaultIndex: number | null;
  /** The bytes the sheet decoded and rendered. */
  payload: Uint8Array;
}

export function intentFor(shown: Shown): SignIntent {
  return {
    action: shown.action,
    multisig: shown.multisig,
    vaultIndex: shown.vaultIndex,
    transactionIndex: shown.index,
    payloadHash: sha256Hex(shown.payload),
  };
}

export type CheckResult = { ok: true; bytes: Uint8Array } | { ok: false; refusal: TxRefusal };

/**
 * The last check before the wallet opens. `transactionAccount` is the account this device read
 * from both endpoints; nothing here comes from `prepared` except the bytes under check.
 */
export function checkBeforeWallet(prepared: PreparedTx, connectedKey: Address, shown: Shown, transactionAccount: Uint8Array): CheckResult {
  const r = verifyPrepared(prepared, connectedKey, intentFor(shown), { transactionAccount });
  return r.ok ? { ok: true, bytes: r.tx.bytes } : { ok: false, refusal: r.refusal };
}

function messageOf(wire: Uint8Array): Uint8Array {
  // A transaction is a compact-u16 signature count, the signatures, then the message.
  let count = 0;
  let shift = 0;
  let i = 0;
  for (;;) {
    const b = wire[i++];
    if (b === undefined) throw new Error("The transaction is empty");
    count |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  return wire.subarray(i + 64 * count);
}

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Encodes raw bytes to canonical base58. */
export function encodeBase58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) + BigInt(b);
  let out = "";
  while (n > 0n) {
    out = BASE58_ALPHABET[Number(n % 58n)]! + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = `1${out}`;
  }
  return out || "1";
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

function isZeroSignature(sig: Uint8Array): boolean {
  return sig.every((b) => b === 0);
}

export type VerifySignedResult = { ok: true; signature: Sig } | { ok: false; reason: string };

/**
 * Verifies a 64-byte Ed25519 signature against `message` and a 32-byte `publicKey` using the
 * audited `@noble/curves` implementation in strict RFC 8032 mode (`zip215: false`), plus exact
 * length checks and explicit rejection of identity or small-order `R` and public key points.
 */
export function verifyEd25519(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean {
  if (
    !(signature instanceof Uint8Array) ||
    !(message instanceof Uint8Array) ||
    !(publicKey instanceof Uint8Array) ||
    signature.length !== 64 ||
    publicKey.length !== 32
  ) {
    return false;
  }
  const rBytes = signature.subarray(0, 32);
  let rPoint;
  let aPoint;
  try {
    rPoint = ed25519.Point.fromBytes(rBytes, false);
    aPoint = ed25519.Point.fromBytes(publicKey, false);
  } catch {
    return false;
  }
  if (rPoint.is0() || rPoint.isSmallOrder()) return false;
  if (aPoint.is0() || aPoint.isSmallOrder()) return false;
  try {
    return ed25519.verify(signature, message, publicKey, { zip215: false });
  } catch {
    return false;
  }
}

/**
 * Authenticates the bytes a wallet returned before anything is sent:
 * - fits the Solana wire packet limit and parses canonically;
 * - carries the exact cleared message bytes, signature slot count, and connected fee payer;
 * - preserves any pre-existing non-empty signatures;
 * - passes RFC 8032 Ed25519 verification for the connected member key (slot 0) and every other
 *   required signer slot against the exact cleared message bytes.
 */
export function verifySignedTransaction(checked: Uint8Array, signed: Uint8Array, connectedKey: Address): VerifySignedResult {
  if (signed.length === 0 || signed.length > PACKET_DATA_SIZE) {
    return { ok: false, reason: "The signed transaction exceeds the Solana packet limit." };
  }
  let want;
  let got;
  try {
    want = parseTransaction(checked);
    got = parseTransaction(signed);
  } catch {
    return { ok: false, reason: "The wallet returned malformed transaction bytes." };
  }
  if (!equalBytes(want.messageBytes, got.messageBytes)) {
    return { ok: false, reason: "The wallet changed the transaction message." };
  }
  if (got.signatures.length !== want.signatures.length || got.signatures.length < 1) {
    return { ok: false, reason: "The wallet returned a different signature count." };
  }
  if (got.message.staticKeys[0] !== connectedKey) {
    return { ok: false, reason: "The transaction fee payer does not match the connected key." };
  }
  for (let i = 0; i < want.signatures.length; i++) {
    const pre = want.signatures[i]!;
    if (!isZeroSignature(pre) && !equalBytes(pre, got.signatures[i]!)) {
      return { ok: false, reason: "The wallet altered an existing signature." };
    }
  }
  const connectedBytes = decodeBase58(connectedKey);
  if (!connectedBytes || connectedBytes.length !== 32) {
    return { ok: false, reason: "The connected key is not a valid Ed25519 public key." };
  }
  const primarySig = got.signatures[0]!;
  if (!verifyEd25519(primarySig, want.messageBytes, connectedBytes)) {
    return { ok: false, reason: "The wallet's signature did not verify for this message and connected key." };
  }
  for (let i = 1; i < got.message.header.numRequiredSignatures; i++) {
    const key = got.message.staticKeys[i];
    const keyBytes = key ? decodeBase58(key) : null;
    const sig = got.signatures[i];
    if (!keyBytes || keyBytes.length !== 32 || !sig || !verifyEd25519(sig, want.messageBytes, keyBytes)) {
      return { ok: false, reason: `Required signature slot ${i} did not verify.` };
    }
  }
  return { ok: true, signature: encodeBase58(primarySig) };
}

/** True when the wallet returned the same message it was asked to sign, byte for byte. */
export function sameMessage(checked: Uint8Array, signed: Uint8Array): boolean {
  const a = messageOf(checked);
  const b = messageOf(signed);
  return a.length === b.length && a.every((x, k) => x === b[k]);
}

/** True when the fee payer's signature slot holds a signature (not all zero). */
export function payerSigned(signed: Uint8Array): boolean {
  let i = 0;
  while ((signed[i] ?? 0) & 0x80) i++;
  const first = signed.subarray(i + 1, i + 65);
  return first.length === 64 && first.some((x) => x !== 0);
}

/** An `Rpc` that can wait for a signature until its blockhash expires (`SolanaRpc.confirm`). */
export type ConfirmingRpc = Rpc & {
  confirm(signature: Sig, o?: { lastValidBlockHeight?: number }): Promise<SignatureStatus>;
};

function canConfirm(rpc: Rpc): rpc is ConfirmingRpc {
  return typeof (rpc as Partial<ConfirmingRpc>).confirm === "function";
}

/**
 * Polls for a sent transaction's status without re-signing or altering bytes. With a client that
 * can confirm, it waits until the blockhash expires and checks history on the same endpoint before
 * calling it expired; otherwise it reads statuses `polls` times. A failed transaction throws.
 * Bounded re-sending of identical signed bytes is handled separately by the sign engine.
 */
export async function confirmSent(rpc: Rpc, signature: Sig, lastValidBlockHeight: number, poll: { ms: number; polls: number }): Promise<SignatureStatus> {
  if (canConfirm(rpc)) {
    const status = await rpc.confirm(signature, { lastValidBlockHeight });
    if (status.err) throw new Error(`The transaction failed: ${status.err}`);
    return status;
  }
  for (let i = 0; i < poll.polls; i++) {
    const [status] = await rpc.getSignatureStatuses([signature]);
    if (status?.err) throw new Error(`The transaction failed: ${status.err}`);
    if (status && (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized")) return status;
    await new Promise((r) => setTimeout(r, poll.ms));
  }
  throw new Error("The transaction was not confirmed in time");
}
