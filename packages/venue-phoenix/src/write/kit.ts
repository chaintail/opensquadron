import { PublicKey, TransactionInstruction } from '@solana/web3.js';
import type { Address, Ix } from '@opensquadron/contracts';
import { Buffer, decodeBase64Strict, encodeBase64 } from './bytes.ts';

/**
 * `@solana/kit` AccountRole values (erasable constant map, matching `@solana/kit` v8).
 * Bit 0 = writable, bit 1 = signer.
 */
export const KIT_ACCOUNT_ROLE = Object.freeze({
  READONLY: 0,
  WRITABLE: 1,
  READONLY_SIGNER: 2,
  WRITABLE_SIGNER: 3,
} as const);

export type KitAccountRole = (typeof KIT_ACCOUNT_ROLE)[keyof typeof KIT_ACCOUNT_ROLE];

export interface KitAccountMeta {
  readonly address: Address;
  readonly role: KitAccountRole;
}

/** Structural match for `@solana/kit` Instruction / Rise SDK instruction builders. */
export interface KitInstruction {
  readonly programAddress: Address;
  readonly accounts?: readonly KitAccountMeta[];
  readonly data?: Uint8Array | readonly number[];
}

export function kitRoleToFlags(role: number): { isSigner: boolean; isWritable: boolean } {
  if (!Number.isInteger(role) || role < 0 || role > 3) {
    throw new RangeError(`Invalid Kit account role: ${String(role)}`);
  }
  return {
    isSigner: (role & 2) !== 0,
    isWritable: (role & 1) !== 0,
  };
}

export function flagsToKitRole(isSigner: boolean, isWritable: boolean): KitAccountRole {
  return ((isSigner ? 2 : 0) | (isWritable ? 1 : 0)) as KitAccountRole;
}

function toBytes(data: Uint8Array | readonly number[] | undefined): Uint8Array {
  if (data === undefined) return new Uint8Array(0);
  if (data instanceof Uint8Array) return new Uint8Array(data);
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) {
    const byte = data[i];
    if (typeof byte !== 'number' || !Number.isInteger(byte) || byte < 0 || byte > 255) {
      throw new RangeError(`Invalid instruction byte at offset ${i}`);
    }
    out[i] = byte;
  }
  return out;
}

/** Converts a `@solana/kit` instruction (such as one emitted by `@ellipsis-labs/rise`) to a web3.js `TransactionInstruction`. */
export function kitToWeb3Instruction(ix: KitInstruction): TransactionInstruction {
  const programId = new PublicKey(ix.programAddress);
  const keys = (ix.accounts ?? []).map((meta) => {
    const flags = kitRoleToFlags(meta.role);
    return {
      pubkey: new PublicKey(meta.address),
      isSigner: flags.isSigner,
      isWritable: flags.isWritable,
    };
  });
  const bytes = toBytes(ix.data);
  return new TransactionInstruction({
    programId,
    keys,
    data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
  });
}

/** Converts a `@solana/kit` instruction to the contract `Ix` wire representation via validated web3 keys. */
export function kitToIx(ix: KitInstruction): Ix {
  return web3ToIx(kitToWeb3Instruction(ix));
}

export function web3ToIx(ix: TransactionInstruction): Ix {
  const bytes = new Uint8Array(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength);
  return {
    programId: ix.programId.toBase58(),
    keys: ix.keys.map((k) => ({
      pubkey: k.pubkey.toBase58(),
      isSigner: k.isSigner,
      isWritable: k.isWritable,
    })),
    dataB64: encodeBase64(bytes),
  };
}

export function ixToWeb3Instruction(ix: Ix): TransactionInstruction {
  const bytes = decodeBase64Strict(ix.dataB64);
  if (bytes === null) throw new Error('Invalid base64 instruction data');
  return new TransactionInstruction({
    programId: new PublicKey(ix.programId),
    keys: ix.keys.map((k) => ({
      pubkey: new PublicKey(k.pubkey),
      isSigner: k.isSigner,
      isWritable: k.isWritable,
    })),
    data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
  });
}

export function ixToKitInstruction(ix: Ix): KitInstruction {
  const bytes = decodeBase64Strict(ix.dataB64);
  if (bytes === null) throw new Error('Invalid base64 instruction data');
  const programAddress = new PublicKey(ix.programId).toBase58();
  return {
    programAddress,
    accounts: ix.keys.map((k) => ({
      address: new PublicKey(k.pubkey).toBase58(),
      role: flagsToKitRole(k.isSigner, k.isWritable),
    })),
    data: bytes,
  };
}
