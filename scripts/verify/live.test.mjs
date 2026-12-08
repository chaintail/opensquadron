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

// --- batching, pacing and retry (scripted transport, fake clock) ---
function fakeClock() {
  const clock = { t: 0, sleeps: [] };
  clock.now = () => clock.t;
  clock.sleep = async ms => { clock.sleeps.push(ms); clock.t += ms; };
  return clock;
}
const limited = (retryAfter = null) => Object.assign(new Error('HTTP 429'), { httpStatus: 429, retryAfter });
const sigEntry = n => entry({ signature: `sig${n}` });
const okTx = signature => { const tx = transaction(); tx.transaction.signatures = [signature]; return tx; };
function scripted(clock, hooks = {}) {
  const calls = [];
  const rpc = async (method, params) => {
    calls.push({ method, params, at: clock.t });
    if (hooks.before) await hooks.before(method, params, calls);
    return method === 'getSignatureStatuses' ? { value: params[0].map(() => status()) } : okTx(params[0]);
  };
  return { rpc, calls };
}

test('300 unique signatures use 2 status calls of at most 256, mapped by position', async () => {
  const clock = fakeClock();
  const { rpc, calls } = scripted(clock);
  const entries = Array.from({ length: 300 }, (_, n) => sigEntry(n));
  const results = await verifyLive([...entries, sigEntry(0)], rpc, { ...clock, spacingMs: 0, statusChunk: 256 });
  const statusCalls = calls.filter(c => c.method === 'getSignatureStatuses');
  assert.deepEqual(statusCalls.map(c => c.params[0].length), [256, 44]);
  assert.deepEqual(statusCalls[0].params[1], { searchTransactionHistory: true });
  assert.equal(calls.filter(c => c.method === 'getTransaction').length, 300);
  assert.equal(results.length, 301);
  assert(results.every(r => r.status === 'PASS'));
});

test('429 then success waits per Retry-After, and defaults to 1 s backoff', async () => {
  for (const [retryAfter, expected] of [['7', 7000], [null, 1000]]) {
    const clock = fakeClock();
    let failed = false;
    const { rpc, calls } = scripted(clock, { before: method => { if (method === 'getSignatureStatuses' && !failed) { failed = true; throw limited(retryAfter); } } });
    const results = await verifyLive([entry()], rpc, { ...clock });
    assert.equal(results[0].status, 'PASS');
    assert.deepEqual(clock.sleeps, [expected]);
    assert.equal(calls.filter(c => c.method === 'getSignatureStatuses').length, 2);
  }
});

test('503 is retried with the 1,2,4,8,16 s schedule; six 429s fail that request only', async () => {
  const clock = fakeClock();
  let n = 0;
  const { rpc, calls } = scripted(clock, { before: method => { if (method === 'getTransaction' && n++ < 6) throw Object.assign(new Error('HTTP 503'), { httpStatus: 503 }); } });
  const results = await verifyLive([sigEntry(1), sigEntry(2)], rpc, { ...clock, spacingMs: 0 });
  assert.equal(results[0].status, 'FAIL');
  assert.match(results[0].error, /rate limited: HTTP 503 after 6 attempts/);
  assert.equal(results[1].status, 'PASS');
  assert.deepEqual(clock.sleeps, [1000, 2000, 4000, 8000, 16000]);
  assert.equal(calls.filter(c => c.method === 'getTransaction').length, 7);
});

test('other errors are not retried', async () => {
  const clock = fakeClock();
  const { rpc, calls } = scripted(clock, { before: () => { throw Object.assign(new Error('HTTP 500'), { httpStatus: 500 }); } });
  const results = await verifyLive([entry()], rpc, { ...clock });
  assert.equal(calls.length, 1);
  assert.match(results[0].error, /HTTP 500/);
  assert.deepEqual(clock.sleeps, []);
});

test('budget exhaustion fails remaining entries with a clear error', async () => {
  const clock = fakeClock();
  const { rpc } = scripted(clock, { before: method => { if (method === 'getTransaction') clock.t += 400; } });
  const results = await verifyLive([sigEntry(1), sigEntry(2), sigEntry(3)], rpc, { ...clock, spacingMs: 0, budgetMs: 500 });
  assert.deepEqual(results.map(r => r.status), ['PASS', 'PASS', 'FAIL']);
  assert.match(results[2].error, /rate limited: budget exhausted/);
  const waiting = fakeClock();
  const slow = scripted(waiting, { before: () => { throw limited('600'); } });
  const result = await verifyLive([entry()], slow.rpc, { ...waiting, budgetMs: 1000 });
  assert.match(result[0].error, /rate limited: budget exhausted/);
  assert.deepEqual(waiting.sleeps, []);
});

test('status response length mismatch fails every signature in the chunk', async () => {
  const clock = fakeClock();
  const rpc = async () => ({ value: [status()] });
  const results = await verifyLive([sigEntry(1), sigEntry(2)], rpc, { ...clock });
  assert.deepEqual(results.map(r => r.status), ['FAIL', 'FAIL']);
  assert(results.every(r => /invalid signature status response/.test(r.error)));
});

test('absent signatures fail without retry or getTransaction; spacing is honoured between transactions', async () => {
  const clock = fakeClock();
  const absent = scripted(clock);
  const none = async (method, params) => method === 'getSignatureStatuses' ? { value: params[0].map(() => null) } : assert.fail('no getTransaction');
  assert.equal((await verifyLive([entry()], none, { ...clock }))[0].status, 'FAIL');
  const { rpc, calls } = absent;
  await verifyLive([sigEntry(1), sigEntry(2), sigEntry(3)], rpc, { ...clock, spacingMs: 250 });
  const times = calls.filter(c => c.method === 'getTransaction').map(c => c.at);
  assert.deepEqual(times, [0, 250, 500]);
});

// --- round 2: small chunks and timeout handling ---
const timeout = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });

test('163 unique signatures make 9 status calls of at most 20 by default', async () => {
  const clock = fakeClock();
  const { rpc, calls } = scripted(clock);
  const results = await verifyLive(Array.from({ length: 163 }, (_, n) => sigEntry(n)), rpc, { ...clock, spacingMs: 0 });
  const sizes = calls.filter(c => c.method === 'getSignatureStatuses').map(c => c.params[0].length);
  assert.equal(sizes.length, 9);
  assert(Math.max(...sizes) <= 20);
  assert(results.every(r => r.status === 'PASS'));
});

test('a status chunk timeout splits into halves and succeeds', async () => {
  const clock = fakeClock();
  const { rpc, calls } = scripted(clock, { before: (method, params) => { if (method === 'getSignatureStatuses' && params[0].length > 2) throw timeout(); } });
  const results = await verifyLive([1, 2, 3, 4].map(sigEntry), rpc, { ...clock, spacingMs: 0 });
  assert(results.every(r => r.status === 'PASS'));
  assert.deepEqual(calls.filter(c => c.method === 'getSignatureStatuses').map(c => c.params[0].length), [4, 2, 2]);
});

test('a single signature that times out twice fails only itself', async () => {
  const clock = fakeClock();
  const { rpc } = scripted(clock, { before: (method, params) => { if (method === 'getSignatureStatuses' && params[0].includes('sig2')) throw timeout(); } });
  const results = await verifyLive([1, 2, 3].map(sigEntry), rpc, { ...clock, spacingMs: 0, statusChunk: 3 });
  assert.deepEqual(results.map(r => r.status), ['PASS', 'FAIL', 'PASS']);
  assert.match(results[1].error, /timeout/);
});

test('status chunks honour the minimum spacing', async () => {
  const clock = fakeClock();
  const { rpc, calls } = scripted(clock);
  await verifyLive([1, 2, 3].map(sigEntry), rpc, { ...clock, spacingMs: 250, statusChunk: 1 });
  const at = calls.filter(c => c.method === 'getSignatureStatuses').map(c => c.at);
  assert(at[1] - at[0] >= 250 && at[2] - at[1] >= 250);
});

test('getTransaction timeout then success passes after the first backoff step', async () => {
  const clock = fakeClock();
  let failed = false;
  const { rpc, calls } = scripted(clock, { before: method => { if (method === 'getTransaction' && !failed) { failed = true; throw timeout(); } } });
  const results = await verifyLive([entry()], rpc, { ...clock });
  assert.equal(results[0].status, 'PASS');
  assert.deepEqual(clock.sleeps, [1000]);
  assert.equal(calls.filter(c => c.method === 'getTransaction').length, 2);
});
