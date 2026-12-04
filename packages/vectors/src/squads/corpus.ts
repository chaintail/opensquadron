import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import {
  AddressLookupTableAccount, ComputeBudgetProgram, Connection, PublicKey,
  SystemProgram, Transaction, TransactionInstruction, TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import * as sdk from '@sqds/multisig';
import anchor from '@coral-xyz/anchor';
import type { AccountInfo } from '@solana/web3.js';

// This corpus calls the independent SDK; it never imports an OpenSquadron codec.
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export function json(value: unknown): Json {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') {
    assert(Number.isSafeInteger(value), 'Vector numbers must be exact integers');
    return value;
  }
  if (value instanceof PublicKey) return value.toBase58();
  if (value instanceof Uint8Array) return Array.from(value);
  if (Array.isArray(value)) return value.map(json);
  if (typeof value === 'object') {
    // Beet represents decoded u64/i64 values as BN, including small values.
    if (value.constructor.name === 'BN') return String(value);
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, json(item)]));
  }
  throw new Error(`Unsupported vector value: ${typeof value}`);
}

export const sha256 = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');
export const encode = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
// Public bytes only: no keypair, signing seed or private key is created or stored.
// On-curve public inputs keep creator/member/create-key signer slots representative.
const publicKey = (label: string): PublicKey => {
  let bytes = createHash('sha256').update(`opensquadron:vectors-v1:${label}`).digest();
  while (!PublicKey.isOnCurve(bytes)) bytes = createHash('sha256').update(bytes).digest();
  return new PublicKey(bytes);
};
const required = <T>(value: T | undefined): T => { assert.notEqual(value, undefined); return value as T; };
const g = sdk.generated;
const MAX_U64 = 18446744073709551615n;
const HIGH_INDEX = 9007199254740993n;
const bn = (value: bigint) => new anchor.BN(value.toString());
const blockhash = publicKey('blockhash').toBase58();
const createKey = publicKey('create-key');
const creator = publicKey('creator');
const member = publicKey('member');
const rentPayer = publicKey('rent-payer');
const rentCollector = publicKey('rent-collector');
const treasury = publicKey('treasury');
const configAuthority = publicKey('config-authority');
const mint = publicKey('mint');
const destination = publicKey('destination');
const [multisig, multisigBump] = sdk.getMultisigPda({ createKey });
const [vault, vaultBump] = sdk.getVaultPda({ multisigPda: multisig, index: 0 });
const [transaction, transactionBump] = sdk.getTransactionPda({ multisigPda: multisig, index: HIGH_INDEX });
const [proposal, proposalBump] = sdk.getProposalPda({ multisigPda: multisig, transactionIndex: HIGH_INDEX });
const [ephemeral, ephemeralBump] = sdk.getEphemeralSignerPda({ transactionPda: transaction, ephemeralSignerIndex: 0 });
const [spendingLimit, spendingLimitBump] = sdk.getSpendingLimitPda({ multisigPda: multisig, createKey });
const [batchTransaction, batchTransactionBump] = sdk.getBatchTransactionPda({ multisigPda: multisig, batchIndex: HIGH_INDEX, transactionIndex: 1 });
// 2.1.4 has generated buffer builders, but no buffer-PDA convenience function.
// Seeds: Squads v4 @3a39735, programs/squads_multisig_program/src/instructions/transaction_buffer_create.rs.
const bufferSeeds = [Buffer.from('multisig'), multisig.toBuffer(), Buffer.from('transaction_buffer'), creator.toBuffer(), Buffer.from([255])];
const [transactionBuffer] = PublicKey.findProgramAddressSync(bufferSeeds, sdk.PROGRAM_ID);
const members = [
  { key: creator, permissions: { mask: 7 } },
  { key: member, permissions: { mask: 6 } },
].sort((a, b) => Buffer.compare(a.key.toBuffer(), b.key.toBuffer()));

type Vector = { name: string; input: Json; expected: Json };
type VectorFile = { format: string; generatedBy: string; programId: string; cases: Vector[] };
function file(cases: Vector[]): VectorFile {
  return { format: 'vectors-v1', generatedBy: '@sqds/multisig@2.1.4', programId: sdk.PROGRAM_ADDRESS, cases };
}
function ixJson(ix: TransactionInstruction): Json {
  return json({ programId: ix.programId, accounts: ix.keys, dataHex: ix.data.toString('hex'), discriminator: Array.from(ix.data.subarray(0, 8)) });
}

function pdaVectors(): Vector[] {
  const cases: Vector[] = [];
  function add(name: string, derivation: string, parameters: unknown, result: [PublicKey, number], seeds: Uint8Array[], programId = sdk.PROGRAM_ID): void {
    cases.push({ name, input: json({ derivation, parameters, programId, seedsHex: seeds.map(seed => Buffer.from(seed).toString('hex')) }), expected: json({ address: result[0], bump: result[1] }) });
  }
  const utf = (s: string): Buffer => Buffer.from(s);
  const u64 = (n: bigint): Buffer => { const b = Buffer.alloc(8); b.writeBigUInt64LE(n); return b; };
  const u32 = (n: number): Buffer => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  add('program_config', 'getProgramConfigPda', {}, sdk.getProgramConfigPda({}), [utf('multisig'), utf('program_config')]);
  add('multisig', 'getMultisigPda', { createKey }, [multisig, multisigBump], [utf('multisig'), utf('multisig'), createKey.toBuffer()]);
  for (const index of [0, 1, 255]) {
    add(`vault_${index}`, 'getVaultPda', { multisigPda: multisig, index }, sdk.getVaultPda({ multisigPda: multisig, index }), [utf('multisig'), multisig.toBuffer(), utf('vault'), Buffer.from([index])]);
    add(`ephemeral_${index}`, 'getEphemeralSignerPda', { transactionPda: transaction, ephemeralSignerIndex: index }, sdk.getEphemeralSignerPda({ transactionPda: transaction, ephemeralSignerIndex: index }), [utf('multisig'), transaction.toBuffer(), utf('ephemeral_signer'), Buffer.from([index])]);
  }
  for (const index of [0n, 1n, HIGH_INDEX, MAX_U64]) {
    add(`transaction_${index}`, 'getTransactionPda', { multisigPda: multisig, index }, sdk.getTransactionPda({ multisigPda: multisig, index }), [utf('multisig'), multisig.toBuffer(), utf('transaction'), u64(index)]);
    add(`proposal_${index}`, 'getProposalPda', { multisigPda: multisig, transactionIndex: index }, sdk.getProposalPda({ multisigPda: multisig, transactionIndex: index }), [utf('multisig'), multisig.toBuffer(), utf('transaction'), u64(index), utf('proposal')]);
  }
  for (const transactionIndex of [1, 4294967295]) {
    add(`batch_transaction_${transactionIndex}`, 'getBatchTransactionPda', { multisigPda: multisig, batchIndex: HIGH_INDEX, transactionIndex }, sdk.getBatchTransactionPda({ multisigPda: multisig, batchIndex: HIGH_INDEX, transactionIndex }), [utf('multisig'), multisig.toBuffer(), utf('transaction'), u64(HIGH_INDEX), utf('batch_transaction'), u32(transactionIndex)]);
  }
  add('buffer_255', 'PublicKey.findProgramAddressSync', { multisig, creator, bufferIndex: 255 }, PublicKey.findProgramAddressSync(bufferSeeds, sdk.PROGRAM_ID), bufferSeeds);
  add('spending_limit', 'getSpendingLimitPda', { multisigPda: multisig, createKey }, [spendingLimit, spendingLimitBump], [utf('multisig'), multisig.toBuffer(), utf('spending_limit'), createKey.toBuffer()]);
  const programId = publicKey('alternate-program');
  add('multisig_custom_program', 'getMultisigPda', { createKey, programId }, sdk.getMultisigPda({ createKey, programId }), [utf('multisig'), utf('multisig'), createKey.toBuffer()], programId);
  return cases;
}

type StoredMessage = sdk.generated.VaultTransactionMessage;
function stored(compact: sdk.types.TransactionMessage): StoredMessage {
  return {
    ...compact,
    instructions: compact.instructions.map(ix => ({ ...ix, accountIndexes: Uint8Array.from(ix.accountIndexes), data: Uint8Array.from(ix.data) })),
    addressTableLookups: compact.addressTableLookups.map(lookup => ({ ...lookup, writableIndexes: Uint8Array.from(lookup.writableIndexes), readonlyIndexes: Uint8Array.from(lookup.readonlyIndexes) })),
  };
}
function table(label: string, addresses: PublicKey[]): AddressLookupTableAccount {
  return new AddressLookupTableAccount({ key: publicKey(label), state: { deactivationSlot: MAX_U64, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, authority: undefined, addresses } });
}
function tableJson(lookup: AddressLookupTableAccount): Json {
  return json({ key: lookup.key, addresses: lookup.state.addresses, authority: null, deactivationSlot: lookup.state.deactivationSlot, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0 });
}
function innerIxJson(ix: TransactionInstruction): Json {
  return json({ programId: ix.programId, accounts: ix.keys, dataHex: ix.data.toString('hex') });
}
function resolve(message: StoredMessage, tables: AddressLookupTableAccount[]): TransactionInstruction[] {
  const writable: PublicKey[] = [];
  const readonly: PublicKey[] = [];
  for (const lookup of message.addressTableLookups) {
    const addresses = required(tables.find(t => t.key.equals(lookup.accountKey))).state.addresses;
    for (const index of lookup.writableIndexes) writable.push(required(addresses[index]));
    for (const index of lookup.readonlyIndexes) readonly.push(required(addresses[index]));
  }
  // Solana orders loaded addresses globally: all writable, then all readonly.
  const keys = [...message.accountKeys, ...writable, ...readonly];
  return message.instructions.map(ix => new TransactionInstruction({
    programId: required(keys[ix.programIdIndex]),
    keys: Array.from(ix.accountIndexes, index => ({ pubkey: required(keys[index]), isSigner: index < message.numSigners, isWritable: index < message.accountKeys.length ? sdk.utils.isStaticWritableIndex(message, index) : index < message.accountKeys.length + writable.length })),
    data: Buffer.from(ix.data),
  }));
}

type MessageCase = {
  name: string; instructions: TransactionInstruction[]; tables: AddressLookupTableAccount[];
  compactBytes: Buffer; message: StoredMessage; ephemeralSignerBumps: Uint8Array;
};
function messages(): MessageCase[] {
  const transfer = SystemProgram.transfer({ fromPubkey: vault, toPubkey: destination, lamports: 9007199254740993n });
  const data = Buffer.from(Array.from({ length: 260 }, (_, i) => i % 256));
  const program = publicKey('inner-program');
  const writable = publicKey('inner-writable');
  const readonly = publicKey('inner-readonly');
  const instruction = new TransactionInstruction({
    programId: program,
    keys: [
      { pubkey: vault, isSigner: true, isWritable: true },
      { pubkey: writable, isSigner: false, isWritable: true },
      { pubkey: readonly, isSigner: false, isWritable: false },
      { pubkey: destination, isSigner: false, isWritable: true },
    ], data,
  });
  const twoInstructions = [instruction, new TransactionInstruction({ programId: publicKey('second-program'), keys: [{ pubkey: publicKey('second-writable'), isSigner: false, isWritable: true }], data: Buffer.from([9, 8, 7]) })];
  const ephemeralCreate = new TransactionInstruction({ programId: program, keys: [{ pubkey: vault, isSigner: true, isWritable: true }, { pubkey: ephemeral, isSigner: true, isWritable: true }], data: Buffer.from([1, 2, 3]) });
  const cases = [
    { name: 'transfer_no_lookup', instructions: [transfer], tables: [], ephemeralSignerBumps: new Uint8Array() },
    { name: 'one_lookup_program_loaded', instructions: [instruction], tables: [table('table-one', [publicKey('unused'), destination, readonly, program, writable])], ephemeralSignerBumps: new Uint8Array() },
    { name: 'two_lookups_mixed', instructions: twoInstructions, tables: [table('table-one', [program, writable, readonly]), table('table-two', [destination, publicKey('second-program'), publicKey('second-writable')])], ephemeralSignerBumps: new Uint8Array() },
    { name: 'ephemeral_signer', instructions: [ephemeralCreate], tables: [], ephemeralSignerBumps: Uint8Array.from([ephemeralBump]) },
    { name: 'empty_message', instructions: [], tables: [], ephemeralSignerBumps: new Uint8Array() },
  ];
  return cases.map(c => {
    const message = new TransactionMessage({ payerKey: vault, recentBlockhash: blockhash, instructions: c.instructions });
    const compactBytes = Buffer.from(sdk.utils.transactionMessageToMultisigTransactionMessageBytes({ message, addressLookupTableAccounts: c.tables, vaultPda: vault }));
    const [compact, consumed] = sdk.types.transactionMessageBeet.deserialize(compactBytes);
    assert.equal(consumed, compactBytes.length);
    return { ...c, compactBytes, message: stored(compact) };
  });
}

function messageVectors(cases: MessageCase[]): Vector[] {
  return cases.map(c => {
    const [borsh] = g.vaultTransactionMessageBeet.serialize(c.message);
    const resolvedInstructions = resolve(c.message, c.tables);
    // Expected instructions originate in builder parameters, independent of a product decoder.
    assert.deepEqual(resolvedInstructions.map(innerIxJson), c.instructions.map(innerIxJson));
    return {
      name: c.name,
      input: json({ vault, blockhash, instructions: c.instructions.map(innerIxJson), lookupTables: c.tables.map(tableJson), ephemeralSignerBumps: c.ephemeralSignerBumps }),
      expected: json({ compactHex: c.compactBytes.toString('hex'), storedBorshHex: borsh.toString('hex'), message: c.message, resolvedInstructions: c.instructions.map(innerIxJson) }),
    };
  });
}

function configActions(): sdk.generated.ConfigAction[] {
  return [
    { __kind: 'AddMember', newMember: { key: publicKey('new-member'), permissions: { mask: 1 } } },
    { __kind: 'RemoveMember', oldMember: member },
    { __kind: 'ChangeThreshold', newThreshold: 1 },
    { __kind: 'SetTimeLock', newTimeLock: 86400 },
    { __kind: 'AddSpendingLimit', createKey, vaultIndex: 255, mint, amount: bn(MAX_U64), period: sdk.types.Period.Month, members: [member], destinations: [destination] },
    { __kind: 'RemoveSpendingLimit', spendingLimit },
    { __kind: 'SetRentCollector', newRentCollector: rentCollector },
    { __kind: 'SetRentCollector', newRentCollector: null },
  ];
}
function vaultAccount(c: MessageCase): sdk.accounts.VaultTransaction {
  return sdk.accounts.VaultTransaction.fromArgs({ multisig, creator, index: bn(HIGH_INDEX), bump: transactionBump, vaultIndex: 0, vaultBump, ephemeralSignerBumps: c.ephemeralSignerBumps, message: c.message });
}
function accountVectors(messageCases: MessageCase[]): Vector[] {
  const cases: Vector[] = [];
  function add(name: string, accountType: string, args: unknown, value: { serialize(): [Buffer, number] }, address: PublicKey | null): void {
    const [data, size] = value.serialize();
    assert.equal(size, data.length);
    cases.push({ name, input: json({ accountType, address, owner: sdk.PROGRAM_ID, dataHex: data.toString('hex') }), expected: json(args) });
  }
  for (const collector of [null, rentCollector]) {
    const args = { createKey, configAuthority: collector ? configAuthority : PublicKey.default, threshold: 2, timeLock: collector ? 3600 : 0, transactionIndex: bn(HIGH_INDEX), staleTransactionIndex: bn(1n), rentCollector: collector, bump: multisigBump, members };
    add(`multisig_rent_${collector ? 'some' : 'none'}`, 'Multisig', args, sdk.accounts.Multisig.fromArgs(args), multisig);
  }
  const statuses: sdk.generated.ProposalStatus[] = [
    { __kind: 'Draft', timestamp: bn(-1n) }, { __kind: 'Active', timestamp: bn(1700000000n) },
    { __kind: 'Rejected', timestamp: bn(1700000001n) }, { __kind: 'Approved', timestamp: bn(1700000002n) },
    { __kind: 'Executing' }, { __kind: 'Executed', timestamp: bn(1700000003n) },
    { __kind: 'Cancelled', timestamp: bn(1700000004n) },
  ];
  for (const status of statuses) {
    const args = { multisig, transactionIndex: bn(HIGH_INDEX), status, bump: proposalBump, approved: status.__kind === 'Approved' ? members.map(m => m.key) : [], rejected: status.__kind === 'Rejected' ? [member] : [], cancelled: status.__kind === 'Cancelled' ? members.map(m => m.key) : [] };
    add(`proposal_${status.__kind.toLowerCase()}`, 'Proposal', args, sdk.accounts.Proposal.fromArgs(args), proposal);
  }
  for (const c of messageCases) {
    const value = vaultAccount(c);
    add(`vault_transaction_${c.name}`, 'VaultTransaction', value, value, transaction);
  }
  for (const [i, action] of configActions().entries()) {
    const args = { multisig, creator, index: bn(HIGH_INDEX), bump: transactionBump, actions: [action] };
    add(`config_${action.__kind}_${i}`, 'ConfigTransaction', args, sdk.accounts.ConfigTransaction.fromArgs(args), transaction);
  }
  for (const period of [sdk.types.Period.OneTime, sdk.types.Period.Day, sdk.types.Period.Week, sdk.types.Period.Month]) {
    const args = { multisig, createKey, vaultIndex: 255, mint, amount: bn(MAX_U64), period, remainingAmount: bn(HIGH_INDEX), lastReset: bn(1700000000n), bump: spendingLimitBump, members: [member], destinations: period === sdk.types.Period.OneTime ? [] : [destination] };
    add(`spending_limit_${period}`, 'SpendingLimit', args, sdk.accounts.SpendingLimit.fromArgs(args), spendingLimit);
  }
  const batchArgs = { multisig, creator, index: bn(HIGH_INDEX), bump: transactionBump, vaultIndex: 0, vaultBump, size: 2, executedTransactionIndex: 1 };
  add('batch', 'Batch', batchArgs, sdk.accounts.Batch.fromArgs(batchArgs), transaction);
  const ephemeralMessage = required(messageCases.find(c => c.name === 'ephemeral_signer'));
  const batchTxArgs = { bump: batchTransactionBump, ephemeralSignerBumps: ephemeralMessage.ephemeralSignerBumps, message: ephemeralMessage.message };
  add('vault_batch_transaction', 'VaultBatchTransaction', batchTxArgs, sdk.accounts.VaultBatchTransaction.fromArgs(batchTxArgs), batchTransaction);
  const bufferArgs = { multisig, creator, bufferIndex: 255, vaultIndex: 0, finalBufferHash: Array.from(createHash('sha256').update(ephemeralMessage.compactBytes).digest()), finalBufferSize: ephemeralMessage.compactBytes.length, buffer: ephemeralMessage.compactBytes.subarray(0, 32) };
  add('transaction_buffer_partial', 'TransactionBuffer', bufferArgs, sdk.accounts.TransactionBuffer.fromArgs(bufferArgs), transactionBuffer);
  const configArgs = { authority: configAuthority, multisigCreationFee: bn(0n), treasury, reserved: Array<number>(64).fill(0) };
  add('program_config', 'ProgramConfig', configArgs, sdk.accounts.ProgramConfig.fromArgs(configArgs), sdk.getProgramConfigPda({})[0]);
  return cases;
}

function instructionVectors(messageCases: MessageCase[]): Vector[] {
  const cases: Vector[] = [];
  function add(name: string, builder: string, accounts: unknown, args: unknown, ix: TransactionInstruction): void {
    cases.push({ name, input: json({ builder, accounts, args }), expected: ixJson(ix) });
  }
  const votes = { multisig, member, proposal };
  for (const memo of [null, '', 'Approve treasury transfer — 承認']) {
    for (const [name, builder, build] of [
      ['proposal_approve', 'createProposalApproveInstruction', g.createProposalApproveInstruction],
      ['proposal_reject', 'createProposalRejectInstruction', g.createProposalRejectInstruction],
      ['proposal_cancel', 'createProposalCancelInstruction', g.createProposalCancelInstruction],
    ] as const) {
      const args = { args: { memo } };
      add(`${name}${memo === null ? '' : memo === '' ? '_memo_empty' : '_memo_utf8'}`, builder, votes, args, build(votes, args));
    }
    const accounts = { proposalVoteItemMultisig: multisig, proposalVoteItemMember: member, proposalVoteItemProposal: proposal };
    const args = { args: { memo } };
    add(`proposal_cancel_v2${memo === null ? '' : memo === '' ? '_memo_empty' : '_memo_utf8'}`, 'createProposalCancelV2Instruction', accounts, args, g.createProposalCancelV2Instruction(accounts, args));
  }
  add('proposal_activate', 'createProposalActivateInstruction', votes, null, g.createProposalActivateInstruction(votes));
  const createAccounts = { multisig, transaction, creator, rentPayer };
  for (const draft of [false, true]) {
    const accounts = { multisig, proposal, creator, rentPayer };
    const args = { args: { transactionIndex: bn(HIGH_INDEX), draft } };
    add(`proposal_create_${draft ? 'draft' : 'active'}`, 'createProposalCreateInstruction', accounts, args, g.createProposalCreateInstruction(accounts, args));
  }
  for (const collector of [null, rentCollector]) {
    const accounts = { programConfig: sdk.getProgramConfigPda({})[0], treasury, multisig, createKey, creator };
    const args = { args: { configAuthority: null, threshold: 2, members, timeLock: collector ? 3600 : 0, rentCollector: collector, memo: null } };
    add(`multisig_create_v2_${collector ? 'some' : 'none'}`, 'createMultisigCreateV2Instruction', accounts, args, g.createMultisigCreateV2Instruction(accounts, args));
  }
  for (const c of messageCases) {
    const args = { args: { vaultIndex: 0, ephemeralSigners: c.ephemeralSignerBumps.length, transactionMessage: c.compactBytes, memo: null } };
    add(`vault_transaction_create_${c.name}`, 'createVaultTransactionCreateInstruction', createAccounts, args, g.createVaultTransactionCreateInstruction(createAccounts, args));
  }
  const configArgs = { args: { actions: configActions(), memo: 'Treasury policy' } };
  add('config_transaction_create', 'createConfigTransactionCreateInstruction', createAccounts, configArgs, g.createConfigTransactionCreateInstruction(createAccounts, configArgs));
  const executeAccounts = { multisig, member, proposal, transaction };
  for (const includeRentPayer of [false, true]) {
    const accounts = includeRentPayer ? { ...executeAccounts, rentPayer, systemProgram: SystemProgram.programId, anchorRemainingAccounts: [{ pubkey: spendingLimit, isSigner: false, isWritable: true }] } : executeAccounts;
    add(`config_transaction_execute_${includeRentPayer ? 'realloc' : 'no_realloc'}`, 'createConfigTransactionExecuteInstruction', accounts, null, g.createConfigTransactionExecuteInstruction(accounts));
  }
  const c = required(messageCases[0]);
  const bufferAccounts = { multisig, transactionBuffer, creator, rentPayer };
  const bufferArgs = { args: { bufferIndex: 255, vaultIndex: 0, finalBufferHash: Array.from(createHash('sha256').update(c.compactBytes).digest()), finalBufferSize: c.compactBytes.length, buffer: c.compactBytes.subarray(0, 32) } };
  add('transaction_buffer_create', 'createTransactionBufferCreateInstruction', bufferAccounts, bufferArgs, g.createTransactionBufferCreateInstruction(bufferAccounts, bufferArgs));
  const extendArgs = { args: { buffer: c.compactBytes.subarray(32) } };
  add('transaction_buffer_extend', 'createTransactionBufferExtendInstruction', bufferAccounts, extendArgs, g.createTransactionBufferExtendInstruction(bufferAccounts, extendArgs));
  add('transaction_buffer_close', 'createTransactionBufferCloseInstruction', bufferAccounts, null, g.createTransactionBufferCloseInstruction(bufferAccounts));
  const fromBufferAccounts = { vaultTransactionCreateItemMultisig: multisig, vaultTransactionCreateItemTransaction: transaction, vaultTransactionCreateItemCreator: creator, vaultTransactionCreateItemRentPayer: rentPayer, vaultTransactionCreateItemSystemProgram: SystemProgram.programId, transactionBuffer, creator };
  const fromBufferArgs = { args: { vaultIndex: 0, ephemeralSigners: 0, transactionMessage: Uint8Array.from([0, 0, 0, 0, 0, 0]), memo: null } };
  add('vault_transaction_create_from_buffer', 'createVaultTransactionCreateFromBufferInstruction', fromBufferAccounts, fromBufferArgs, g.createVaultTransactionCreateFromBufferInstruction(fromBufferAccounts, fromBufferArgs));
  const batchAccounts = { multisig, batch: transaction, creator, rentPayer };
  const batchArgs = { args: { vaultIndex: 0, memo: null } };
  add('batch_create', 'createBatchCreateInstruction', batchAccounts, batchArgs, g.createBatchCreateInstruction(batchAccounts, batchArgs));
  const batchAddAccounts = { multisig, proposal, batch: transaction, transaction: batchTransaction, member, rentPayer };
  const batchAddArgs = { args: { ephemeralSigners: 0, transactionMessage: c.compactBytes } };
  add('batch_add_transaction', 'createBatchAddTransactionInstruction', batchAddAccounts, batchAddArgs, g.createBatchAddTransactionInstruction(batchAddAccounts, batchAddArgs));
  const batchExecAccounts = { multisig, proposal, batch: transaction, transaction: batchTransaction, member, anchorRemainingAccounts: [{ pubkey: vault, isSigner: false, isWritable: true }, { pubkey: destination, isSigner: false, isWritable: true }, { pubkey: SystemProgram.programId, isSigner: false, isWritable: false }] };
  add('batch_execute_transaction', 'createBatchExecuteTransactionInstruction', batchExecAccounts, null, g.createBatchExecuteTransactionInstruction(batchExecAccounts));
  const closeAccounts = { multisig, proposal, transaction, rentCollector };
  add('vault_transaction_accounts_close', 'createVaultTransactionAccountsCloseInstruction', closeAccounts, null, g.createVaultTransactionAccountsCloseInstruction(closeAccounts));
  add('config_transaction_accounts_close', 'createConfigTransactionAccountsCloseInstruction', closeAccounts, null, g.createConfigTransactionAccountsCloseInstruction(closeAccounts));
  const batchCloseAccounts = { ...closeAccounts, batch: transaction, transaction: batchTransaction };
  add('batch_accounts_close', 'createBatchAccountsCloseInstruction', batchCloseAccounts, null, g.createBatchAccountsCloseInstruction(batchCloseAccounts));
  add('vault_batch_transaction_account_close', 'createVaultBatchTransactionAccountCloseInstruction', batchCloseAccounts, null, g.createVaultBatchTransactionAccountCloseInstruction(batchCloseAccounts));
  const controlled = { multisig, configAuthority, rentPayer, systemProgram: SystemProgram.programId };
  for (const action of configActions()) {
    switch (action.__kind) {
      case 'AddMember': {
        const args = { args: { newMember: action.newMember, memo: null } };
        add('multisig_add_member', 'createMultisigAddMemberInstruction', controlled, args, g.createMultisigAddMemberInstruction(controlled, args)); break;
      }
      case 'RemoveMember': {
        const args = { args: { oldMember: action.oldMember, memo: null } };
        add('multisig_remove_member', 'createMultisigRemoveMemberInstruction', controlled, args, g.createMultisigRemoveMemberInstruction(controlled, args)); break;
      }
      case 'ChangeThreshold': {
        const args = { args: { newThreshold: action.newThreshold, memo: null } };
        add('multisig_change_threshold', 'createMultisigChangeThresholdInstruction', controlled, args, g.createMultisigChangeThresholdInstruction(controlled, args)); break;
      }
      case 'SetTimeLock': {
        const args = { args: { timeLock: action.newTimeLock, memo: null } };
        add('multisig_set_time_lock', 'createMultisigSetTimeLockInstruction', controlled, args, g.createMultisigSetTimeLockInstruction(controlled, args)); break;
      }
      case 'AddSpendingLimit': {
        const { __kind: _, ...fields } = action;
        const accounts = { ...controlled, spendingLimit };
        const args = { args: { ...fields, memo: null } };
        add('multisig_add_spending_limit', 'createMultisigAddSpendingLimitInstruction', accounts, args, g.createMultisigAddSpendingLimitInstruction(accounts, args)); break;
      }
      case 'RemoveSpendingLimit': {
        const accounts = { ...controlled, spendingLimit, rentCollector };
        const args = { args: { memo: null } };
        add('multisig_remove_spending_limit', 'createMultisigRemoveSpendingLimitInstruction', accounts, args, g.createMultisigRemoveSpendingLimitInstruction(accounts, args)); break;
      }
      case 'SetRentCollector': {
        const args = { args: { rentCollector: action.newRentCollector, memo: null } };
        add(`multisig_set_rent_collector_${action.newRentCollector ? 'some' : 'none'}`, 'createMultisigSetRentCollectorInstruction', controlled, args, g.createMultisigSetRentCollectorInstruction(controlled, args)); break;
      }
    }
  }
  const authorityArgs = { args: { configAuthority: PublicKey.default, memo: null } };
  add('multisig_set_config_authority', 'createMultisigSetConfigAuthorityInstruction', controlled, authorityArgs, g.createMultisigSetConfigAuthorityInstruction(controlled, authorityArgs));
  for (const token of [false, true]) {
    const accounts = token ? { multisig, member, spendingLimit, vault, destination, mint, vaultTokenAccount: publicKey('vault-token'), destinationTokenAccount: publicKey('destination-token'), tokenProgram: new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA') } : { multisig, member, spendingLimit, vault, destination };
    const args = { args: { amount: bn(HIGH_INDEX), decimals: token ? 6 : 9, memo: null } };
    add(`spending_limit_use_${token ? 'token' : 'sol'}`, 'createSpendingLimitUseInstruction', accounts, args, g.createSpendingLimitUseInstruction(accounts, args));
  }
  const limit = { units: 400000 };
  add('compute_unit_limit', 'ComputeBudgetProgram.setComputeUnitLimit', {}, limit, ComputeBudgetProgram.setComputeUnitLimit(limit));
  const heap = { bytes: 262144 };
  add('request_heap_frame', 'ComputeBudgetProgram.requestHeapFrame', {}, heap, ComputeBudgetProgram.requestHeapFrame(heap));
  return cases;
}

// Only these two fixture reads exist. Any accidental RPC method is an immediate error.
function offlineConnection(c: MessageCase): Connection {
  const data = vaultAccount(c).serialize()[0];
  const connection = {
    async getAccountInfo(address: PublicKey): Promise<AccountInfo<Buffer>> {
      assert(address.equals(transaction), 'Unexpected account read');
      return { data, executable: false, lamports: 0, owner: sdk.PROGRAM_ID, rentEpoch: 0 };
    },
    async getAddressLookupTable(address: PublicKey) {
      return { context: { slot: 0 }, value: required(c.tables.find(t => t.key.equals(address))) };
    },
  };
  return new Proxy(connection, {
    get(target, key, receiver) {
      assert(key === 'getAccountInfo' || key === 'getAddressLookupTable', `Network access refused: ${String(key)}`);
      return Reflect.get(target, key, receiver);
    },
  }) as unknown as Connection;
}

function transactionVector(name: string, input: unknown, tx: VersionedTransaction | Transaction): Vector {
  const wire = tx instanceof Transaction ? tx.serialize({ requireAllSignatures: false, verifySignatures: false }) : Buffer.from(tx.serialize());
  const message = tx instanceof Transaction ? tx.compileMessage() : tx.message;
  const keys = message.staticAccountKeys;
  const signers = keys.slice(0, message.header.numRequiredSignatures);
  return { name, input: json(input), expected: json({ version: message.version, wireHex: wire.toString('hex'), messageHex: Buffer.from(message.serialize()).toString('hex'), byteLength: wire.length, requiredSigners: signers, signatures: signers.map(() => '00'.repeat(64)) }) };
}

export async function buildCorpus(): Promise<Record<string, string>> {
  const require = createRequire(import.meta.url);
  const sdkPackage = require('@sqds/multisig/package.json') as { version: string };
  assert.equal(sdkPackage.version, '2.1.4');
  const capabilities = ['createTransactionBufferCreateInstruction', 'createTransactionBufferExtendInstruction', 'createTransactionBufferCloseInstruction', 'createVaultTransactionCreateFromBufferInstruction', 'createProposalCancelV2Instruction'] as const;
  for (const capability of capabilities) assert.equal(typeof g[capability], 'function', `Missing npm SDK capability: ${capability}`);
  const messageCases = messages();
  const ixCases = instructionVectors(messageCases);
  const txCases: Vector[] = [];
  const approve = sdk.instructions.proposalApprove({ multisigPda: multisig, transactionIndex: HIGH_INDEX, member });
  const legacy = new Transaction({ feePayer: member, recentBlockhash: blockhash }).add(approve);
  txCases.push(transactionVector('approve_legacy', { feePayer: member, blockhash, multisig, transactionIndex: HIGH_INDEX, member, instructions: [innerIxJson(approve)], lookupTables: [] }, legacy));
  for (const c of messageCases.filter(c => c.name !== 'empty_message')) {
    const connection = offlineConnection(c);
    const args = { connection, blockhash, feePayer: member, multisigPda: multisig, transactionIndex: HIGH_INDEX, member };
    const { instruction, lookupTableAccounts } = await sdk.instructions.vaultTransactionExecute(args);
    ixCases.push({ name: `vault_transaction_execute_${c.name}`, input: json({ builder: 'instructions.vaultTransactionExecute', multisig, transactionIndex: HIGH_INDEX, member, vaultTransactionDataHex: vaultAccount(c).serialize()[0].toString('hex'), lookupTables: c.tables.map(tableJson) }), expected: ixJson(instruction) });
    const tx = await sdk.transactions.vaultTransactionExecute(args);
    txCases.push(transactionVector(`execute_v0_${c.tables.length}_tables${c.ephemeralSignerBumps.length ? '_ephemeral' : ''}`, { feePayer: member, blockhash, multisig, transactionIndex: HIGH_INDEX, member, vaultTransactionDataHex: vaultAccount(c).serialize()[0].toString('hex'), instructions: [innerIxJson(instruction)], lookupTables: lookupTableAccounts.map(tableJson) }, tx));
  }
  const createArgs = { blockhash, treasury, configAuthority: null, createKey, creator, multisigPda: multisig, threshold: 2, members, timeLock: 0, rentCollector: null };
  const createTx = sdk.transactions.multisigCreateV2(createArgs);
  txCases.push(transactionVector('create_v0_with_create_key', { ...createArgs, instructions: [innerIxJson(sdk.instructions.multisigCreateV2(createArgs))], lookupTables: [] }, createTx));
  const outputs: Record<string, string> = {
    'pda.json': encode(file(pdaVectors())),
    'accounts.json': encode(file(accountVectors(messageCases))),
    'ix.json': encode(file(ixCases)),
    'message.json': encode(file(messageVectors(messageCases))),
    'tx.json': encode(file(txCases)),
  };
  outputs['manifest.json'] = encode({
    format: 'vectors-v1', generatedBy: '@sqds/multisig@2.1.4', programId: sdk.PROGRAM_ADDRESS,
    oracle: { packageVersion: sdkPackage.version, esmEntrySha256: sha256(readFileSync(new URL(import.meta.resolve('@sqds/multisig')))), cjsEntrySha256: sha256(readFileSync(require.resolve('@sqds/multisig'))), bufferAndCancelV2: capabilities, vendored: false },
    network: 'offline',
    encodings: { publicKeys: 'base58', bytes: 'hex fields or integer arrays', u64: 'decimal strings', i64: 'decimal strings', unsignedSignatures: '64 zero bytes per required signer' },
    files: Object.fromEntries(Object.entries(outputs).map(([name, contents]) => [name, { sha256: sha256(contents), cases: (JSON.parse(contents) as VectorFile).cases.length }])),
  });
  return outputs;
}
