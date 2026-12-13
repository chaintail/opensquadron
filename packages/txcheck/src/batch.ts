/** Squads v4 3a39735, state/batch.rs. A Batch is a fixed header. Its child messages live elsewhere. */
import { PublicKey } from "@solana/web3.js";
import type { Address } from "@opensquadron/contracts";
import { Reader, hex } from "./bytes.ts";
import { refuse } from "./refusal.ts";
import { findTransactionPda, findVaultPda, SQUADS_PROGRAM_ID, SYSTEM_PROGRAM_ID } from "./squads.ts";

const BATCH_DISCRIMINATOR = "9cc2462c1658892c"; // sha256("account:Batch")[0..8]
const BATCH_SIZE = 91;

export interface BatchStopAccount {
  kind: "batch";
  multisig: Address;
  creator: Address;
  index: bigint;
  vaultIndex: number;
  size: number;
  executed: number;
  /** A separate copy of all 91 reviewed bytes, including the execution cursor. */
  payload: Uint8Array;
}

/** Dispatch only. Even a truncated Batch must not fall through to a different decoder. */
export function isBatchAccount(data: Uint8Array): boolean {
  return data instanceof Uint8Array && data.length >= 8 && hex(data.subarray(0, 8)) === BATCH_DISCRIMINATOR;
}

/** Structural display decode, including drafts and fully executed batches. Vote eligibility is checked separately. */
export function decodeBatchStopAccount(data: Uint8Array): BatchStopAccount {
  if (!(data instanceof Uint8Array) || data.length !== BATCH_SIZE) refuse("declarationMismatch", "a Batch account must have exactly 91 bytes");
  const payload = new Uint8Array(data);
  const r = new Reader(payload, "declarationMismatch");
  if (hex(r.take(8, "batch discriminator")) !== BATCH_DISCRIMINATOR) r.fail("unexpected Batch account discriminator");
  const multisig = r.pubkey("multisig");
  const creator = r.pubkey("creator");
  const index = r.u64("batch index");
  const bump = r.u8("batch bump");
  const vaultIndex = r.u8("vault index");
  const vaultBump = r.u8("vault bump");
  const size = r.u32("batch size");
  const executed = r.u32("last executed batch item");
  r.end("the Batch account");
  if (index === 0n) refuse("wrongTransactionIndex", "a Batch index starts at one");
  if (executed > size) r.fail("the last executed item exceeds the batch size");
  // The multisig is itself a PDA. A creator may be a program signer, so do not require an on-curve key.
  if (PublicKey.isOnCurve(multisig) || multisig === SQUADS_PROGRAM_ID || multisig === SYSTEM_PROGRAM_ID) {
    refuse("wrongMultisig", "a Batch must belong to a multisig PDA");
  }
  if (creator === SYSTEM_PROGRAM_ID || creator === SQUADS_PROGRAM_ID) r.fail("invalid Batch creator");
  if (findTransactionPda(multisig, index)[1] !== bump || findVaultPda(multisig, vaultIndex)[1] !== vaultBump) {
    refuse("wrongPda", "the Batch or its vault has a noncanonical bump");
  }
  return { kind: "batch", multisig, creator, index, vaultIndex, size, executed, payload };
}
