import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import anchor from '@coral-xyz/anchor';
import {
  AddressLookupTableAccount, ComputeBudgetProgram, PublicKey, Transaction,
  TransactionInstruction, TransactionMessage, VersionedTransaction,
} from '@solana/web3.js';
import * as sdk from '@sqds/multisig';
import { encode, json, sha256 } from './corpus.ts';
import { generate, outputDirectory } from './generate.ts';
import type { Json } from './corpus.ts';

type Meta = { pubkey: string; isSigner: boolean; isWritable: boolean };
type Instruction = { programId: string; accounts: Meta[]; dataHex: string; discriminator: number[] };
type Lookup = { key: string; addresses: string[]; authority: null; deactivationSlot: string; lastExtendedSlot: number; lastExtendedSlotStartIndex: number };
type Case<I, E> = { name: string; input: I; expected: E };
type File<I, E> = { format: string; generatedBy: string; programId: string; cases: Case<I, E>[] };
async function read<I, E>(name: string): Promise<File<I, E>> {
  return JSON.parse(await readFile(new URL(name, outputDirectory), 'utf8')) as File<I, E>;
}
function instruction(input: Omit<Instruction, 'discriminator'>): TransactionInstruction {
  return new TransactionInstruction({ programId: new PublicKey(input.programId), keys: input.accounts.map(a => ({ ...a, pubkey: new PublicKey(a.pubkey) })), data: Buffer.from(input.dataHex, 'hex') });
}
function lookup(input: Lookup): AddressLookupTableAccount {
  return new AddressLookupTableAccount({ key: new PublicKey(input.key), state: { ...input, authority: undefined, deactivationSlot: BigInt(input.deactivationSlot), addresses: input.addresses.map(a => new PublicKey(a)) } });
}
type Message = {
  numSigners: number; numWritableSigners: number; numWritableNonSigners: number;
  accountKeys: string[];
  instructions: { programIdIndex: number; accountIndexes: number[]; data: number[] }[];
  addressTableLookups: { accountKey: string; writableIndexes: number[]; readonlyIndexes: number[] }[];
};
type MessageInput = { vault: string; blockhash: string; instructions: Instruction[]; lookupTables: Lookup[]; ephemeralSignerBumps: number[] };
type MessageExpected = { compactHex: string; storedBorshHex: string; message: Message; resolvedInstructions: Instruction[] };

test('all committed files reproduce byte for byte without RPC', async () => {
  const result = await generate(true);
  assert.equal(result.files, 6);
  assert(result.cases > 100);
});

const numberFields = new Set(['amount', 'remainingAmount', 'transactionIndex', 'index', 'lastReset', 'multisigCreationFee', 'timestamp', 'staleTransactionIndex']);
const bytesFields = new Set(['buffer', 'transactionMessage', 'data', 'accountIndexes', 'writableIndexes', 'readonlyIndexes']);
function revive(value: Json, field = ''): unknown {
  if (typeof value === 'string') {
    if (numberFields.has(field)) return new anchor.BN(value);
    if (field === 'memo' || field === '__kind') return value;
    return new PublicKey(value);
  }
  if (Array.isArray(value)) {
    if (bytesFields.has(field)) return Uint8Array.from(value as number[]);
    return value.map(item => revive(item, field));
  }
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, revive(item, key)]));
  return value;
}

type TxInput = { feePayer?: string; creator?: string; createKey?: string; blockhash: string; instructions: Instruction[]; lookupTables: Lookup[]; vaultTransactionDataHex?: string };
type TxExpected = { version: 'legacy' | 0; wireHex: string; messageHex: string; byteLength: number; requiredSigners: string[]; signatures: string[] };
