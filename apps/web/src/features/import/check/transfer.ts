/**
 * Pasted transactions for the checks: a SOL transfer from the vault in each form a dApp hands out.
 * Not imported by the app; the tests and the page checks build their input here.
 */
import { ComputeBudgetProgram, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function toBase58(bytes: Uint8Array): string {
  const digits: number[] = [];
  for (const byte of bytes) {
    let carry = byte;
    for (let i = 0; i < digits.length; i++) {
      carry += (digits[i] as number) << 8;
      digits[i] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let out = "";
  for (const byte of bytes) {
    if (byte !== 0) break;
    out += "1";
  }
  for (let i = digits.length - 1; i >= 0; i--) out += ALPHABET[digits[i] as number];
  return out;
}

export const toBase64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");

/** A recent blockhash is any 32 bytes; nothing here is sent. */
const BLOCKHASH = new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => i + 7)).toBase58();

export interface TransferOptions {
  vault: string;
  to: string;
  lamports: bigint;
  /** Who pays the fee in the pasted transaction. Defaults to the vault. */
  payer?: string;
  /** A compute budget pair in front, as wallets add. */
  computeBudget?: boolean;
  /** "v0" or "legacy". */
  version?: "v0" | "legacy";
  extra?: TransactionInstruction[];
  /** Leave the transfer out, to build a message that only sets compute limits. */
  omitTransfer?: boolean;
}

export function transferMessage(o: TransferOptions) {
  const vault = new PublicKey(o.vault);
  const instructions: TransactionInstruction[] = [
    ...(o.computeBudget ? [ComputeBudgetProgram.setComputeUnitLimit({ units: 30_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 })] : []),
    ...(o.omitTransfer ? [] : [SystemProgram.transfer({ fromPubkey: vault, toPubkey: new PublicKey(o.to), lamports: o.lamports })]),
    ...(o.extra ?? []),
  ];
  const message = new TransactionMessage({ payerKey: new PublicKey(o.payer ?? o.vault), recentBlockhash: BLOCKHASH, instructions });
  return o.version === "legacy" ? message.compileToLegacyMessage() : message.compileToV0Message();
}

/** The unsigned transaction, as bytes. */
export function transferBytes(o: TransferOptions): Uint8Array {
  return new VersionedTransaction(transferMessage(o)).serialize();
}
