import assert from 'node:assert/strict';
import test from 'node:test';
import { createRpc, checkTransaction, verifyLive } from './live.mjs';
import { entry, transaction, status, failure, programId, signer, other } from './fixtures.mjs';

test('finalized success and expected on-chain Unauthorized failure are both valid', () => {
  assert.equal(checkTransaction(entry(), status(), transaction()).slot, 123);
  assert.deepEqual(checkTransaction(entry({ expectedError: failure, expectedErrorName: 'Unauthorized' }), status(failure), transaction(failure)).error, failure);
});

test('missing, confirmed-only, pruned, mismatched and unexpected errors fail', () => {
  for (const [s, tx] of [
    [null, transaction()], [status(), null], [{ ...status(), confirmationStatus: 'confirmed' }, transaction()],
    [status(), { ...transaction(), slot: 124 }], [status(failure), transaction(failure)],
    [status(), transaction(failure)], [status(), { ...transaction(), meta: null }],
    [status(), { ...transaction(), transaction: { ...transaction().transaction, signatures: ['wrong'] } }],
  ]) assert.throws(() => checkTransaction(entry(), s, tx));
  assert.throws(() => checkTransaction(entry({ expectedError: failure }), status(), transaction()), /unexpected error/);
  assert.throws(() => checkTransaction(entry({ expectedError: { InstructionError: [0, { Custom: 6001 }] } }), status(failure), transaction(failure)), /unexpected error/);
});

test('an account or log mention is insufficient: program must be invoked and signer must sign', () => {
  const tx = transaction();
  tx.transaction.message.instructions = [{ programId: other }];
  assert.throws(() => checkTransaction(entry(), status(), tx), /program was not invoked/);
  tx.meta.innerInstructions = [{ index: 0, instructions: [{ programId }] }];
  checkTransaction(entry(), status(), tx);
  tx.transaction.message.accountKeys[0].signer = false;
  assert.throws(() => checkTransaction(entry(), status(), tx), /signer did not sign/);
});

test('v0 compiled CPI instructions resolve writable then readonly loaded addresses', () => {
  const tx = transaction();
  tx.transaction.message = { accountKeys: [signer, other], header: { numRequiredSignatures: 1 }, instructions: [{ programIdIndex: 1 }] };
  tx.meta.loadedAddresses = { writable: [other], readonly: [programId] };
  tx.meta.innerInstructions = [{ index: 0, instructions: [{ programIdIndex: 3 }] }];
  checkTransaction(entry(), status(), tx);
  tx.meta.innerInstructions = [];
  assert.throws(() => checkTransaction(entry(), status(), tx), /program was not invoked/);
});

test('expected error name is bound to the expected invocation, not a memo or another program', () => {
  const wanted = entry({ expectedError: failure, expectedErrorName: 'Unauthorized' });
  for (const logs of [null, [], ['Program log: Unauthorized'], [
    `Program ${other} invoke [1]`, 'Program log: Error Code: Unauthorized.', `Program ${other} success`,
  ]]) {
    const tx = transaction(failure); tx.meta.logMessages = logs;
    assert.throws(() => checkTransaction(wanted, status(failure), tx), /error name absent/);
  }
});

test('all records are checked even when one fails, and repeated signatures share RPC reads', async () => {
  const calls = [];
  const rpc = async (method, params) => {
    calls.push({ method, params });
    return method === 'getSignatureStatuses' ? { value: [status()] } : transaction();
  };
  const results = await verifyLive([entry(), entry({ signer: other }), entry()], rpc);
  assert.deepEqual(results.map(r => r.status), ['PASS', 'FAIL', 'PASS']);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].params[1], { searchTransactionHistory: true });
  assert.equal(calls[1].params[1].commitment, 'finalized');
  await assert.rejects(() => verifyLive([], rpc), /no annotated/);
  assert.equal((await verifyLive([entry()], async () => ({ value: [null] })))[0].status, 'FAIL');
});

test('read-only RPC transport rejects HTTP, protocol and JSON-RPC errors', async () => {
  const rpc = createRpc('https://rpc.invalid', { fetchImpl: async (_url, init) => {
    const request = JSON.parse(init.body);
    assert.equal(request.method, 'getTransaction');
    assert(init.signal instanceof AbortSignal);
    return Response.json({ jsonrpc: '2.0', id: request.id, result: null });
  } });
  assert.equal(await rpc('getTransaction', []), null);
  await assert.rejects(() => rpc('sendTransaction', []), /read-only/);
  for (const response of [new Response('', { status: 429 }), Response.json({ jsonrpc: '2.0', id: 1, error: { code: -1 } }),
    Response.json({ jsonrpc: '2.0', id: 2, result: null }), Response.json({ id: 1, result: null })]) {
    const failing = createRpc('https://rpc.invalid', { fetchImpl: async () => response });
    await assert.rejects(() => failing('getTransaction', []));
  }
  assert.throws(() => createRpc('file:///tmp/rpc'), /HTTP/);
});
