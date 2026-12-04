import {
  AddressLookupTableAccount, AddressLookupTableProgram, ComputeBudgetProgram, PublicKey,
  TransactionInstruction, TransactionMessage, VersionedTransaction,
} from '@solana/web3.js';
import type { MessageV0 } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import type { AccountInfo, Address, Ix, PreparedTx, Rpc } from '@opensquadron/contracts';
import { Buffer } from './bytes.ts';

export const PACKET_BYTES = 1232;
export const MAX_COMPUTE = 1_400_000;
export const HEAP_BYTES = 262_144;

export class SigningReadError extends Error {}
export class SimulationFailure extends Error {}

export function instruction(ix: Ix): TransactionInstruction {
  return new TransactionInstruction({
    programId: new PublicKey(ix.programId), data: Buffer.from(ix.dataB64, 'base64'),
    keys: ix.keys.map(k => ({ ...k, pubkey: new PublicKey(k.pubkey) })),
  });
}

/** Measure before serializing: web3.js has a bounded serialization buffer. */
export function wireSize(message: MessageV0): number {
  const short = (n: number) => n < 128 ? 1 : n < 16384 ? 2 : 3;
  return short(message.header.numRequiredSignatures) + 64 * message.header.numRequiredSignatures
    + 1 + 3 + short(message.staticAccountKeys.length) + 32 * message.staticAccountKeys.length + 32
    + short(message.compiledInstructions.length)
    + message.compiledInstructions.reduce((sum, ix) => sum + 1 + short(ix.accountKeyIndexes.length)
      + ix.accountKeyIndexes.length + short(ix.data.length) + ix.data.length, 0)
    + short(message.addressTableLookups.length)
    + message.addressTableLookups.reduce((sum, t) => sum + 32 + short(t.writableIndexes.length)
      + t.writableIndexes.length + short(t.readonlyIndexes.length) + t.readonlyIndexes.length, 0);
}

export async function verified(rpc: Rpc, addresses: Address[]): Promise<(AccountInfo | null)[]> {
  const result = await rpc.readVerified(addresses);
  const { endpoints, match } = result.read;
  if (!match || endpoints.length !== 2 || !endpoints[0] || !endpoints[1] || endpoints[0] === endpoints[1]) {
    throw new SigningReadError('Signing read mismatch: two independent endpoints must agree');
  }
  if (result.accounts.length !== addresses.length || result.accounts.some((a, i) => a && a.address !== addresses[i])) {
    throw new SigningReadError('Signing read returned accounts out of order');
  }
  return result.accounts;
}

export function accountBytes(account: AccountInfo | null | undefined, owner = squads.PROGRAM_ID): globalThis.Buffer {
  if (!account || account.owner !== owner.toBase58() || account.executable) throw new Error('Missing account or incorrect owner');
  return Buffer.from(account.dataB64, 'base64');
}

export function squadsBytes(account: AccountInfo | null | undefined, discriminator: number[]): globalThis.Buffer {
  const bytes = accountBytes(account);
  if (!bytes.subarray(0, 8).equals(Buffer.from(discriminator))) throw new Error('Incorrect Squads account discriminator');
  return bytes;
}

export async function lookupTables(rpc: Rpc, addresses: Address[]): Promise<AddressLookupTableAccount[]> {
  if (new Set(addresses).size !== addresses.length) throw new Error('Duplicate lookup table');
  const accounts = await verified(rpc, addresses);
  return accounts.map((account, i) => {
    const table = new AddressLookupTableAccount({ key: new PublicKey(addresses[i]!),
      state: AddressLookupTableAccount.deserialize(accountBytes(account, AddressLookupTableProgram.programId)) });
    if (!table.isActive()) throw new Error('Lookup table is deactivated');
    return table;
  });
}

export function compile(payer: Address, blockhash: string, instructions: TransactionInstruction[],
  tables: AddressLookupTableAccount[], units = MAX_COMPUTE, heap = HEAP_BYTES): MessageV0 {
  return new TransactionMessage({ payerKey: new PublicKey(payer), recentBlockhash: blockhash,
    instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units }),
      ComputeBudgetProgram.requestHeapFrame({ bytes: heap }), ...instructions],
  }).compileToV0Message(tables);
}

type Metadata = Pick<PreparedTx, 'purpose' | 'multisig' | 'transactionIndex' | 'feePayer' | 'squadsInstructions' | 'preludePrograms'>;

export async function prepare(rpc: Rpc, metadata: Metadata, instructions: TransactionInstruction[],
  tables: AddressLookupTableAccount[], options: { simulate?: boolean; heap?: number; minimumUnits?: number; deferredUnits?: number } = {}): Promise<PreparedTx> {
  const block = await rpc.getLatestBlockhash();
  const heap = options.heap ?? HEAP_BYTES;
  if (heap < 32_768 || heap > HEAP_BYTES || heap % 1024 !== 0) throw new Error('Heap frame must be 32 to 256 KiB in 1024-byte increments');
  let units = options.simulate === false ? (options.deferredUnits ?? MAX_COMPUTE) : MAX_COMPUTE;
  let message = compile(metadata.feePayer, block.blockhash, instructions, tables, units, heap);
  if (wireSize(message) > PACKET_BYTES) throw new Error('Transaction exceeds 1232-byte packet limit');
  if (options.simulate !== false) {
    const simulation = await rpc.simulate(Buffer.from(new VersionedTransaction(message).serialize()).toString('base64'),
      { sigVerify: false, replaceRecentBlockhash: true });
    if (simulation.err !== null) throw new SimulationFailure(`Simulation failed: ${simulation.err}`);
    const used = simulation.unitsConsumed;
    if (used === undefined || !Number.isSafeInteger(used) || used < 1 || used > MAX_COMPUTE) {
      throw new Error('Simulation did not return a usable compute measurement');
    }
    units = Math.min(MAX_COMPUTE, Math.max(Math.ceil(used * 1.2), options.minimumUnits ?? 0));
    message = compile(metadata.feePayer, block.blockhash, instructions, tables, units, heap);
  }
  const requiredSigners = message.staticAccountKeys.slice(0, message.header.numRequiredSignatures).map(k => k.toBase58());
  return { ...metadata, txB64: Buffer.from(new VersionedTransaction(message).serialize()).toString('base64'),
    requiredSigners, computeUnitLimit: units, heapBytes: heap, lastValidBlockHeight: block.lastValidBlockHeight };
}
