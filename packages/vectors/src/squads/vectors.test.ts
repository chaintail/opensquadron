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

test('manifest pins SDK capabilities, counts and every vector hash', async () => {
  const manifest = JSON.parse(await readFile(new URL('manifest.json', outputDirectory), 'utf8')) as {
    format: string; network: string;
    oracle: { packageVersion: string; vendored: boolean; bufferAndCancelV2: string[] };
    files: Record<string, { sha256: string; cases: number }>;
  };
  assert.equal(manifest.format, 'vectors-v1');
  assert.equal(manifest.network, 'offline');
  assert.equal(manifest.oracle.packageVersion, '2.1.4');
  assert.equal(manifest.oracle.vendored, false);
  assert.equal(manifest.oracle.bufferAndCancelV2.length, 5);
  assert.deepEqual(Object.keys(manifest.files).sort(), ['accounts.json', 'ix.json', 'message.json', 'pda.json', 'tx.json']);
  for (const [name, receipt] of Object.entries(manifest.files)) {
    const contents = await readFile(new URL(name, outputDirectory), 'utf8');
    assert.equal(sha256(contents), receipt.sha256, name);
    const document = JSON.parse(contents) as File<unknown, unknown>;
    assert.equal(document.cases.length, receipt.cases, name);
    assert.equal(document.format, 'vectors-v1');
    assert.equal(document.generatedBy, '@sqds/multisig@2.1.4');
    assert.equal(document.programId, sdk.PROGRAM_ADDRESS);
    assert.equal(new Set(document.cases.map(c => c.name)).size, document.cases.length, `duplicate case in ${name}`);
    assert.equal(encode(document), contents, `noncanonical JSON: ${name}`);
  }
});

test('every PDA matches its explicit seeds, bump and off-curve result', async () => {
  const vectors = await read<{ derivation: string; programId: string; seedsHex: string[] }, { address: string; bump: number }>('pda.json');
  assert.equal(vectors.cases.length, 21);
  for (const c of vectors.cases) {
    const seeds = c.input.seedsHex.map(s => Buffer.from(s, 'hex'));
    const program = new PublicKey(c.input.programId);
    const [address, bump] = PublicKey.findProgramAddressSync(seeds, program);
    assert.equal(address.toBase58(), c.expected.address, c.name);
    assert.equal(bump, c.expected.bump, c.name);
    assert.equal(PublicKey.isOnCurve(address), false, c.name);
    assert.equal(PublicKey.createProgramAddressSync([...seeds, Buffer.from([bump])], program).toBase58(), c.expected.address);
  }
  assert(vectors.cases.some(c => c.name === 'transaction_18446744073709551615'));
  assert(vectors.cases.some(c => c.name === 'buffer_255'));
});

test('account bytes decode to the supplied parameters, consuming the entire account', async () => {
  const vectors = await read<{ accountType: string; dataHex: string }, Json>('accounts.json');
  type Codec = { deserialize(bytes: Buffer): [unknown, number] };
  const codecs = sdk.accounts as unknown as Record<string, Codec>;
  for (const c of vectors.cases) {
    const bytes = Buffer.from(c.input.dataHex, 'hex');
    const codec = codecs[c.input.accountType];
    assert(codec, c.name);
    const [decoded, consumed] = codec.deserialize(bytes);
    assert.equal(consumed, bytes.length, c.name);
    assert.deepEqual(json(decoded), c.expected, c.name);
    assert.deepEqual(Array.from(bytes.subarray(0, 8)), Array.from(Buffer.from(sha256(`account:${c.input.accountType}`), 'hex').subarray(0, 8)), c.name);
  }
  const names = new Set(vectors.cases.map(c => c.name));
  for (const status of ['draft', 'active', 'rejected', 'approved', 'executing', 'executed', 'cancelled']) assert(names.has(`proposal_${status}`));
  for (const type of ['Multisig', 'Proposal', 'VaultTransaction', 'ConfigTransaction', 'SpendingLimit', 'Batch', 'TransactionBuffer', 'VaultBatchTransaction', 'ProgramConfig']) assert(vectors.cases.some(c => c.input.accountType === type), type);
  assert.equal(vectors.cases.filter(c => c.input.accountType === 'ConfigTransaction').length, 8);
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

test('instruction builders reproduce data and ordered metas, including buffer and cancel v2', async () => {
  const vectors = await read<{ builder: string; accounts: Json; args: Json }, Instruction>('ix.json');
  type Builder = (accounts: unknown, args?: unknown) => TransactionInstruction;
  const builders = sdk.generated as unknown as Record<string, Builder>;
  for (const c of vectors.cases) {
    if (c.input.builder === 'instructions.vaultTransactionExecute') continue; // Independently compiled below from its complete inputs.
    let actual: TransactionInstruction;
    if (c.name === 'compute_unit_limit') actual = ComputeBudgetProgram.setComputeUnitLimit(c.input.args as { units: number });
    else if (c.name === 'request_heap_frame') actual = ComputeBudgetProgram.requestHeapFrame(c.input.args as { bytes: number });
    else {
      const builder = builders[c.input.builder];
      assert(builder, c.name);
      actual = builder(revive(c.input.accounts), c.input.args === null ? undefined : revive(c.input.args));
      const name = c.input.builder.replace(/^create/, '').replace(/Instruction$/, '').replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`).slice(1);
      const discriminator = Buffer.from(sha256(`global:${name}`), 'hex').subarray(0, 8);
      assert.deepEqual(actual.data.subarray(0, 8), discriminator, c.name);
    }
    assert.equal(actual.programId.toBase58(), c.expected.programId, c.name);
    assert.equal(actual.data.toString('hex'), c.expected.dataHex, c.name);
    assert.deepEqual(json(actual.keys), c.expected.accounts, c.name);
  }
  const approve = vectors.cases.find(c => c.name === 'proposal_approve');
  assert(approve);
  assert.deepEqual(approve.expected.discriminator, [144, 37, 164, 136, 188, 216, 42, 248]);
  assert.equal(approve.expected.dataHex, '9025a488bcd82af800');
  for (const name of ['proposal_reject', 'proposal_cancel_v2', 'transaction_buffer_create', 'transaction_buffer_extend', 'transaction_buffer_close', 'vault_transaction_create_from_buffer', 'request_heap_frame', 'compute_unit_limit']) assert(vectors.cases.some(c => c.name === name), name);
});

test('SmallVec and stored Borsh agree, including programs loaded from two lookup tables', async () => {
  const vectors = await read<MessageInput, MessageExpected>('message.json');
  for (const c of vectors.cases) {
    const compactBytes = Buffer.from(c.expected.compactHex, 'hex');
    const [compact, consumed] = sdk.types.transactionMessageBeet.deserialize(compactBytes);
    assert.equal(consumed, compactBytes.length, c.name);
    assert.deepEqual(json(compact), c.expected.message, c.name);
    const borshBytes = Buffer.from(c.expected.storedBorshHex, 'hex');
    const [stored, storedConsumed] = sdk.generated.vaultTransactionMessageBeet.deserialize(borshBytes);
    assert.equal(storedConsumed, borshBytes.length, c.name);
    assert.deepEqual(json(stored), c.expected.message, c.name);
    assert.notEqual(c.expected.compactHex, c.expected.storedBorshHex, c.name);
    const vaultPda = new PublicKey(c.input.vault);
    const bytes = sdk.utils.transactionMessageToMultisigTransactionMessageBytes({ message: new TransactionMessage({ payerKey: vaultPda, recentBlockhash: c.input.blockhash, instructions: c.input.instructions.map(instruction) }), vaultPda, addressLookupTableAccounts: c.input.lookupTables.map(lookup) });
    assert.equal(Buffer.from(bytes).toString('hex'), c.expected.compactHex, c.name);
    const writable: string[] = [];
    const readonly: string[] = [];
    for (const load of c.expected.message.addressTableLookups) {
      const table = c.input.lookupTables.find(t => t.key === load.accountKey);
      assert(table);
      for (const index of load.writableIndexes) writable.push(table.addresses[index]!);
      for (const index of load.readonlyIndexes) readonly.push(table.addresses[index]!);
    }
    const keys = [...c.expected.message.accountKeys, ...writable, ...readonly];
    const instructions = c.expected.message.instructions.map(ix => ({
      programId: keys[ix.programIdIndex],
      accounts: ix.accountIndexes.map(index => ({ pubkey: keys[index], isSigner: index < stored.numSigners, isWritable: index < stored.accountKeys.length ? sdk.utils.isStaticWritableIndex(stored, index) : index < stored.accountKeys.length + writable.length })),
      dataHex: Buffer.from(ix.data).toString('hex'),
    }));
    assert.deepEqual(instructions, c.expected.resolvedInstructions, c.name);
  }
  const one = vectors.cases.find(c => c.name === 'one_lookup_program_loaded')!;
  assert(one.expected.message.instructions[0]!.programIdIndex >= one.expected.message.accountKeys.length);
  const two = vectors.cases.find(c => c.name === 'two_lookups_mixed')!;
  assert.equal(two.expected.message.addressTableLookups.length, 2);
  assert(two.expected.message.addressTableLookups.every(t => t.writableIndexes.length && t.readonlyIndexes.length));
  assert(two.expected.message.instructions.some(ix => ix.data.length > 255));
});

type TxInput = { feePayer?: string; creator?: string; createKey?: string; blockhash: string; instructions: Instruction[]; lookupTables: Lookup[]; vaultTransactionDataHex?: string };
type TxExpected = { version: 'legacy' | 0; wireHex: string; messageHex: string; byteLength: number; requiredSigners: string[]; signatures: string[] };
test('full unsigned transactions retain exact legacy/v0 bytes and signer slots', async () => {
  const vectors = await read<TxInput, TxExpected>('tx.json');
  assert.equal(vectors.cases.length, 6);
  for (const c of vectors.cases) {
    const bytes = Buffer.from(c.expected.wireHex, 'hex');
    const tx = VersionedTransaction.deserialize(bytes);
    assert.equal(tx.version, c.expected.version, c.name);
    assert.equal(Buffer.from(tx.serialize()).toString('hex'), c.expected.wireHex, c.name);
    assert.equal(Buffer.from(tx.message.serialize()).toString('hex'), c.expected.messageHex, c.name);
    assert.equal(bytes.length, c.expected.byteLength, c.name);
    assert(bytes.length <= 1232, c.name);
    assert.deepEqual(tx.signatures.map(s => Buffer.from(s).toString('hex')), c.expected.signatures, c.name);
    assert(tx.signatures.every(s => s.every(byte => byte === 0)), c.name);
    assert.deepEqual(tx.message.staticAccountKeys.slice(0, tx.message.header.numRequiredSignatures).map(k => k.toBase58()), c.expected.requiredSigners, c.name);
    const payerKey = new PublicKey((c.input.feePayer ?? c.input.creator)!);
    const message = new TransactionMessage({ payerKey, recentBlockhash: c.input.blockhash, instructions: c.input.instructions.map(instruction) });
    const rebuilt = tx.version === 'legacy' ? new Transaction({ feePayer: payerKey, recentBlockhash: c.input.blockhash }).add(...c.input.instructions.map(instruction)).serialize({ requireAllSignatures: false, verifySignatures: false }) : new VersionedTransaction(message.compileToV0Message(c.input.lookupTables.map(lookup))).serialize();
    assert.equal(Buffer.from(rebuilt).toString('hex'), c.expected.wireHex, c.name);
    if (c.name.startsWith('execute')) {
      assert.equal(tx.message.addressTableLookups.length, c.input.lookupTables.length, c.name);
      const stored = sdk.accounts.VaultTransaction.deserialize(Buffer.from(c.input.vaultTransactionDataHex!, 'hex'))[0];
      const executeIx = c.input.instructions[0]!;
      // Four fixed accounts, then table accounts, static accounts, then W/R per table.
      const remaining = executeIx.accounts.slice(4);
      const expectedKeys = [...stored.message.addressTableLookups.map(t => t.accountKey.toBase58()), ...stored.message.accountKeys.map(k => k.toBase58())];
      for (const load of stored.message.addressTableLookups) {
        const table = c.input.lookupTables.find(t => t.key === load.accountKey.toBase58())!;
        expectedKeys.push(...Array.from(load.writableIndexes, i => table.addresses[i]!), ...Array.from(load.readonlyIndexes, i => table.addresses[i]!));
      }
      assert.deepEqual(remaining.map(a => a.pubkey), expectedKeys, c.name);
      for (const [i, key] of stored.message.accountKeys.entries()) {
        if (i < stored.message.numSigners) assert.equal(remaining[stored.message.addressTableLookups.length + i]!.isSigner, false, `PDA must not sign outer transaction: ${key}`);
      }
    }
  }
  assert.equal(vectors.cases.find(c => c.name === 'approve_legacy')!.expected.version, 'legacy');
  for (const count of [0, 1, 2]) assert(vectors.cases.some(c => c.name === `execute_v0_${count}_tables`));
  const create = vectors.cases.find(c => c.name === 'create_v0_with_create_key')!;
  assert.equal(create.expected.requiredSigners.length, 2);
  assert(create.expected.requiredSigners.includes(create.input.createKey!));
  assert(create.expected.requiredSigners.includes(create.input.creator!));
});
