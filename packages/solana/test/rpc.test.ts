import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { PublicKey } from '@solana/web3.js';
import { LookupTableSchema, ReadVerifiedResultSchema, SimulationResultSchema } from '@opensquadron/contracts';
import { SolanaRpc, associatedTokenAddress, decodeLookupTable, ProtocolError, RpcError, TOKEN_PROGRAM, TOKEN_2022_PROGRAM } from '../src/index.ts';
import { A, B, MINT, SYS, SIG, ENDPOINTS, encode, epochInfo, fixture, rawAccount, tokenData, withContext } from './support.ts';

// Every endpoint and send in this suite is an in-process Fetch replacement; no port or network.
test('accounts preserve u64 JSON numbers, nulls, order and contexts', async () => {
  const { rpc } = fixture(call => call.method === 'getAccountInfo'
    ? withContext(rawAccount()) : withContext([rawAccount(), null]));
  const one = await rpc.getAccount(A);
  assert.equal(one?.lamports, '18446744073709551615');
  assert.equal(one?.slot, 100);
  assert.deepEqual((await rpc.getAccounts([A, B])).map(a => a?.address ?? null), [A, null]);
});
test('multiple-account limit 100, RPC batching and out-of-order responses', async () => {
  const { rpc, calls, batches } = fixture(call => withContext(call.params[0].map(() => rawAccount()), call.params[0].length));
  const keys = Array.from({ length: 205 }, (_, i) => i % 2 ? B : A);
  const result = await rpc.getAccounts(keys);
  assert.deepEqual(result.map(a => a?.address), keys);
  assert.deepEqual(calls.map(c => c.params[0].length), [100, 100, 5]);
  assert.deepEqual(batches, [3]);
  assert.equal(result[204]?.slot, 5);
  assert.deepEqual(await rpc.getAccounts([]), []);
});
test('independent concurrent reads are batched in bounded groups', async () => {
  const { rpc, batches } = fixture(() => withContext(rawAccount()), { batchSize: 2 });
  await Promise.all([rpc.getAccount(A), rpc.getAccount(B), rpc.getAccount(A)]);
  assert.deepEqual(batches, [2, 1]);
});
test('transient HTTP retries then provider failover carries provenance', async () => {
  const { rpc, calls } = fixture(call => call.endpoint === ENDPOINTS[0]
    ? new Response('', { status: 503 }) : withContext(9007199254740993n), { retries: 1 });
  const balance = await rpc.getSolBalance(A);
  assert.equal(balance.value, '9007199254740993');
  assert.equal(balance.endpoint, ENDPOINTS[1]);
  assert.equal(balance.source, 'chain');
  assert.equal(calls.length, 3);
});
test('network errors fail over', async () => {
  const { rpc, calls } = fixture(call => {
    if (call.endpoint === ENDPOINTS[0]) throw new TypeError('Network unavailable');
    return withContext(null);
  });
  assert.equal(await rpc.getAccount(A), null);
  assert.equal(calls.length, 2);
});
test('transient RPC retries only the failed batch member; HTTP 429 is retryable', async () => {
  const methods: string[] = [];
  let attempts = 0;
  const customFetch: typeof fetch = async (_input, init) => {
    const requests = JSON.parse(String(init?.body));
    const rows = (Array.isArray(requests) ? requests : [requests]).map((request: any) => {
      methods.push(request.params[0]);
      const error = request.params[0] === B && attempts++ === 0;
      return { jsonrpc: '2.0', id: request.id, ...(error ? { error: { code: -32005, message: 'Node unhealthy' } } : { result: withContext(rawAccount()) }) };
    });
    return new Response(encode(Array.isArray(requests) ? rows : rows[0]));
  };
  const actual = new SolanaRpc(ENDPOINTS, { fetch: customFetch, retries: 1, retryDelayMs: 0 });
  assert.equal((await Promise.all([actual.getAccount(A), actual.getAccount(B)])).length, 2);
  assert.equal(methods.filter(k => k === A).length, 1);
  assert.equal(methods.filter(k => k === B).length, 2);
  let httpAttempts = 0;
  const throttled = fixture(() => ++httpAttempts === 1 ? new Response('', { status: 429 }) : withContext(rawAccount()), { retries: 1 });
  assert.equal((await throttled.rpc.getAccount(A))?.address, A);
  assert.equal(httpAttempts, 2);
});
test('deterministic RPC and HTTP errors never fall back', async () => {
  const { rpc, calls } = fixture(call => new Response(encode({ jsonrpc: '2.0', id: call.id, error: { code: -32602, message: 'Invalid params' } })));
  await assert.rejects(rpc.getAccount(A), RpcError);
  assert.equal(calls.length, 1);
  const denied = fixture(() => new Response('', { status: 403 }));
  await assert.rejects(denied.rpc.getAccount(A), /HTTP 403/);
  assert.equal(denied.calls.length, 1);
});
test('timeout aborts the request and fails over', async () => {
  let attempts = 0;
  const fetcher: typeof fetch = async (_input, init) => {
    attempts++;
    if (attempts === 1) return new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(new Error('Aborted')), { once: true }));
    const request = JSON.parse(String(init?.body));
    return new Response(encode({ jsonrpc: '2.0', id: request.id, result: withContext(null) }));
  };
  const rpc = new SolanaRpc(ENDPOINTS, { fetch: fetcher, retries: 0, timeoutMs: 5 });
  assert.equal(await rpc.getAccount(A), null);
  assert.equal(attempts, 2);
});

test('verified reads compare bytes at differing slots and hash the actual bytes', async () => {
  const { rpc, calls } = fixture(call => withContext([rawAccount(), null], call.endpoint === ENDPOINTS[0] ? 100 : 102));
  const result = await rpc.readVerified([A, B], { minContextSlot: 99, commitment: 'finalized' });
  assert.equal(result.read.match, true);
  assert.equal(result.read.accounts[0]?.dataHash, createHash('sha256').update(Buffer.from([1, 1, 2, 3])).digest('hex'));
  assert.deepEqual(result.read.endpoints, ENDPOINTS);
  assert.equal(result.read.accounts[1]?.slot, 100);
  assert.equal(result.accounts[1], null);
  assert.equal(ReadVerifiedResultSchema.safeParse(result).success, true);
  assert.ok(calls.every(c => c.params[1].minContextSlot === 99 && c.params[1].commitment === 'finalized'));
});
for (const [name, altered] of [
  ['bytes', rawAccount('AQIE')], ['owner', rawAccount('AQID', { owner: B })],
  ['lamports', rawAccount('AQID', { lamports: 18446744073709551614n })],
  ['executable', rawAccount('AQID', { executable: true })], ['missing account', null],
] as const) test(`verified ${name} mismatch returns Stop evidence without account payloads`, async () => {
  const { rpc, calls } = fixture(call => withContext([call.endpoint === ENDPOINTS[0] ? rawAccount() : altered]));
  const result = await rpc.readVerified([A]);
  assert.equal(result.read.match, false);
  assert.deepEqual(result.accounts, []);
  assert.equal(result.read.accounts.length, 1);
  assert.equal(calls.length, 4);
});
test('verified absent vs empty account is a mismatch', async () => {
  const { rpc } = fixture(call => withContext([call.endpoint === ENDPOINTS[0] ? null : rawAccount('')]));
  assert.equal((await rpc.readVerified([A])).read.match, false);
});
test('verification never fails over a failed side into its peer', async () => {
  const { rpc, calls } = fixture(call => call.endpoint === ENDPOINTS[0] ? withContext([rawAccount()]) : new Response('', { status: 503 }), { retries: 1 });
  await assert.rejects(rpc.readVerified([A]), /unavailable/);
  assert.equal(calls.filter(c => c.endpoint === ENDPOINTS[0]).length, 1);
  assert.equal(calls.filter(c => c.endpoint === ENDPOINTS[1]).length, 2);
});
test('verification rejects one host even with alternate paths, ports or query keys', async () => {
  const { rpc, calls } = fixture(() => withContext([rawAccount()]), {}, ['https://one.example/a', 'https://one.example:123/b?key=other']);
  await assert.rejects(rpc.readVerified([A]), /independent/);
  assert.equal(calls.length, 0);
  await assert.rejects(fixture(() => null).rpc.readVerified([]), /requires accounts/);
});
test('verification rejects multiple snapshots above 100 accounts', async () => {
  const { rpc, calls } = fixture(call => withContext(call.params[0].map(() => rawAccount())));
  await assert.rejects(rpc.readVerified(Array.from({ length: 101 }, () => A)), /100/);
  assert.equal(calls.length, 0);
});
for (const [name, handler] of [
  ['truncated account list', () => withContext([])],
  ['stale context', () => withContext([rawAccount()], 2)],
  ['malformed base64', () => withContext([rawAccount('%%%')])],
  ['noncanonical u64', () => withContext([rawAccount('AQID', { lamports: '01' })])],
  ['u64 overflow', () => withContext([rawAccount('AQID', { lamports: 18446744073709551616n })])],
] as const) test(`verification rejects ${name}`, async () => {
  const { rpc } = fixture(handler);
  await assert.rejects(rpc.readVerified([A], { minContextSlot: 10 }));
});
test('malformed JSON, ids and batch omissions fail closed', async () => {
  for (const text of ['{', '{"jsonrpc":"2.0","id":999,"result":null}', '[]']) {
    const { rpc, calls } = fixture(() => new Response(text));
    await assert.rejects(rpc.getAccount(A), ProtocolError);
    assert.equal(calls.length, 2);
  }
  const { rpc } = fixture(() => new Response('[]'));
  await assert.rejects(Promise.all([rpc.getAccount(A), rpc.getAccount(B)]), ProtocolError);
});
test('program filters translate bytesB58 and preserve query context', async () => {
  const { rpc, calls } = fixture(() => withContext([{ pubkey: A, account: rawAccount('AQID', { owner: B }) }]));
  const accounts = await rpc.getProgramAccounts(B, [{ memcmp: { offset: 8, bytesB58: A } }, { dataSize: 165 }]);
  assert.equal(accounts[0]?.owner, B);
  assert.deepEqual(calls[0]?.params[1].filters, [{ memcmp: { offset: 8, bytes: A } }, { dataSize: 165 }]);
  assert.equal(calls[0]?.params[1].withContext, true);
});
test('blockhash returns safe heights and minContextSlot', async () => {
  const { rpc } = fixture(() => withContext({ blockhash: A, lastValidBlockHeight: 500 }));
  assert.deepEqual(await rpc.getLatestBlockhash(), { blockhash: A, lastValidBlockHeight: 500, slot: 100 });
});

test('legacy and Token-2022 balances include extensions and exact raw amounts', async () => {
  const { rpc, calls } = fixture(call => {
    const program = call.params[1].programId;
    return withContext([{ pubkey: B, account: rawAccount(tokenData(MINT, A, 9007199254740993n, program === TOKEN_2022_PROGRAM), { owner: program }) }]);
  });
  const balances = await rpc.getTokenBalances(A);
  assert.equal(balances.length, 2);
  assert.deepEqual(balances.map(b => b.tokenProgram), [TOKEN_PROGRAM, TOKEN_2022_PROGRAM]);
  assert.ok(balances.every(b => b.amount.value === '9007199254740993' && b.amount.endpoint === ENDPOINTS[0]));
  assert.ok(calls.every(c => c.params[2].encoding === 'base64'));
});
test('token reads reject a different owner and invalid Token-2022 account type', async () => {
  const { rpc } = fixture(call => withContext([{ pubkey: B, account: rawAccount(tokenData(MINT, B, 2n), { owner: call.params[1].programId }) }]));
  await assert.rejects(rpc.getTokenBalances(A), /owner differs/);
  const invalid = Buffer.from(tokenData(MINT, A, 2n, true), 'base64');
  invalid[165] = 1;
  const bad = fixture(call => withContext([{ pubkey: B, account: rawAccount(invalid.toString('base64'), { owner: call.params[1].programId }) }]));
  await assert.rejects(bad.rpc.getTokenBalances(A), /Invalid token account/);
});
test('ATA derivation supports off-curve owners and separates token programs', () => {
  const owner = PublicKey.findProgramAddressSync([new TextEncoder().encode('vault')], new PublicKey(A))[0];
  assert.equal(PublicKey.isOnCurve(owner.toBytes()), false);
  const legacy = associatedTokenAddress(owner.toBase58(), MINT);
  const token2022 = associatedTokenAddress(owner.toBase58(), MINT, TOKEN_2022_PROGRAM);
  assert.notEqual(legacy, token2022);
  assert.equal(new PublicKey(legacy).toBytes().length, 32);
  assert.throws(() => associatedTokenAddress(A, MINT, SYS), /Unsupported/);
});
test('lookup table read and verified decode validate owner and metadata', async () => {
  const data = Buffer.alloc(88);
  data.writeUInt32LE(1, 0);
  data.writeBigUInt64LE(18446744073709551615n, 4);
  data.writeBigUInt64LE(12n, 12);
  data.set(new PublicKey(B).toBytes(), 56);
  const { rpc } = fixture(call => call.method === 'getAccountInfo' ? withContext(rawAccount(data.toString('base64'), { owner: 'AddressLookupTab1e1111111111111111111111111' }))
    : withContext([rawAccount(data.toString('base64'), { owner: 'AddressLookupTab1e1111111111111111111111111' })]));
  const table = await rpc.getLookupTable(A);
  assert.deepEqual(table?.addresses, [B]);
  assert.equal(table?.deactivationSlot, '18446744073709551615');
  assert.equal(LookupTableSchema.safeParse(table).success, true);
  const verified = await rpc.readVerified([A]);
  assert.equal(decodeLookupTable(verified.accounts[0]!).state.lastExtendedSlot, 12);
  const invalid = fixture(() => withContext(rawAccount(data.toString('base64'))));
  await assert.rejects(invalid.rpc.getLookupTable(A), /owner/);
});

test('simulation flags, logs, units, post-state and compact error obey contracts', async () => {
  const { rpc, calls } = fixture(() => withContext({ err: { InstructionError: [1, { Custom: 600 }] }, logs: ['invoke'], unitsConsumed: 123, accounts: [rawAccount()] }));
  const result = await rpc.simulate('AQID', { sigVerify: false, replaceRecentBlockhash: true, accounts: [A] });
  assert.equal(result.err, '{"InstructionError":[1,{"Custom":600}]}');
  assert.equal(result.unitsConsumed, 123);
  assert.equal(SimulationResultSchema.safeParse(result).success, true);
  assert.deepEqual(calls[0]?.params[1].accounts, { addresses: [A], encoding: 'base64' });
  await assert.rejects(rpc.simulate('AQID', { sigVerify: true, replaceRecentBlockhash: true }), /blockhash/);
});
test('SOL and token simulation diffs use exact raw amounts and mint decimals', async () => {
  const before = rawAccount(tokenData(MINT, A, 9007199254740993n), { owner: TOKEN_PROGRAM, lamports: 100000n });
  const after = rawAccount(tokenData(MINT, A, 9007199254740992n), { owner: TOKEN_PROGRAM, lamports: 99999n });
  const mint = Buffer.alloc(82); mint[44] = 6; mint[45] = 1;
  const { rpc, calls } = fixture(call => {
    if (call.method === 'simulateTransaction') return withContext({ err: null, logs: [], accounts: [after] }, 101);
    return withContext([call.params[0][0] === MINT ? rawAccount(mint.toString('base64'), { owner: TOKEN_PROGRAM }) : before], call.params[0][0] === MINT ? 101 : 100);
  });
  const result = await rpc.simulateWithDiffs('AQID', { sigVerify: false, replaceRecentBlockhash: true, accounts: [B] });
  assert.deepEqual(result.diffs, [
    { account: B, asset: { mint: 'SOL', decimals: 9 }, before: '100000', after: '99999' },
    { account: B, asset: { mint: MINT, decimals: 6 }, before: '9007199254740993', after: '9007199254740992' },
  ]);
  assert.equal(calls[1]?.params[1].minContextSlot, 100);
  assert.equal(calls[2]?.params[1].minContextSlot, 101);
});
test('simulation account creation and closure produce zero-based SOL diffs', async () => {
  const { rpc } = fixture(call => call.method === 'simulateTransaction'
    ? withContext({ err: null, logs: [], accounts: [rawAccount('', { lamports: 3n }), null] })
    : withContext([null, rawAccount('', { lamports: 7n })]));
  const { diffs } = await rpc.simulateWithDiffs('AQID', { sigVerify: false, replaceRecentBlockhash: true, accounts: [A, B] });
  assert.deepEqual(diffs.map(d => [d.before, d.after]), [['0', '3'], ['7', '0']]);
});
test('failed simulation produces no asserted balance diffs', async () => {
  const { rpc } = fixture(call => call.method === 'simulateTransaction'
    ? withContext({ err: 'AccountNotFound', logs: null, accounts: null }) : withContext([null]));
  const result = await rpc.simulateWithDiffs('AQID', { sigVerify: false, replaceRecentBlockhash: true, accounts: [A] });
  assert.deepEqual(result.diffs, []);
  assert.equal(result.simulation.err, '"AccountNotFound"');
});
test('missing or shortened successful simulation post-state is rejected', async () => {
  for (const accounts of [undefined, []]) {
    const { rpc } = fixture(call => call.method === 'simulateTransaction'
      ? withContext({ err: null, logs: [], ...(accounts ? { accounts } : {}) }) : withContext([null]));
    await assert.rejects(rpc.simulateWithDiffs('AQID', { sigVerify: false, replaceRecentBlockhash: true, accounts: [A] }), ProtocolError);
  }
});

test('send and confirm polls history to desired commitment without rebroadcast', async () => {
  let statuses = 0;
  const { rpc, calls } = fixture(call => {
    if (call.method === 'sendTransaction') return SIG;
    if (call.method === 'getEpochInfo') return epochInfo(50, 100);
    if (call.method === 'getBlockHeight') return 50;
    return withContext([++statuses === 1 ? null : { slot: 100, err: null, confirmationStatus: statuses === 2 ? 'processed' : 'confirmed' }]);
  });
  const result = await rpc.sendAndConfirm('AQID', { lastValidBlockHeight: 80, pollIntervalMs: 0, timeoutMs: 1000, maxRetries: 3 });
  assert.equal(result.signature, SIG);
  assert.equal(result.confirmationStatus, 'confirmed');
  assert.equal(calls.filter(c => c.method === 'sendTransaction').length, 1);
  assert.equal(calls[0]?.params[1].maxRetries, 3);
  assert.ok(calls.filter(c => c.method === 'getSignatureStatuses').every(c => c.params[1].searchTransactionHistory));
});
test('confirmation rejects transaction failure, expiry and timeout', async () => {
  const failure = fixture(() => withContext([{ slot: 1, err: { InstructionError: [0, 'InvalidArgument'] }, confirmationStatus: 'confirmed' }]));
  await assert.rejects(failure.rpc.confirm(SIG), /Transaction failed/);
  const expiry = fixture(call => call.method === 'getEpochInfo' ? epochInfo(81, 100) : withContext([null]));
  await assert.rejects(expiry.rpc.confirm(SIG, { lastValidBlockHeight: 80 }), /expired/);
  const timeout = fixture(() => withContext([null]));
  await assert.rejects(timeout.rpc.confirm(SIG, { timeoutMs: 10, pollIntervalMs: 1 }), /timed out/);
});
test('a landed transaction may finalize after blockhash expiry', async () => {
  let polls = 0;
  const { rpc } = fixture(call => call.method === 'getEpochInfo' ? epochInfo(81, 100)
    : withContext([{ slot: 100, err: null, confirmationStatus: ++polls === 1 ? 'confirmed' : 'finalized' }]));
  assert.equal((await rpc.confirm(SIG, { commitment: 'finalized', lastValidBlockHeight: 80, pollIntervalMs: 0 })).confirmationStatus, 'finalized');
});
test('signature statuses chunk at 256 and preserve null positions', async () => {
  const { rpc, calls } = fixture(call => withContext(call.params[0].map(() => null)));
  assert.equal((await rpc.getSignatureStatuses(Array.from({ length: 257 }, () => SIG))).length, 257);
  assert.deepEqual(calls.map(c => c.params[0].length), [256, 1]);
});
test('exact nearest-rank priority fee, floor/ceiling defaults, missing data and validation', async () => {
  const { rpc, calls } = fixture(() => [{ slot: 90, prioritizationFee: 9007199254740993n }, { slot: 91, prioritizationFee: 0n }, { slot: 92, prioritizationFee: 5n }]);
  assert.equal((await rpc.getPriorityFee([A], 75)).value, '50000');
  assert.equal((await rpc.getPriorityFee([], 0)).value, '10000');
  assert.equal((await rpc.getPriorityFee([A], 75, { floorMicroLamports: 0n, ceilingMicroLamports: 18446744073709551615n })).value, '9007199254740993');
  assert.equal((await rpc.getPriorityFee([], 0, { floorMicroLamports: 0n })).value, '0');
  assert.deepEqual(calls[0]?.params, [[A]]);
  await assert.rejects(rpc.getPriorityFee([], 101), /percentile/);
  await assert.rejects(fixture(() => []).rpc.getPriorityFee(), /No recent/);
});
test('endpoint and numeric option validation is local', () => {
  assert.throws(() => new SolanaRpc([]));
  assert.throws(() => new SolanaRpc(['file:///etc/passwd']));
  assert.throws(() => new SolanaRpc(ENDPOINTS, { retries: -1 }));
});

test('preflight failures never retry or fail over a send', async () => {
  const { rpc, calls } = fixture(call => new Response(encode({ jsonrpc: '2.0', id: call.id,
    error: { code: -32002, message: 'Transaction simulation failed' } })), { retries: 2 });
  await assert.rejects(rpc.send('AQID', { skipPreflight: false }), RpcError);
  assert.equal(calls.length, 1);
});
test('a send transport retry retains identical bytes and options', async () => {
  let count = 0;
  const { rpc, calls } = fixture(() => ++count === 1 ? new Response('', { status: 503 }) : SIG, { retries: 1 });
  assert.equal(await rpc.send('AQID', { maxRetries: 1, minContextSlot: 90 }), SIG);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0]?.params, calls[1]?.params);
});
test('verification treats presence on only the second endpoint as a Stop', async () => {
  const { rpc } = fixture(call => withContext([call.endpoint === ENDPOINTS[0] ? null : rawAccount()]));
  const result = await rpc.readVerified([A]);
  assert.equal(result.read.match, false);
  assert.deepEqual(result.accounts, []);
});
test('response u64 floats and exponent notation are rejected', async () => {
  for (const lamports of ['1.5', '1e3', '-1']) {
    const fetcher: typeof fetch = async (_input, init) => {
      const request = JSON.parse(String(init?.body));
      return new Response(`{"jsonrpc":"2.0","id":${request.id},"result":{"context":{"slot":100},"value":${lamports}}}`);
    };
    const rpc = new SolanaRpc(ENDPOINTS, { fetch: fetcher });
    await assert.rejects(rpc.getSolBalance(A), ProtocolError);
  }
});
test('unsafe slot numbers are rejected rather than rounded', async () => {
  const { rpc } = fixture(() => ({ context: { slot: 9007199254740993n }, value: rawAccount() }));
  await assert.rejects(rpc.getAccount(A), /safe integer/);
});
test('token identity changes cannot be reported as a transfer diff', async () => {
  const mint = Buffer.alloc(82); mint[44] = 6; mint[45] = 1;
  const { rpc } = fixture(call => {
    if (call.method === 'simulateTransaction') return withContext({ err: null, logs: [],
      accounts: [rawAccount(tokenData(B, A, 1n), { owner: TOKEN_PROGRAM })] });
    if (call.params[0][0] === MINT || call.params[0][0] === B) return withContext(call.params[0].map(() => rawAccount(mint.toString('base64'), { owner: TOKEN_PROGRAM })));
    return withContext([rawAccount(tokenData(MINT, A, 2n), { owner: TOKEN_PROGRAM })]);
  });
  await assert.rejects(rpc.simulateWithDiffs('AQID', { accounts: [A], sigVerify: false, replaceRecentBlockhash: true }), /identity changed/);
});
test('invalid confirmation options reject before a send can be submitted', async () => {
  const { rpc, calls } = fixture(() => SIG);
  await assert.rejects(rpc.sendAndConfirm('AQID', { lastValidBlockHeight: -1 }), /Invalid confirmation/);
  await assert.rejects(rpc.sendAndConfirm('AQID', { lastValidBlockHeight: 10, timeoutMs: 0 }), /Invalid confirmation/);
  assert.equal(calls.length, 0);
});
