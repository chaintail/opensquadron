/**
 * Stored-message decompilation adapted from Squads public-v4-client @ 02bbd7d4
 * (MIT, LICENSE.public-v4-client). Resolution is local: callers supply verified
 * lookup tables. Unlike TransactionMessage.decompile, program IDs may be loaded.
 */
import { AddressLookupTableAccount, PublicKey } from "@solana/web3.js";
import type { generated } from "@sqds/multisig";
import type { Ix } from "@opensquadron/contracts";
import { ByteReader } from "./describe/reader.ts";
import { encodeBase64 } from "./bytes.ts";

type StoredMessage = generated.VaultTransactionMessage;
type MessageOptions = {
  encoding?: "borsh" | "compact";
  lookupTables?: readonly AddressLookupTableAccount[];
};

/** The account stores Borsh vectors; the create instruction carries SmallVecs. */
export function parseStoredMessage(bytes: Uint8Array, encoding: "borsh" | "compact" = "borsh"): StoredMessage {
  const r = new ByteReader(bytes);
  const count = (width: 1 | 2 = 1): number => encoding === "borsh" ? r.u32() : width === 1 ? r.u8() : r.u16();
  const array = <T>(size: number, minBytes: number, read: () => T): T[] => {
    if (size > Math.floor(r.remaining / minBytes)) throw new Error("Message vector exceeds remaining bytes");
    return Array.from({ length: size }, read);
  };
  const numSigners = r.u8();
  const numWritableSigners = r.u8();
  const numWritableNonSigners = r.u8();
  const accountKeys = array(count(), 32, () => r.pubkey());
  const instructions = array(count(), encoding === "borsh" ? 9 : 4, () => ({
    programIdIndex: r.u8(),
    accountIndexes: r.bytes(count()),
    data: r.bytes(count(2)),
  }));
  const addressTableLookups = array(count(), encoding === "borsh" ? 40 : 34, () => ({
    accountKey: r.pubkey(),
    writableIndexes: r.bytes(count()),
    readonlyIndexes: r.bytes(count()),
  }));
  if (r.remaining !== 0) throw new Error("Trailing bytes in stored message");
  return { numSigners, numWritableSigners, numWritableNonSigners, accountKeys, instructions, addressTableLookups };
}

const byte = (n: number): boolean => Number.isInteger(n) && n >= 0 && n <= 255;

/** Missing tables and invalid indices are fatal; never return a partial message. */
export function decompileStoredMessage(message: StoredMessage | Uint8Array, options: MessageOptions = {}): Ix[] {
  const msg = message instanceof Uint8Array ? parseStoredMessage(message, options.encoding) : message;
  const staticCount = msg.accountKeys.length;
  if (staticCount === 0 || staticCount > 256 ||
      ![msg.numSigners, msg.numWritableSigners, msg.numWritableNonSigners].every(byte) ||
      msg.numSigners > staticCount || msg.numWritableSigners > msg.numSigners ||
      msg.numWritableNonSigners > staticCount - msg.numSigners) {
    throw new Error("Invalid stored-message header");
  }
  const staticKeys = new Set<string>();
  for (const key of msg.accountKeys) {
    const b58 = key.toBase58();
    if (staticKeys.has(b58)) throw new Error(`Duplicate static account key ${b58}`);
    staticKeys.add(b58);
  }
  const tables = new Map<string, AddressLookupTableAccount>();
  for (const table of options.lookupTables ?? []) {
    const key = table.key.toBase58();
    if (tables.has(key)) throw new Error(`Duplicate lookup table ${key}`);
    tables.set(key, table);
  }
  const writable: PublicKey[] = [];
  const readonly: PublicKey[] = [];
  const seenLookups = new Set<string>();
  for (const lookup of msg.addressTableLookups) {
    const key = lookup.accountKey.toBase58();
    if (seenLookups.has(key)) throw new Error(`Duplicate stored lookup table ${key}`);
    seenLookups.add(key);
    const table = tables.get(key);
    if (!table) throw new Error(`Missing lookup table ${key}`);
    for (const [indexes, destination] of [[lookup.writableIndexes, writable], [lookup.readonlyIndexes, readonly]] as const) {
      for (const index of indexes) {
        const address = table.state.addresses[index];
        if (!byte(index) || !address) throw new Error(`Invalid lookup index ${index} in ${key}`);
        destination.push(address);
      }
    }
  }
  // All tables' writable addresses precede all tables' readonly addresses.
  const keys = [...msg.accountKeys, ...writable, ...readonly];
  if (keys.length > 256) throw new Error("Stored message exceeds 256 accounts");
  const addressAt = (index: number): string => {
    const key = keys[index];
    if (!byte(index) || !key) throw new Error(`Invalid message account index ${index}`);
    return key.toBase58();
  };
  return msg.instructions.map(ix => ({
    programId: addressAt(ix.programIdIndex),
    keys: Array.from(ix.accountIndexes, index => ({
      pubkey: addressAt(index),
      isSigner: index < msg.numSigners,
      isWritable: index < staticCount
        ? index < msg.numWritableSigners || (index >= msg.numSigners && index < msg.numSigners + msg.numWritableNonSigners)
        : index < staticCount + writable.length,
    })),
    dataB64: encodeBase64(ix.data),
  }));
}
