import assert from 'node:assert/strict';
import { verify } from 'node:crypto';
import test from 'node:test';
import { PublicKey, Transaction, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import { buildTransactions, lookupTables } from './build.mjs';
import { approve, common, create, execute, multisig, payer, requests } from './fixtures.mjs';

function v0(result) { return VersionedTransaction.deserialize(Buffer.from(result.txB64, 'base64')); }

test('legacy approval equals the SDK instruction compiled as legacy, including u64 and empty signature', async () => {
  const expected = new Transaction({ feePayer: payer, recentBlockhash: common.blockhash }).add(squads.instructions.proposalApprove({
    multisigPda: multisig, transactionIndex: BigInt(approve.transactionIndex), member: payer,
  }));
  const { transactions: [actual] } = await buildTransactions(approve);
  assert.equal(actual.txB64, expected.serialize({ requireAllSignatures: false }).toString('base64'));
  const decoded = Transaction.from(Buffer.from(actual.txB64, 'base64'));
  assert.equal(actual.format, 'legacy');
  assert.deepEqual([...decoded.instructions[0].data.subarray(0, 8)], [144, 37, 164, 136, 188, 216, 42, 248]);
  assert.equal(decoded.signatures[0].signature, null);
});

for (const tableCount of [0, 1, 2]) test(`execute with ${tableCount} tables equals independently enumerated remaining accounts`, async () => {
  const request = execute(tableCount);
  const account = squads.accounts.VaultTransaction.deserialize(Buffer.from(request.transactionAccountB64, 'base64'))[0];
  const tables = lookupTables(request.lookupTables);
  const remaining = [
    ...tables.map((table) => ({ pubkey: table.key, isSigner: false, isWritable: false })),
    ...account.message.accountKeys.map((pubkey) => ({
      pubkey, isSigner: false, isWritable: pubkey.equals(request.vault) || request.destinations.some((key) => key.equals(pubkey)),
    })),
    ...account.message.addressTableLookups.flatMap((lookup) => {
      const table = tables.find((table) => table.key.equals(lookup.accountKey));
      return [
        ...Array.from(lookup.writableIndexes).map((i) => ({ pubkey: table.state.addresses[i], isSigner: false, isWritable: true })),
        ...Array.from(lookup.readonlyIndexes).map((i) => ({ pubkey: table.state.addresses[i], isSigner: false, isWritable: false })),
      ];
    }),
  ];
  const instruction = squads.generated.createVaultTransactionExecuteInstruction({
    multisig, member: payer, transaction: request.transactionPda,
    proposal: squads.getProposalPda({ multisigPda: multisig, transactionIndex: BigInt(request.transactionIndex) })[0],
    anchorRemainingAccounts: remaining,
  });
  const expected = new VersionedTransaction(new TransactionMessage({ payerKey: payer, recentBlockhash: common.blockhash, instructions: [instruction] }).compileToV0Message(tables));
  const { transactions: [actual] } = await buildTransactions(request);
  assert.equal(actual.txB64, Buffer.from(expected.serialize()).toString('base64'));
  assert.equal(v0(actual).message.addressTableLookups.length, tableCount);
  assert.deepEqual(actual.requiredSigners, [payer.toBase58()]);
});

test('pair preserves order, common payer and blockhash with two separate signatures', async () => {
  const request = requests().find((item) => item.id === 'pair').request;
  const actual = await buildTransactions(request);
  assert.equal(actual.transactions.length, 2);
  for (const [i, item] of request.transactions.entries()) {
    assert.equal(actual.transactions[i].txB64, (await buildTransactions(item)).transactions[0].txB64);
  }
  assert.notEqual(actual.transactions[0].txB64, actual.transactions[1].txB64);
});

test('create replay is byte equal to SDK; generated create-key signature survives wallet signing', async () => {
  const fixture = create();
  const replay = (await buildTransactions(fixture.request)).transactions[0];
  assert.equal(replay.txB64, fixture.expected);
  const { createKey, createKeySignatureB64, ...fresh } = fixture.request;
  const actual = (await buildTransactions(fresh)).transactions[0];
  const tx = v0(actual);
  const keyIndex = tx.message.staticAccountKeys.findIndex((key) => key.toBase58() === actual.createKey);
  const signature = Buffer.from(tx.signatures[keyIndex]);
  const publicKey = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), new PublicKey(actual.createKey).toBuffer()]);
  assert.equal(verify(null, tx.message.serialize(), { key: publicKey, format: 'der', type: 'spki' }, signature), true);
  assert.deepEqual([...tx.signatures[0]], Array(64).fill(0));
  const { key } = await import('./fixtures.mjs');
  tx.sign([key('payer')]);
  assert.deepEqual(Buffer.from(tx.signatures[keyIndex]), signature);
});

test('invalid requests fail before producing signing bytes', async () => {
  const invalid = [
    { ...approve, payer: 'bad' }, { ...approve, blockhash: 'bad' },
    { ...approve, transactionIndex: 1 }, { ...approve, transactionIndex: '18446744073709551616' },
    { ...approve, transactionIndex: '-1' }, { ...approve, lastValidBlockHeight: -1 },
    { ...execute(1), lookupTables: [] }, { ...execute(), transactionAccountB64: '!' },
    { ...execute(), transactionIndex: '2' }, { ...execute(), kind: 'execute-with-lookup-table' },
    { ...execute(1), kind: 'execute' }, { ...common, kind: 'pair', transactions: [approve] },
    { ...common, kind: 'pair', transactions: [{ kind: 'pair' }, approve] },
    { ...create().request, threshold: 0 }, { ...create().request, threshold: 2 },
    { ...create().request, createKeySignatureB64: Buffer.alloc(64).toString('base64') },
  ];
  for (const request of invalid) await assert.rejects(() => buildTransactions(request));
});

test('an outer-only table can compress an execute whose inner message has no table', async () => {
  const request = execute();
  request.kind = 'execute-with-lookup-table';
  request.lookupTables = execute(1).lookupTables;
  const actual = (await buildTransactions(request)).transactions[0];
  const tx = v0(actual);
  assert.equal(tx.message.addressTableLookups.length, 1);
  assert.equal(actual.requiredSigners.length, 1);
  const instruction = TransactionMessage.decompile(tx.message, { addressLookupTableAccounts: lookupTables(request.lookupTables) }).instructions[0];
  assert.equal(instruction.programId.toBase58(), squads.PROGRAM_ID.toBase58());
  assert.ok(instruction.keys.some((meta) => meta.pubkey.equals(request.destinations[0]) && meta.isWritable));
});
