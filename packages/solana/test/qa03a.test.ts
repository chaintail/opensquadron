import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PublicKey } from '@solana/web3.js';
import { CLOCK_SYSVAR, ProtocolError, checkEndpointPair, signingLookupTable } from '../src/index.ts';
import { A, B, ENDPOINTS, fixture, rawAccount, withContext } from './support.ts';

// Regressions for the signing-path review QA-03a. All RPCs are fixtures.
const SYSVAR = 'Sysvar1111111111111111111111111111111111111';
const ALT = 'AddressLookupTab1e1111111111111111111111111';
function clockData(slot: bigint, unix: bigint, epoch = 700n): string {
  const data = Buffer.alloc(40);
  data.writeBigUInt64LE(slot, 0); data.writeBigInt64LE(unix - 100n, 8); data.writeBigUInt64LE(epoch, 16);
  data.writeBigUInt64LE(epoch + 1n, 24); data.writeBigInt64LE(unix, 32);
  return data.toString('base64');
}
function clocks(first: { slot: bigint; unix: bigint } | null, second: { slot: bigint; unix: bigint } | null, extra: Record<string, unknown> = {}) {
  return fixture(call => {
    const leg = call.endpoint === ENDPOINTS[0] ? first : second;
    assert.deepEqual(call.params[0], [CLOCK_SYSVAR]);
    // The context slot is the bank slot the endpoint served; a reread at minContextSlot lands at or after it.
    return withContext([leg && rawAccount(clockData(leg.slot, leg.unix), { owner: SYSVAR, ...(call.endpoint === ENDPOINTS[1] ? extra : {}) })],
      Math.max(1000, call.params[1].minContextSlot ?? 0));
  });
}

test('BLOCKER-3: two honest clocks one slot apart agree under the clock rule and yield the earlier clock', async () => {
  for (const [first, second] of [[{ slot: 1000n, unix: 1_800_000_000n }, { slot: 1001n, unix: 1_800_000_001n }],
    [{ slot: 1001n, unix: 1_800_000_001n }, { slot: 1000n, unix: 1_800_000_000n }]] as const) {
    const { rpc, calls } = clocks(first, second);
    const result = await rpc.readClock();
    assert.equal(result.read.match, true);
    assert.deepEqual(result.read.endpoints, ENDPOINTS);
    assert.deepEqual(result.clock, { slot: 1000, epoch: 700, unixTimestamp: 1_800_000_000 });
    assert.deepEqual(calls.map(c => c.endpoint), ENDPOINTS);
    assert.ok(calls.every(c => c.params[1].commitment === 'confirmed'));
  }
});

test('BLOCKER-3: readVerified still compares the clock byte for byte and reports the mismatch', async () => {
  const { rpc } = clocks({ slot: 1000n, unix: 1_800_000_000n }, { slot: 1001n, unix: 1_800_000_001n });
  assert.equal((await rpc.readVerified([CLOCK_SYSVAR])).read.match, false);
});

test('BLOCKER-3: clocks outside the rule are a mismatch with no clock', async () => {
  const gap = fixture(call => withContext([rawAccount(clockData(1000n, 1_800_000_000n), { owner: SYSVAR })], call.endpoint === ENDPOINTS[0] ? 1000 : 1151));
  await assert.rejects(gap.rpc.readClock(), /slot gap/);
  const base = { slot: 1000n, unix: 1_800_000_000n };
  for (const [name, second, extra] of [
    ['seconds gap 151', { slot: 1001n, unix: base.unix + 151n }, {}],
    ['clock slot gap 151', { slot: 1151n, unix: base.unix + 1n }, {}],
    ['wrong owner', { slot: 1001n, unix: base.unix + 1n }, { owner: A }],
    ['executable', { slot: 1001n, unix: base.unix + 1n }, { executable: true }],
    ['missing', null, {}],
  ] as const) {
    const { rpc } = clocks(base, second, extra);
    const result = await rpc.readClock();
    assert.equal(result.read.match, false, name);
    assert.equal(result.clock, null, name);
  }
  const short = fixture(() => withContext([rawAccount(Buffer.alloc(32).toString('base64'), { owner: SYSVAR })]));
  assert.equal((await short.rpc.readClock()).clock, null);
});

test('BLOCKER-3: the clock read keeps the signing-read endpoint and commitment rules', async () => {
  await assert.rejects(fixture(() => withContext([null])).rpc.readClock({ commitment: 'processed' }), /confirmed or finalized/);
  const same = fixture(() => withContext([null]), {}, ['https://a.one.example/', 'https://b.one.example/']);
  await assert.rejects(same.rpc.readClock(), /independent/);
  assert.equal(same.calls.length, 0);
});

function table(deactivation = 0xffff_ffff_ffff_ffffn, tag = 0): string {
  const data = Buffer.alloc(56 + 32);
  data.writeUInt32LE(1, 0); data.writeBigUInt64LE(deactivation, 4); data[21] = tag;
  data.set(new PublicKey(B).toBytes(), 56);
  return data.toString('base64');
}
const info = (dataB64: string, extra: Record<string, unknown> = {}) => ({ address: A, owner: ALT, lamports: '1', executable: false, dataB64, slot: 1, ...extra });

test('HIGH-2: a signing lookup table is the active table read for its own address and owned by the lookup table program', () => {
  assert.deepEqual(signingLookupTable(info(table()), A).state.addresses.map(k => k.toBase58()), [B]);
  assert.throws(() => signingLookupTable(info(table(), { owner: B }), A), ProtocolError);
  assert.throws(() => signingLookupTable(info(table(), { executable: true }), A), /owner/);
  assert.throws(() => signingLookupTable(info(table(), { address: B }), A), /read for/);
  assert.throws(() => signingLookupTable(null, A), /does not exist/);
  assert.throws(() => signingLookupTable(info(table(7n)), A), /deactivated/);
  assert.throws(() => signingLookupTable(info(table(undefined, 2)), A), /layout/);
  assert.throws(() => signingLookupTable(info(Buffer.from(table(), 'base64').subarray(0, 70).toString('base64')), A), /layout/);
});

test('LOW-2: the offline endpoint pair check refuses what readVerified refuses', async () => {
  for (const [a, b, problem] of [
    ['https://east.one-vendor.example', 'https://west.one-vendor.example', 'sameDomain'],
    ['https://rpc.one-vendor.example:8443', 'https://rpc.one-vendor.example:9443', 'sameDomain'],
    ['http://rpc-a.example', 'https://rpc-b.example', 'insecure'],
    ['https://co.uk', 'https://rpc-b.example', 'invalid'],
    ['not a url', 'https://rpc-b.example', 'invalid'],
  ] as const) {
    assert.deepEqual(checkEndpointPair(a, b), { ok: false, problem }, `${a} ${b}`);
    if (a === 'not a url') continue;
    const { rpc, calls } = fixture(() => withContext([null]), {}, [a, b]);
    await assert.rejects(rpc.readVerified([A]));
    assert.equal(calls.length, 0);
  }
  assert.deepEqual(checkEndpointPair('https://rpc-a.example/', 'https://rpc-b.example/'), { ok: true, domains: ['rpc-a.example', 'rpc-b.example'] });
  assert.equal(checkEndpointPair('http://127.0.0.1:8899', 'http://localhost:8899').ok, true);
});
