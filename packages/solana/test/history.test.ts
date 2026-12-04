import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  VerifiedSignatureHistorySchema,
  VerifiedTransactionReadSchema,
} from '@opensquadron/contracts';
import { ProtocolError, SolanaRpc } from '../src/index.ts';
import { A, B, ENDPOINTS, MINT, SIG, SYS, fixture } from './support.ts';

const SIG2 = '2'.repeat(64);

const sampleRawTx = (overrides: Record<string, unknown> = {}) => ({
  slot: 477537189,
  blockTime: 1764806405,
  meta: {
    err: null,
    loadedAddresses: { writable: [A], readonly: [B] },
    innerInstructions: [{ index: 0, instructions: [{ programIdIndex: 0, accounts: [1, 2], data: '2L7J8' }] }],
  },
  transaction: {
    signatures: [SIG],
    message: {
      accountKeys: [SYS, A, B, MINT],
      instructions: [{ programIdIndex: 0, accounts: [1, 2], data: 'FT5CR5' }],
    },
  },
  ...overrides,
});

test('getSignaturesForAddressVerified agrees across two independent endpoints and validates schema', async () => {
  const { rpc, calls } = fixture(call => {
    assert.equal(call.method, 'getSignaturesForAddress');
    return [
      { signature: SIG, slot: 477537189, err: null },
      { signature: SIG2, slot: 477537186, err: { InstructionError: [0, { Custom: 3012 }] } },
    ];
  });
  const res = await rpc.getSignaturesForAddressVerified(A, { commitment: 'confirmed', limit: 25 });
  assert.deepEqual(VerifiedSignatureHistorySchema.parse(res), res);
  assert.equal(res.read.match, true);
  assert.deepEqual(res.read.endpoints, ENDPOINTS);
  assert.equal(res.signatures.length, 2);
  assert.equal(res.signatures[0]!.err, null);
  assert.equal(res.signatures[1]!.err, '{"InstructionError":[0,{"Custom":3012}]}');
  assert.deepEqual(new Set(calls.map(c => c.endpoint)), new Set(ENDPOINTS));
});

test('getSignaturesForAddressVerified returns empty payload and match: false on disagreement', async () => {
  const { rpc } = fixture(call =>
    call.endpoint === ENDPOINTS[0]
      ? [{ signature: SIG, slot: 100, err: null }]
      : [],
  );
  const res = await rpc.getSignaturesForAddressVerified(A);
  assert.deepEqual(res, { signatures: [], read: { match: false, endpoints: ENDPOINTS } });
});

test('getTransactionVerified agrees across two endpoints and preserves loadedAddresses and innerInstructions', async () => {
  const { rpc, calls } = fixture(call => {
    assert.equal(call.method, 'getTransaction');
    assert.deepEqual(call.params[1], { commitment: 'confirmed', encoding: 'json', maxSupportedTransactionVersion: 0 });
    return sampleRawTx();
  });
  const res = await rpc.getTransactionVerified(SIG, { commitment: 'confirmed' });
  assert.deepEqual(VerifiedTransactionReadSchema.parse(res), res);
  assert.equal(res.read.match, true);
  assert.equal(res.transaction?.slot, 477537189);
  assert.deepEqual(res.transaction?.meta?.loadedAddresses, { writable: [A], readonly: [B] });
  assert.equal(res.transaction?.meta?.innerInstructions?.[0]?.instructions[0]?.data, '2L7J8');
  assert.deepEqual(new Set(calls.map(c => c.endpoint)), new Set(ENDPOINTS));

  // Both returning null is a matching absence.
  const missing = fixture(() => null);
  assert.deepEqual(await missing.rpc.getTransactionVerified(SIG), {
    transaction: null,
    read: { match: true, endpoints: ENDPOINTS },
  });
});

test('getTransactionVerified returns null and match: false when endpoints disagree on instructions, err, or presence', async () => {
  const oneNull = fixture(call => call.endpoint === ENDPOINTS[0] ? sampleRawTx() : null);
  assert.deepEqual(await oneNull.rpc.getTransactionVerified(SIG), {
    transaction: null,
    read: { match: false, endpoints: ENDPOINTS },
  });

  const diffIx = fixture(call => call.endpoint === ENDPOINTS[0]
    ? sampleRawTx()
    : sampleRawTx({
        transaction: {
          signatures: [SIG],
          message: { accountKeys: [SYS, A, B, MINT], instructions: [] },
        },
      }));
  assert.deepEqual(await diffIx.rpc.getTransactionVerified(SIG), {
    transaction: null,
    read: { match: false, endpoints: ENDPOINTS },
  });
});

test('verified history enforces the same independent-domain, HTTPS, commitment, and protocol rules as readVerified', async () => {
  const sameDomain = new SolanaRpc(['https://a.provider.example/', 'https://b.provider.example/']);
  await assert.rejects(sameDomain.getSignaturesForAddressVerified(A), /independent RPC domains/);
  await assert.rejects(sameDomain.getTransactionVerified(SIG), /independent RPC domains/);

  const insecure = new SolanaRpc(['http://one.example/', 'https://two.example/']);
  await assert.rejects(insecure.getSignaturesForAddressVerified(A), /HTTPS/);
  await assert.rejects(insecure.getTransactionVerified(SIG), /HTTPS/);

  const processed = fixture(() => [], { commitment: 'processed' });
  await assert.rejects(processed.rpc.getSignaturesForAddressVerified(A), /confirmed or finalized/);
  await assert.rejects(processed.rpc.getTransactionVerified(SIG), /confirmed or finalized/);

  const badWire = fixture(() => [{ signature: 'not-a-sig', slot: 1, err: null }]);
  await assert.rejects(badWire.rpc.getSignaturesForAddressVerified(A), ProtocolError);
});
