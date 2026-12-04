/**
 * The intent the sheet checks a transaction against: built only from what the sheet showed the
 * person, never from the prepared transaction. The route names the multisig and the index; the
 * device's two-endpoint read names the vault; the payload hash covers the exact bytes the sheet
 * decoded and rendered.
 */
import type { Address, PreparedTx, Rpc, Sig, SignatureStatus, SignIntent, U64 } from "@opensquadron/contracts";
import { sha256Hex, verifyPrepared } from "@opensquadron/txcheck";
import type { TxRefusal } from "@opensquadron/txcheck";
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
 * Waits for a sent transaction. With a client that can confirm, it waits until the blockhash
 * expires and checks history on the same endpoint before calling it expired; otherwise it reads
 * statuses `polls` times. A failed transaction throws. Never rebroadcasts.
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
