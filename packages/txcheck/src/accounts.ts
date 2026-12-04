/**
 * Squads v4 accounts the device reads from both endpoints and passes as evidence: the VaultTransaction
 * or ConfigTransaction behind a vote, an execute or a close, and the TransactionBuffer behind a create
 * from a buffer. Layouts from the program source at 3a39735 (`state/vault_transaction.rs:13-35`,
 * `state/config_transaction.rs:11-22`, `state/transaction_buffer.rs:12-27`), pinned by
 * `packages/vectors/out/squads/accounts.json`.
 */
import type { Address } from "@opensquadron/contracts";
import { Reader, hex } from "./bytes.ts";
import { configAction, encodeVaultMessage } from "./squads.ts";
import type { ConfigActionArgs, VaultMessage } from "./squads.ts";

/** sha256("account:<Name>")[0..8] in hex. */
export const ACCOUNT_DISCRIMINATORS = {
  VaultTransaction: "a8faa264510ea2cf",
  ConfigTransaction: "5e080423718b8b70",
  TransactionBuffer: "5a2423db5de16e60",
} as const;

export type TransactionAccount =
  | {
      kind: "vault";
      multisig: Address;
      creator: Address;
      index: bigint;
      vaultIndex: number;
      ephemeralSigners: number;
      message: VaultMessage;
      /** The stored message in the compact encoding: the payload a vault intent hashes. */
      payload: Uint8Array;
    }
  | {
      kind: "config";
      multisig: Address;
      creator: Address;
      index: bigint;
      actions: ConfigActionArgs[];
      /** The stored Borsh `Vec<ConfigAction>`: the payload a config intent hashes. */
      payload: Uint8Array;
    };

export interface TransactionBufferAccount {
  multisig: Address;
  creator: Address;
  bufferIndex: number;
  vaultIndex: number;
  finalBufferHash: Uint8Array;
  finalBufferSize: number;
  buffer: Uint8Array;
}

/** Only zero bytes may follow the data: an account can be allocated larger than what it holds. */
function endOrZeros(r: Reader, what: string): void {
  for (let i = r.pos; i < r.bytes.length; i++) if (r.bytes[i] !== 0) r.fail(`non-zero bytes follow ${what}`);
}

/** Decodes a VaultTransaction or ConfigTransaction account. Refuses anything else. */
export function decodeTransactionAccount(data: Uint8Array): TransactionAccount {
  const r = new Reader(data, "declarationMismatch");
  const disc = hex(r.take(8, "the transaction account discriminator"));
  const multisig = r.pubkey("multisig");
  const creator = r.pubkey("creator");
  const index = r.u64("index");
  r.u8("bump");
  if (disc === ACCOUNT_DISCRIMINATORS.VaultTransaction) {
    const vaultIndex = r.u8("vault index");
    r.u8("vault bump");
    const ephemeralSigners = r.bytesU32("ephemeral signer bumps").length;
    const numSigners = r.u8("signer count");
    const numWritableSigners = r.u8("writable signer count");
    const numWritableNonSigners = r.u8("writable non-signer count");
    const accountKeys = r.vec("account keys", (i) => r.pubkey(`account key ${i}`));
    const instructions = r.vec("instructions", (i) => ({
      programIdIndex: r.u8(`instruction ${i} program index`),
      accountIndexes: Array.from(r.bytesU32(`instruction ${i} accounts`)),
      data: r.bytesU32(`instruction ${i} data`).slice(),
    }));
    const addressTableLookups = r.vec("lookups", (i) => ({
      accountKey: r.pubkey(`lookup ${i}`),
      writableIndexes: Array.from(r.bytesU32(`lookup ${i} writable`)),
      readonlyIndexes: Array.from(r.bytesU32(`lookup ${i} readonly`)),
    }));
    endOrZeros(r, "the vault transaction");
    const message: VaultMessage = { numSigners, numWritableSigners, numWritableNonSigners, accountKeys, instructions, addressTableLookups };
    let payload: Uint8Array;
    try {
      payload = encodeVaultMessage(message);
    } catch (e) {
      return r.fail((e as Error).message);
    }
    return { kind: "vault", multisig, creator, index, vaultIndex, ephemeralSigners, message, payload };
  }
  if (disc === ACCOUNT_DISCRIMINATORS.ConfigTransaction) {
    const start = r.pos;
    const actions = r.vec("actions", (i) => configAction(r, i));
    const payload = data.slice(start, r.pos);
    endOrZeros(r, "the config transaction");
    return { kind: "config", multisig, creator, index, actions, payload };
  }
  return r.fail(`discriminator ${disc} is neither a VaultTransaction nor a ConfigTransaction`);
}

/** Decodes a TransactionBuffer account. */
export function decodeTransactionBuffer(data: Uint8Array): TransactionBufferAccount {
  const r = new Reader(data, "innerMessageMalformed");
  const disc = hex(r.take(8, "the buffer account discriminator"));
  if (disc !== ACCOUNT_DISCRIMINATORS.TransactionBuffer) r.fail(`discriminator ${disc} is not a TransactionBuffer`);
  const multisig = r.pubkey("multisig");
  const creator = r.pubkey("creator");
  const bufferIndex = r.u8("buffer index");
  const vaultIndex = r.u8("vault index");
  const finalBufferHash = r.take(32, "final buffer hash").slice();
  const finalBufferSize = r.u16("final buffer size");
  const buffer = r.bytesU32("buffer").slice();
  endOrZeros(r, "the buffer");
  return { multisig, creator, bufferIndex, vaultIndex, finalBufferHash, finalBufferSize, buffer };
}
