import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProtocolError } from '../src/index.ts';
import { A, SIG, ENDPOINTS, epochInfo, fixture, rawAccount, withContext } from './support.ts';

// Ports the review's F-RPC cases as desired-behavior regressions. All RPCs are fixtures.
for (const endpoints of [
  ['https://a.one-operator.example/', 'https://b.one-operator.example/'],
  ['https://rpc.vendor.co.uk/', 'https://backup.vendor.co.uk/'],
  ['https://a.one-operator.example./', 'https://b.one-operator.example/'],
  ['https://127.0.0.1/', 'https://127.0.0.1:8899/'],
]) test(`F-RPC-1: reject shared provider domain ${endpoints[0]}`, async () => {
  const { rpc, calls } = fixture(() => withContext([rawAccount()]), {}, endpoints);
  await assert.rejects(rpc.readVerified([A]), /independent/);
  assert.equal(calls.length, 0);
});

test('F-RPC-1b: signing reads reject remote plaintext endpoints before fetching', async () => {
  for (const endpoints of [
    ['http://rpc-a.example/', 'http://rpc-b.example/'],
    ['https://one.example/', 'http://rpc-b.example/'],
    ['http://127.evil.example/', 'https://one.example/'],
    ['http://localhost.evil.example/', 'https://one.example/'],
  ]) {
    const { rpc, calls } = fixture(() => withContext([rawAccount()]), {}, endpoints);
    await assert.rejects(rpc.readVerified([A]), /HTTPS/);
    assert.equal(calls.length, 0);
  }
});

test('loopback plaintext remains usable for offline signing fixtures', async () => {
  const { rpc } = fixture(() => withContext([rawAccount()]), {}, ['http://127.0.0.1/', 'http://[::1]/']);
  assert.equal((await rpc.readVerified([A])).read.match, true);
});

for (const configured of [false, true]) test(`F-RPC-2: refuse processed signing commitment (default=${configured})`, async () => {
  const { rpc, calls } = fixture(() => withContext([rawAccount()]), configured ? { commitment: 'processed' } : {});
  await assert.rejects(rpc.readVerified([A], configured ? {} : { commitment: 'processed' }), /commitment/);
  assert.equal(calls.length, 0);
});

test('F-RPC-2: refuse matching bytes when verified slots differ by more than 150', async () => {
  const { rpc } = fixture(call => withContext([rawAccount()], call.endpoint === ENDPOINTS[0] ? 200_000 : 100_000));
  await assert.rejects(rpc.readVerified([A]), /slot gap/);
});

test('LOW-1: mismatch rereads the same pair once at the greater slot and preserves commitment', async () => {
  const { rpc, calls } = fixture(call => {
    const retry = call.params[1].minContextSlot === 102;
    return withContext([rawAccount(retry || call.endpoint === ENDPOINTS[1] ? 'AQIE' : 'AQID')], retry ? 103 : call.endpoint === ENDPOINTS[0] ? 100 : 102);
  });
  const result = await rpc.readVerified([A], { commitment: 'finalized', minContextSlot: 99 });
  assert.equal(result.read.match, true);
  assert.equal(result.accounts[0]?.dataB64, 'AQIE');
  assert.equal(result.read.accounts[0]?.slot, 103);
  assert.equal(calls.length, 4);
  assert.deepEqual(calls.slice(2).map(c => c.endpoint), ENDPOINTS);
  assert.ok(calls.slice(2).every(c => c.params[1].minContextSlot === 102 && c.params[1].commitment === 'finalized'));
});

test('LOW-1: persistent mismatch returns no payload after exactly one reread', async () => {
  const { rpc, calls } = fixture(call => withContext([rawAccount(call.endpoint === ENDPOINTS[0] ? 'AQID' : 'AQIE')]));
  const result = await rpc.readVerified([A]);
  assert.equal(result.read.match, false);
  assert.deepEqual(result.accounts, []);
  assert.equal(calls.length, 4);
});

test('LOW-1: failed mismatch reread never changes the selected pair', async () => {
  const third = 'https://three.example/';
  const { rpc, calls } = fixture(call => call.params[1].minContextSlot !== undefined
    ? new Response('', { status: 503 })
    : withContext([rawAccount(call.endpoint === ENDPOINTS[0] ? 'AQID' : 'AQIE')]), {}, [...ENDPOINTS, third]);
  await assert.rejects(rpc.readVerified([A]), /unavailable/);
  assert.ok(calls.every(c => c.endpoint !== third));
});

test('F-RPC-5: signing reads refuse more than 100 accounts without fetching', async () => {
  const { rpc, calls } = fixture(call => withContext(call.params[0].map(() => null)));
  await assert.rejects(rpc.readVerified(Array.from({ length: 101 }, () => A)), /100/);
  assert.equal(calls.length, 0);
  assert.equal((await rpc.readVerified(Array.from({ length: 100 }, () => A))).accounts.length, 100);
});

test('F-RPC-4: select the first healthy independent pair when the primary is unavailable', async () => {
  const endpoints = [...ENDPOINTS, 'https://three.example/'];
  const { rpc, calls } = fixture(call => call.endpoint === ENDPOINTS[0]
    ? new Response('', { status: 503 }) : withContext([rawAccount()]), {}, endpoints);
  const result = await rpc.readVerified([A]);
  assert.equal(result.read.match, true);
  assert.deepEqual(result.read.endpoints, endpoints.slice(1));
  assert.deepEqual(calls.map(c => c.endpoint), endpoints);
});

test('LOW-3: unavailable candidates cannot collapse verification to one provider', async () => {
  const endpoints = ['https://a.vendor.example/', 'https://down.other.example/', 'https://b.vendor.example/'];
  const { rpc, calls } = fixture(call => call.endpoint === endpoints[1]
    ? new Response('', { status: 503 }) : withContext([rawAccount()]), {}, endpoints);
  await assert.rejects(rpc.readVerified([A]), /unavailable/);
  assert.ok(calls.every(c => c.endpoint !== endpoints[2]));
});

test('LOW-4: evidence distinguishes missing, empty and zero-byte account data', async () => {
  const hashes: string[] = [];
  for (const account of [null, rawAccount(''), rawAccount('AA==')]) {
    const { rpc } = fixture(() => withContext([account]));
    hashes.push((await rpc.readVerified([A])).read.accounts[0]!.dataHash);
  }
  assert.equal(new Set(hashes).size, 3);
});

for (const malformed of ['{', '{"jsonrpc":"2.0","id":999,"result":null}', '[]']) {
  test(`LOW-5: malformed read response fails over without retrying provider (${malformed})`, async () => {
    const { rpc, calls } = fixture(call => call.endpoint === ENDPOINTS[0]
      ? new Response(malformed) : withContext(rawAccount()), { retries: 2 });
    assert.equal((await rpc.getAccount(A))?.address, A);
    assert.deepEqual(calls.map(c => c.endpoint), ENDPOINTS);
  });
}

test('LOW-5: malformed batch id coverage fails over with request order intact', async () => {
  const { rpc, calls } = fixture(call => call.endpoint === ENDPOINTS[0]
    ? new Response('[]') : withContext(rawAccount()), { retries: 2 });
  assert.deepEqual((await Promise.all([rpc.getAccount(A), rpc.getAccount(A)])).map(a => a?.address), [A, A]);
  assert.equal(calls.length, 4);
});

test('LOW-5: pinned malformed responses never retry or use the other leg', async () => {
  const { rpc, calls } = fixture(call => call.endpoint === ENDPOINTS[0]
    ? withContext([rawAccount()]) : new Response('{'), { retries: 2 });
  await assert.rejects(rpc.readVerified([A]), ProtocolError);
  assert.deepEqual(calls.map(c => c.endpoint), ENDPOINTS);
});

const status = (confirmationStatus = 'confirmed', err: unknown = null) => ({ slot: 100, err, confirmationStatus });

test('F-RPC-3: recheck history after height passes expiry and return a last-block landing', async () => {
  let polls = 0;
  const { rpc, calls } = fixture(call => call.method === 'getEpochInfo' ? epochInfo(1001, 1200)
    : withContext([++polls === 1 ? null : status()], 1200));
  assert.equal((await rpc.confirm(SIG, { lastValidBlockHeight: 1000, pollIntervalMs: 0 })).confirmationStatus, 'confirmed');
  assert.ok(polls >= 2);
  assert.ok(calls.filter(c => c.method === 'getSignatureStatuses').every(c => c.params[1].searchTransactionHistory === true));
});

test('MEDIUM-5: expiry history recheck pins to the endpoints that supplied the agreed height', async () => {
  const third = 'https://three.example/';
  const { rpc, calls } = fixture(call => {
    if (call.method === 'getEpochInfo') return call.endpoint === ENDPOINTS[0] ? new Response('', { status: 503 }) : epochInfo(1001, 1200);
    return withContext([call.endpoint === ENDPOINTS[0] ? null : status()], 1200);
  }, {}, [...ENDPOINTS, third]);
  assert.equal((await rpc.confirm(SIG, { lastValidBlockHeight: 1000 })).confirmationStatus, 'confirmed');
  const rechecks = calls.filter(c => c.method === 'getSignatureStatuses').slice(1);
  assert.deepEqual(new Set(rechecks.map(c => c.endpoint)), new Set([ENDPOINTS[1], third]));
});

test('MEDIUM-5: execution failure from the expiry recheck is not reported as expiry', async () => {
  let polls = 0;
  const { rpc } = fixture(call => call.method === 'getEpochInfo' ? epochInfo(1001, 1200)
    : withContext([++polls === 1 ? null : status('confirmed', { InstructionError: [0, 'InvalidArgument'] })], 1200));
  await assert.rejects(rpc.confirm(SIG, { lastValidBlockHeight: 1000 }), /Transaction failed/);
  assert.ok(polls >= 2);
});

test('MEDIUM-5: an observed landing remains landed when a later poll omits it', async () => {
  let polls = 0;
  const { rpc } = fixture(call => call.method === 'getEpochInfo' ? epochInfo(1001, 1200)
    : withContext([++polls === 2 || polls === 3 ? null : status(polls >= 4 ? 'finalized' : 'processed')], 1200));
  assert.equal((await rpc.confirm(SIG, { commitment: 'finalized', lastValidBlockHeight: 1000, pollIntervalMs: 0 })).confirmationStatus, 'finalized');
});

test('MEDIUM-5: only a null history recheck on both agreed endpoints permits expiry', async () => {
  const { rpc, calls } = fixture(call => call.method === 'getEpochInfo' ? epochInfo(1001, 1200) : withContext([null], 1200));
  await assert.rejects(rpc.confirm(SIG, { lastValidBlockHeight: 1000 }), /blockhash expired/);
  const statusCalls = calls.filter(c => c.method === 'getSignatureStatuses');
  assert.equal(statusCalls.length, 3);
  assert.deepEqual(new Set(statusCalls.slice(1).map(c => c.endpoint)), new Set(ENDPOINTS));
});

test('MEDIUM-5: a failed expiry recheck cannot become an expiry or fail over', async () => {
  const third = 'https://three.example/';
  let polls = 0;
  const { rpc, calls } = fixture(call => call.method === 'getEpochInfo' ? epochInfo(1001, 1200)
    : ++polls === 1 ? withContext([null], 1200) : new Response('', { status: 503 }), {}, [...ENDPOINTS, third]);
  await assert.rejects(rpc.confirm(SIG, { lastValidBlockHeight: 1000 }), /unavailable/);
  assert.ok(calls.every(c => c.endpoint !== third));
});

for (const endpoints of [
  ['https://rpc.first.co.uk/', 'https://rpc.second.co.uk/'],
  ['https://rpc.first.www.ck/', 'https://rpc.second.ck/'],
  ['https://rpc.first.k12.ak.us/', 'https://rpc.second.k12.ak.us/'],
]) test(`MEDIUM-4: distinct registrable domains work across public suffixes (${endpoints[0]})`, async () => {
  const { rpc } = fixture(() => withContext([rawAccount()]), {}, endpoints);
  assert.equal((await rpc.readVerified([A])).read.match, true);
});

for (const endpoints of [
  ['https://a.vendor.github.io/', 'https://b.other.github.io/'],
  ['https://a.vendor.foo.ck/', 'https://b.vendor.foo.ck/'],
  ['https://a.bücher.example/', 'https://b.xn--bcher-kva.example/'],
]) test(`MEDIUM-4: private hosting, wildcard and IDN aliases share a provider (${endpoints[0]})`, async () => {
  const { rpc, calls } = fixture(() => withContext([rawAccount()]), {}, endpoints);
  await assert.rejects(rpc.readVerified([A]), /independent/);
  assert.equal(calls.length, 0);
});

test('MEDIUM-4: a public suffix itself cannot be an independent registrant', async () => {
  const { rpc, calls } = fixture(() => withContext([rawAccount()]), {}, ['https://co.uk/', 'https://one.example/']);
  await assert.rejects(rpc.readVerified([A]), /independent/);
  assert.equal(calls.length, 0);
});
