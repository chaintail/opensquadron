import assert from 'node:assert/strict';
import { test } from 'node:test';
import { VerifiedTransactionReadSchema } from '@opensquadron/contracts';
import { ProtocolError } from '../src/index.ts';
import { A, B, ENDPOINTS, MINT, SIG, SYS, fixture } from './support.ts';

const header = { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 1 };
const base = {
  version: 'legacy', slot: 51234, blockTime: 1_790_000_000,
  meta: { err: null, innerInstructions: [], loadedAddresses: { writable: [], readonly: [] } },
  transaction: {
    signatures: [SIG],
    message: {
      header, recentBlockhash: MINT, accountKeys: [A, B, SYS],
      instructions: [{ programIdIndex: 2, accounts: [0, 1], data: '3Bxs412MvVNQj175' }],
    },
  },
};
const row = (fields: Record<string, unknown>, version: string | number = 'legacy') => ({
  ...base, version, transaction: { ...base.transaction, message: { ...base.transaction.message, ...fields } },
});
const inspect = (a: unknown, b: unknown = a) =>
  fixture(c => c.endpoint === ENDPOINTS[0] ? a : b).rpc.getTransactionVerified(SIG, {
    commitment: 'finalized', includeStaticHeader: true,
  });

test('only explicit, complete static legacy and v0 projections disclose matched signer and writable counts', async () => {
  for (const response of [base, row({ addressTableLookups: [] }, 0)]) {
    const { rpc, calls } = fixture(() => response);
    const ordinary = await rpc.getTransactionVerified(SIG);
    assert.deepEqual(ordinary, VerifiedTransactionReadSchema.parse(ordinary));
    assert.equal(Object.hasOwn(ordinary, 'staticHeader'), false);
    assert.equal(calls.length, 2);
    assert.deepEqual(await inspect(response), { ...ordinary, staticHeader: header });
  }
  for (const response of [
    row({ header: undefined }), row({ recentBlockhash: undefined }), { ...base, version: undefined },
    row({}, 0), { ...base, meta: { ...base.meta, loadedAddresses: { writable: [A], readonly: [] } } },
    row({ addressTableLookups: [{ accountKey: MINT, writableIndexes: [1], readonlyIndexes: [] }] }, 0),
  ]) {
    const result = await inspect(response);
    assert.equal(result.read.match, true);
    assert.equal(result.staticHeader, null);
  }
});

test('disagreement on time, inner recording, header, blockhash or table lookups withholds the entire paired result', async () => {
  const mismatch = { transaction: null, staticHeader: null, read: { match: false, endpoints: ENDPOINTS } };
  for (const other of [
    { ...base, blockTime: null }, { ...base, blockTime: base.blockTime - 1 },
    { ...base, meta: { ...base.meta, innerInstructions: null } },
    { ...base, meta: { ...base.meta, innerInstructions: undefined } },
    row({ recentBlockhash: A }), row({ header: undefined }),
    row({ header: { ...header, numReadonlyUnsignedAccounts: 2 } }),
  ]) assert.deepEqual(await inspect(base, other), mismatch);
  const table = (index: number) => row({ addressTableLookups: [
    { accountKey: MINT, writableIndexes: [], readonlyIndexes: [index] },
  ] }, 0);
  assert.deepEqual(await inspect(table(1), table(2)), mismatch);
  assert.deepEqual(await inspect(row({ addressTableLookups: [] }, 0), row({}, 0)), mismatch);
  assert.deepEqual(await inspect(base, null), mismatch);
});

test('shared missing history, block time, metadata and recording remain absent, never success by default', async () => {
  assert.deepEqual(await inspect(null), { transaction: null, staticHeader: null, read: { match: true, endpoints: ENDPOINTS } });
  const unknown = await inspect({ ...base, blockTime: null, meta: null });
  assert.equal(unknown.transaction?.blockTime, null);
  assert.equal(unknown.transaction?.meta, null);
  const incomplete = await inspect({ ...base, meta: { err: null, innerInstructions: null } });
  assert.equal(incomplete.transaction?.meta?.innerInstructions, undefined);
  await assert.rejects(inspect({ ...base, meta: { innerInstructions: [] } }), ProtocolError);
  await assert.rejects(fixture(() => [{ signature: SIG, slot: 2 }]).rpc.getSignaturesForAddressVerified(A), ProtocolError);
});

test('two copies of the same malformed message or substituted signature still fail verification', async () => {
  for (const bad of [
    row({ header: { ...header, numReadonlySignedAccounts: 1 } }), row({ recentBlockhash: 'invalid' }),
    row({ accountKeys: [A, A, SYS] }), row({ accountKeys: [A, B] }),
    row({ addressTableLookups: [{ accountKey: MINT, writableIndexes: [256], readonlyIndexes: [] }] }, 0),
    { ...base, transaction: { ...base.transaction, signatures: ['2'.repeat(64)] } },
    { ...base, meta: { err: null, innerInstructions: [{ index: 1, instructions: [] }] } },
  ]) await assert.rejects(inspect(bad), ProtocolError);
});

test('finalized address history rejects repeated, reordered, oversized and explicitly unfinalized rows', async () => {
  const first = { signature: SIG, slot: 9, err: null, confirmationStatus: 'finalized' };
  const second = { ...first, signature: '2'.repeat(64), slot: 8 };
  for (const entries of [
    [first, first], [second, first], [first, second, { ...second, signature: '3'.repeat(64) }],
    [{ ...first, confirmationStatus: 'confirmed' }], [{ ...first, confirmationStatus: 'processed' }],
  ]) {
    const { rpc } = fixture(() => entries);
    await assert.rejects(rpc.getSignaturesForAddressVerified(A, { commitment: 'finalized', limit: 2 }), ProtocolError);
  }
  const { rpc } = fixture(() => [first, { ...second, slot: first.slot }]);
  assert.equal((await rpc.getSignaturesForAddressVerified(A, { commitment: 'finalized', limit: 2 })).read.match, true);
});
