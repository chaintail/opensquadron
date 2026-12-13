/**
 * A read-only view of confirmed history for the closed-proposal scanner. No message this
 * module reads can be passed to the authoring or signing path as a v0 transaction.
 * https://solana.com/developers/docs/core/transactions/versioned-transactions
 * https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0385-transaction-v1.md
 */
import { createPublicKey, verify } from "node:crypto";
import { PublicKey, VersionedTransaction } from "@solana/web3.js";
import { PACKET_DATA_SIZE, parseTransaction } from "@opensquadron/txcheck";
import type { ParsedMessage, ParsedTransaction } from "@opensquadron/txcheck";
import { decodeBase58 } from "../../core/base58.ts";

const V1_PREFIX = 0x81;
const V1_MAX_BYTES = 4096;
const FIXED_BYTES = 42;

interface ReceiptV1 {
  readonly signatures: readonly Uint8Array[];
  readonly messageBytes: Uint8Array;
  readonly message: Pick<ParsedMessage, "header" | "staticKeys" | "instructions"> & {
    readonly version: 1;
    readonly lookups: readonly [];
    readonly priorityFee: bigint | null;
    readonly computeUnitLimit: number | null;
    readonly loadedAccountsDataSizeLimit: number | null;
    readonly heapSize: number | null;
  };
}

export type OutcomeTransaction = ParsedTransaction | ReceiptV1;

function requireWire(valid: boolean): asserts valid {
  if (!valid) throw new Error("Invalid outcome receipt");
}

export function outcomeBytes(base64: string): Uint8Array {
  requireWire(base64.length <= Math.ceil(V1_MAX_BYTES / 3) * 4);
  const bytes = Buffer.from(base64, "base64");
  requireWire(bytes.length > 0 && bytes.toString("base64") === base64);
  requireWire(bytes.length <= (bytes[0] === V1_PREFIX ? V1_MAX_BYTES : PACKET_DATA_SIZE));
  return bytes;
}

function u32(n: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(n);
  return bytes;
}

export function readOutcomeTransaction(bytes: Uint8Array): OutcomeTransaction {
  if (bytes[0] !== V1_PREFIX) {
    requireWire(bytes.length <= PACKET_DATA_SIZE);
    return parseTransaction(bytes);
  }
  requireWire(bytes.length >= FIXED_BYTES && bytes.length <= V1_MAX_BYTES);
  const wire = Buffer.from(bytes);
  const signatures = wire[1]!, instructions = wire[40]!, addresses = wire[41]!;
  requireWire(signatures > 0 && signatures <= 12 && instructions <= 64 && addresses <= 64);
  requireWire(wire[2]! < signatures && signatures + wire[3]! <= addresses);
  const mask = wire.readUInt32LE(4);
  requireWire(mask <= 31 && ((mask & 3) === 0 || (mask & 3) === 3));
  const configStart = FIXED_BYTES + 32 * addresses;
  const tail = wire.length - signatures * 64;
  requireWire(configStart + instructions * 4 <= tail);

  // web3.js 1.99 parses priority fees as JS numbers and cannot serialize v1. Extract the
  // entire unsigned field before the SDK sees it. Give its structural decoder a private
  // scratch buffer with an empty fee slot. Only the original bytes are used for verification.
  let fee: bigint | null = null;
  if (mask & 3) {
    requireWire(configStart + 8 <= tail);
    fee = wire.readBigUInt64LE(configStart);
    wire.fill(0, configStart, configStart + 8);
  }
  const tx = VersionedTransaction.deserialize(wire);
  const m = tx.message;
  requireWire(m.version === 1);
  const { computeUnitLimit, loadedAccountsDataSizeLimit, heapSize } = m.transactionConfig;
  requireWire(heapSize === null || (heapSize >= 32 * 1024 && heapSize <= 256 * 1024 && heapSize % 1024 === 0));
  const keys = m.staticAccountKeys.map(k => k.toBase58());
  requireWire(keys.length === addresses && new Set(keys).size === addresses);
  const header = m.header;
  const flags = (fee === null ? 0 : 3) | (computeUnitLimit === null ? 0 : 4)
    | (loadedAccountsDataSizeLimit === null ? 0 : 8) | (heapSize === null ? 0 : 16);
  const canonical: Uint8Array[] = [
    Buffer.from([V1_PREFIX, header.numRequiredSignatures, header.numReadonlySignedAccounts, header.numReadonlyUnsignedAccounts]),
    u32(flags), decodeBase58(m.recentBlockhash),
    Buffer.from([m.compiledInstructions.length, keys.length]), ...m.staticAccountKeys.map(k => k.toBytes()),
  ];
  if (fee !== null) {
    const exact = Buffer.alloc(8);
    exact.writeBigUInt64LE(fee);
    canonical.push(exact);
  }
  for (const value of [computeUnitLimit, loadedAccountsDataSizeLimit, heapSize]) {
    if (value !== null) canonical.push(u32(value));
  }
  const compiled = m.compiledInstructions.map(({ programIdIndex, accountKeyIndexes, data }) => {
    requireWire(programIdIndex > 0 && programIdIndex < addresses && accountKeyIndexes.every(i => i < addresses));
    const descriptor = Buffer.from([programIdIndex, accountKeyIndexes.length, 0, 0]);
    descriptor.writeUInt16LE(data.length, 2);
    canonical.push(descriptor);
    return { programIdIndex, accountIndexes: accountKeyIndexes, data };
  });
  for (const ix of compiled) canonical.push(Buffer.from(ix.accountIndexes), ix.data);
  requireWire(tx.signatures.length === signatures && Buffer.concat([...canonical, ...tx.signatures]).equals(bytes));
  return {
    signatures: tx.signatures,
    messageBytes: bytes.subarray(0, tail),
    message: {
      version: 1, header, staticKeys: keys, instructions: compiled, lookups: [],
      priorityFee: fee, computeUnitLimit, loadedAccountsDataSizeLimit, heapSize,
    },
  };
}

/** Verify every required signer in header order against the unmodified message. */
export function hasValidOutcomeSignatures(tx: OutcomeTransaction): boolean {
  try {
    return tx.signatures.length === tx.message.header.numRequiredSignatures &&
      tx.signatures.every((signature, i) => {
        const key = decodeBase58(tx.message.staticKeys[i]!);
        if (key.length !== 32 || !PublicKey.isOnCurve(key)) return false;
        const publicKey = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: key.toString("base64url") }, format: "jwk" });
        return verify(null, tx.messageBytes, publicKey, signature);
      });
  } catch {
    return false;
  }
}
