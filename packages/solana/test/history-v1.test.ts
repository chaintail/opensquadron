import assert from 'node:assert/strict';
import { test } from 'node:test';
import { VerifiedTransactionReadSchema } from '@opensquadron/contracts';
import { ProtocolError } from '../src/index.ts';
import { A, B, ENDPOINTS, MINT, SIG, SYS, fixture } from './support.ts';

const priorityFee = 9_007_199_254_740_992n;
const config = { computeUnitLimit: 30_000, heapSize: null, loadedAccountsDataSizeLimit: 200_000, priorityFee };
const header = { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 1 };

function row(message: Record<string, unknown> = {}, version: number | string = 1) {
  return {
    version, slot: 575_300_000, blockTime: 1_795_900_000,
    meta: {
      err: null,
      loadedAddresses: { writable: [] as string[], readonly: [] as string[] },
      innerInstructions: [{ index: 0, instructions: [{ programIdIndex: 2, accounts: [0, 1], data: '2L7J8' }] }],
    },
    transaction: {
      signatures: [SIG],
      message: {
        header, recentBlockhash: MINT, accountKeys: [A, B, SYS],
        instructions: [{ programIdIndex: 2, accounts: [0, 1], data: 'FT5CR5' }],
        ...(version === 1 ? { transactionConfig: config } : {}), ...message,
      },
    },
  };
}

test('verified history opts in to JSON v1, preserving the public projection for all three formats', async () => {
  for (const version of ['legacy', 0, 1]) {
    const { rpc, calls } = fixture(() => row({}, version));
    const result = await rpc.getTransactionVerified(SIG, { commitment: 'finalized' });
    assert.deepEqual(calls.map(c => c.params[1]), [0, 1].map(() => ({
      commitment: 'finalized', encoding: 'json', maxSupportedTransactionVersion: 1,
    })));
    assert.deepEqual(new Set(calls.map(c => c.endpoint)), new Set(ENDPOINTS));
    assert.equal(result.read.match, true);
    assert.deepEqual(result.transaction?.transaction.message.accountKeys, [A, B, SYS]);
    assert.equal(result.transaction?.meta?.innerInstructions?.[0]?.instructions[0]?.data, '2L7J8');
    assert.deepEqual(VerifiedTransactionReadSchema.parse(result), result);
  }
});

test('v1 compares the precise resource config, header and blockhash alongside the instructions', async () => {
  for (const other of [
    row({ transactionConfig: { ...config, priorityFee: priorityFee + 1n } }),
    row({ transactionConfig: { ...config, priorityFee: null } }),
    row({ transactionConfig: { ...config, heapSize: 32_768 } }),
    row({ transactionConfig: { ...config, computeUnitLimit: 30_001 } }),
    row({ transactionConfig: { ...config, loadedAccountsDataSizeLimit: 201_000 } }),
    row({ header: { ...header, numReadonlyUnsignedAccounts: 2 } }),
    row({ recentBlockhash: A }),
    row({}, 0),
  ]) {
    const { rpc } = fixture(c => c.endpoint === ENDPOINTS[0] ? row() : other);
    const result = await rpc.getTransactionVerified(SIG);
    assert.equal(result.read.match, false);
    assert.equal(result.transaction, null);
  }
});

test('v1 normalizes field order, allows explicit nulls, and compares the full unsigned fee range', async () => {
  for (const fee of [null, 0n, (1n << 64n) - 1n]) {
    const fields = { ...config, priorityFee: fee, computeUnitLimit: null, loadedAccountsDataSizeLimit: null };
    const { rpc } = fixture(c => row({ transactionConfig:
      c.endpoint === ENDPOINTS[0] ? fields : Object.fromEntries(Object.entries(fields).reverse()) }));
    assert.equal((await rpc.getTransactionVerified(SIG)).read.match, true);
  }
});

test('a pair repeating a malformed v1, unsupported version or wrong transaction is never a verified history entry', async () => {
  const wrongSig = row();
  wrongSig.transaction.signatures[0] = '2'.repeat(64);
  const lookup = row();
  lookup.meta.loadedAddresses.writable.push(B);
  const badInner = row();
  badInner.meta.innerInstructions[0]!.instructions[0]!.accounts[0] = 3;
  for (const response of [
    row({ transactionConfig: null }), row({ transactionConfig: undefined }),
    row({ transactionConfig: { ...config, heapSize: undefined } }),
    row({ transactionConfig: { ...config, computeUnitLimit: -1 } }),
    row({ transactionConfig: { ...config, loadedAccountsDataSizeLimit: 2 ** 32 } }),
    row({ transactionConfig: { ...config, priorityFee: 1n << 64n } }),
    row({ transactionConfig: { ...config, unknown: 1 } }),
    row({ transactionConfig: config }, 0), row({ transactionConfig: null }, 'legacy'),
    row({ addressTableLookups: [] }), row({ header: { ...header, numRequiredSignatures: 2 } }),
    row({ header: undefined }), row({ recentBlockhash: undefined }), row({ accountKeys: [A, B] }),
    row({}, 2), wrongSig, lookup, badInner,
  ]) {
    const { rpc } = fixture(() => response);
    await assert.rejects(rpc.getTransactionVerified(SIG), ProtocolError);
  }
});
