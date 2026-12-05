import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PublicKey } from '@solana/web3.js';
import {
  PUBLIC_ENDPOINT_LIMITS,
  SolanaRpc,
  TransactionExpiredError,
  evaluateBlockhashExpiry,
  isTransactionExpiredError,
} from '../src/index.ts';
import type { EndpointHeightReading } from '../src/index.ts';
import { A, B, ENDPOINTS, MINT, SIG, encode, epochInfo, fixture, rawAccount, withContext } from './support.ts';

const PUBLIC_MAINNET = 'https://api.mainnet-beta.solana.com/';
const PUBLIC_PUBLICNODE = 'https://solana-rpc.publicnode.com/';

function distinctKeys(count: number): string[] {
  return Array.from({ length: count }, (_, i) => {
    const bytes = new Uint8Array(32);
    bytes[0] = (i >> 8) & 0xff;
    bytes[1] = i & 0xff;
    bytes[31] = 1;
    return new PublicKey(bytes).toBase58();
  });
}

// ---- Point 1: Expiry robustness against a fake endpoint returning the slot ----

test('FIX-RPC2 expiry: prefers getEpochInfo so a publicnode-like endpoint returning slot on getBlockHeight still agrees', async () => {
  const realHeight = 455_573_238;
  const realSlot = 477_562_898;
  const lastValid = 455_573_350;
  let heightA = realHeight;
  let heightB = realHeight + 4;
  let slotA = realSlot;
  let slotB = realSlot + 4;
  let polls = 0;

  const { rpc, calls } = fixture(call => {
    if (call.method === 'getBlockHeight') {
      // Endpoint 1 replicates Agave 4.5.0-rc.1 on solana-rpc.publicnode.com: returns slot instead of blockHeight.
      return call.endpoint === ENDPOINTS[0] ? heightA : slotB;
    }
    if (call.method === 'getEpochInfo') {
      return call.endpoint === ENDPOINTS[0] ? epochInfo(heightA, slotA) : epochInfo(heightB, slotB);
    }
    if (call.method === 'getSignatureStatuses') {
      return withContext([++polls >= 2 ? { slot: slotA, err: null, confirmationStatus: 'confirmed' } : null], slotA);
    }
    throw new Error(`Unexpected method ${call.method}`);
  });

  // Still valid even though endpoint 1's getBlockHeight would have answered 477_562_902 > lastValid.
  const validDecision = await rpc.checkBlockhashExpiry(lastValid);
  assert.equal(validDecision.state, 'valid');
  assert.equal(validDecision.blockHeight, heightB);
  assert.deepEqual(validDecision.endpoints, ENDPOINTS);
  assert.equal(calls.filter(c => c.method === 'getBlockHeight').length, 0);

  // Confirm stays alive while valid and returns confirmed when signature lands on poll 2.
  const confirmed = await rpc.confirm(SIG, { lastValidBlockHeight: lastValid, pollIntervalMs: 0, timeoutMs: 2_000 });
  assert.equal(confirmed.confirmationStatus, 'confirmed');

  // Once real blockHeight passes lastValid on both endpoints and neither sees the signature, expiry triggers.
  heightA = lastValid + 5;
  heightB = lastValid + 7;
  slotA += 120;
  slotB += 120;
  polls = -100; // keep status null
  await assert.rejects(
    rpc.confirm(SIG, { lastValidBlockHeight: lastValid, pollIntervalMs: 0, timeoutMs: 2_000 }),
    (error: unknown) => {
      assert.equal(isTransactionExpiredError(error), true);
      assert.ok(error instanceof TransactionExpiredError);
      assert.equal(error.blockHeight, lastValid + 5);
      return true;
    },
  );
});

test('FIX-RPC2 expiry: fake endpoint returning slot without getEpochInfo yields unknown, never false expiry, and signature status stays authority', async () => {
  const realHeight = 455_573_238;
  const realSlot = 477_562_898;
  const lastValid = 455_573_350;
  let polls = 0;

  const { rpc } = fixture(call => {
    if (call.endpoint === ENDPOINTS[1]) {
      if (call.method === 'getEpochInfo') {
        return new Response(encode({ jsonrpc: '2.0', id: call.id, error: { code: -32601, message: 'Method not found' } }));
      }
      if (call.method === 'getSlot') return realSlot + 2;
      if (call.method === 'getBlockHeight') return realSlot + 2; // Returns slot instead of block height!
    }
    if (call.method === 'getEpochInfo') return epochInfo(realHeight, realSlot);
    if (call.method === 'getSignatureStatuses') {
      return withContext([++polls >= 3 ? { slot: realSlot + 3, err: null, confirmationStatus: 'confirmed' } : null], realSlot);
    }
    throw new Error(`Unexpected method ${call.method}`);
  });

  const decision = await rpc.checkBlockhashExpiry(lastValid);
  assert.equal(decision.state, 'unknown');
  assert.equal(decision.reason, 'unknown, ask again');

  // Must NOT throw TransactionExpiredError; keeps asking until signature lands on poll 3.
  const status = await rpc.confirm(SIG, { lastValidBlockHeight: lastValid, pollIntervalMs: 0, timeoutMs: 2_000 });
  assert.equal(status.confirmationStatus, 'confirmed');
  assert.equal(polls, 3);
});

test('FIX-RPC2 expiry: fake endpoint returning slot in getEpochInfo (one or both endpoints) yields unknown and never falsely expires', async () => {
  const realHeight = 455_573_238;
  const realSlot = 477_562_898;
  const lastValid = 455_573_350;

  // One endpoint returns slot in getEpochInfo.blockHeight.
  const oneBroken = fixture(call => {
    if (call.method === 'getEpochInfo') {
      return call.endpoint === ENDPOINTS[0]
        ? epochInfo(realHeight, realSlot)
        : epochInfo(realSlot + 2, realSlot + 2);
    }
    return withContext([null], realSlot);
  });
  const d1 = await oneBroken.rpc.checkBlockhashExpiry(lastValid);
  assert.equal(d1.state, 'unknown');
  assert.equal(d1.reason, 'unknown, ask again');
  await assert.rejects(
    oneBroken.rpc.confirm(SIG, { lastValidBlockHeight: lastValid, pollIntervalMs: 1, timeoutMs: 15 }),
    /timed out/,
  );

  // Even when BOTH endpoints return slot === blockHeight, neither is plausible against slot.
  const bothBroken = fixture(call => {
    if (call.method === 'getEpochInfo') return epochInfo(realSlot, realSlot);
    return withContext([null], realSlot);
  });
  const d2 = await bothBroken.rpc.checkBlockhashExpiry(lastValid);
  assert.equal(d2.state, 'unknown');
  assert.equal(d2.reason, 'unknown, ask again');
  await assert.rejects(
    bothBroken.rpc.confirm(SIG, { lastValidBlockHeight: lastValid, pollIntervalMs: 1, timeoutMs: 15 }),
    /timed out/,
  );
});

test('FIX-RPC2 expiry: block height must move with slot and endpoints straddling expiry report unknown until both agree', async () => {
  const baseA: EndpointHeightReading = { endpoint: ENDPOINTS[0]!, blockHeight: 455_000_000, slot: 477_000_000, source: 'epochInfo' };
  const baseB: EndpointHeightReading = { endpoint: ENDPOINTS[1]!, blockHeight: 455_000_002, slot: 477_000_002, source: 'epochInfo' };

  // Block height advancing faster than slot between polls is rejected as unknown.
  const jumped = evaluateBlockhashExpiry({
    lastValidBlockHeight: 455_000_100,
    first: { ...baseA, blockHeight: 455_000_500, slot: 477_000_005 },
    second: { ...baseB, blockHeight: 455_000_502, slot: 477_000_007 },
    previous: { first: baseA, second: baseB },
    commitment: 'confirmed',
  });
  assert.equal(jumped.state, 'unknown');
  assert.equal(jumped.reason, 'unknown, ask again');

  // Block height frozen while slot advances past 150 is rejected as unknown.
  const stalled = evaluateBlockhashExpiry({
    lastValidBlockHeight: 455_000_100,
    first: { ...baseA, blockHeight: 455_000_000, slot: 477_000_200 },
    second: { ...baseB, blockHeight: 455_000_002, slot: 477_000_202 },
    previous: { first: baseA, second: baseB },
    commitment: 'confirmed',
  });
  assert.equal(stalled.state, 'unknown');
  assert.equal(stalled.reason, 'unknown, ask again');

  // Block height regressing between polls is rejected as unknown.
  const regressed = evaluateBlockhashExpiry({
    lastValidBlockHeight: 455_000_100,
    first: { ...baseA, blockHeight: 454_999_990, slot: 477_000_005 },
    second: { ...baseB, blockHeight: 454_999_992, slot: 477_000_007 },
    previous: { first: baseA, second: baseB },
    commitment: 'confirmed',
  });
  assert.equal(regressed.state, 'unknown');

  // Endpoints at the same slot disagreeing on block height are inconsistent with slot progression.
  const sameSlotDrift = evaluateBlockhashExpiry({
    lastValidBlockHeight: 455_000_100,
    first: { endpoint: ENDPOINTS[0]!, blockHeight: 455_000_000, slot: 477_000_000, source: 'epochInfo' },
    second: { endpoint: ENDPOINTS[1]!, blockHeight: 455_000_030, slot: 477_000_000, source: 'epochInfo' },
    commitment: 'confirmed',
  });
  assert.equal(sameSlotDrift.state, 'unknown');

  // Endpoints straddling lastValidBlockHeight: unknown until both pass it.
  let poll = 0;
  const straddle = fixture(call => {
    if (call.method === 'getEpochInfo') {
      if (poll <= 1) {
        return call.endpoint === ENDPOINTS[0]
          ? epochInfo(455_000_100, 477_000_100)
          : epochInfo(455_000_101, 477_000_101);
      }
      return call.endpoint === ENDPOINTS[0]
        ? epochInfo(455_000_102, 477_000_102)
        : epochInfo(455_000_103, 477_000_103);
    }
    poll++;
    return withContext([null], 477_000_100);
  });
  const firstCheck = await straddle.rpc.checkBlockhashExpiry(455_000_100);
  assert.equal(firstCheck.state, 'unknown');
  assert.equal(firstCheck.reason, 'unknown, ask again');
  await assert.rejects(
    straddle.rpc.confirm(SIG, { lastValidBlockHeight: 455_000_100, pollIntervalMs: 0, timeoutMs: 2_000 }),
    (error: unknown) => {
      assert.equal(isTransactionExpiredError(error), true);
      assert.equal((error as TransactionExpiredError).blockHeight, 455_000_102);
      return true;
    },
  );

  // Single endpoint cannot corroborate expiry and returns unknown.
  const single = fixture(call => call.method === 'getEpochInfo' ? epochInfo(455_000_200, 477_000_200) : withContext([null], 477_000_200), {}, [ENDPOINTS[0]!]);
  const singleCheck = await single.rpc.checkBlockhashExpiry(455_000_100);
  assert.equal(singleCheck.state, 'unknown');
  assert.equal(singleCheck.reason, 'unknown, ask again');
  await assert.rejects(single.rpc.confirm(SIG, { lastValidBlockHeight: 455_000_100, pollIntervalMs: 1, timeoutMs: 15 }), /timed out/);
});

test('FIX-RPC2 expiry: a landed signature on the second height endpoint overrides expiry and waits for finalization', async () => {
  let stage = 0;
  const { rpc } = fixture(call => {
    if (call.method === 'getEpochInfo') return epochInfo(455_000_200, 477_000_200);
    if (call.method === 'getSignatureStatuses') {
      stage++;
      if (stage === 1) return withContext([null], 477_000_200);
      // On the expiry recheck, endpoint 1 reports the tx landed as processed; later poll finalizes it.
      if (call.endpoint === ENDPOINTS[1] && stage <= 3) {
        return withContext([{ slot: 477_000_190, err: null, confirmationStatus: 'processed' }], 477_000_200);
      }
      if (stage >= 4) {
        return withContext([{ slot: 477_000_190, err: null, confirmationStatus: 'finalized' }], 477_000_210);
      }
      return withContext([null], 477_000_200);
    }
    throw new Error(`Unexpected method ${call.method}`);
  });
  const finalized = await rpc.confirm(SIG, { commitment: 'finalized', lastValidBlockHeight: 455_000_100, pollIntervalMs: 0, timeoutMs: 2_000 });
  assert.equal(finalized.confirmationStatus, 'finalized');
});

// ---- Point 2: Per-endpoint batch limits, 403/413 fallback & two-endpoint agreement ----

test('FIX-RPC2 batch limits: public endpoints use measured safe defaults and allow per-endpoint overrides', () => {
  const pubRpc = new SolanaRpc([PUBLIC_MAINNET, PUBLIC_PUBLICNODE]);
  assert.deepEqual(pubRpc.endpointBatchLimits(PUBLIC_MAINNET), PUBLIC_ENDPOINT_LIMITS['api.mainnet-beta.solana.com']);
  assert.deepEqual(pubRpc.endpointBatchLimits(PUBLIC_PUBLICNODE), PUBLIC_ENDPOINT_LIMITS['solana-rpc.publicnode.com']);
  assert.deepEqual(pubRpc.endpointBatchLimits(PUBLIC_MAINNET), { batchSize: 1, accountsBatchSize: 100 });
  assert.deepEqual(pubRpc.endpointBatchLimits(PUBLIC_PUBLICNODE), { batchSize: 1, accountsBatchSize: 10 });

  // Setting only global batchSize keeps publicnode's accountsBatchSize default of 10 intact.
  const withGlobalBatch = new SolanaRpc([PUBLIC_MAINNET, PUBLIC_PUBLICNODE], { batchSize: 1 });
  assert.deepEqual(withGlobalBatch.endpointBatchLimits(PUBLIC_PUBLICNODE), { batchSize: 1, accountsBatchSize: 10 });

  // Explicit endpointLimits override defaults by URL or hostname.
  const custom = new SolanaRpc([PUBLIC_MAINNET, PUBLIC_PUBLICNODE], {
    endpointLimits: {
      'https://api.mainnet-beta.solana.com': { batchSize: 5, accountsBatchSize: 50 },
      'solana-rpc.publicnode.com': { batchSize: 2, accountsBatchSize: 8 },
    },
  });
  assert.deepEqual(custom.endpointBatchLimits(PUBLIC_MAINNET), { batchSize: 5, accountsBatchSize: 50 });
  assert.deepEqual(custom.endpointBatchLimits(PUBLIC_PUBLICNODE), { batchSize: 2, accountsBatchSize: 8 });

  // Invalid limits reject synchronously.
  assert.throws(() => new SolanaRpc(ENDPOINTS, { accountsBatchSize: 0 }), /Invalid transport/);
  assert.throws(() => new SolanaRpc(ENDPOINTS, { accountsBatchSize: 101 }), /Invalid transport/);
  assert.throws(() => new SolanaRpc(ENDPOINTS, { endpointLimits: { 'one.example': { accountsBatchSize: 101 } } }), /Invalid transport/);
  assert.throws(() => new SolanaRpc(ENDPOINTS, { endpointLimits: { 'one.example': { batchSize: 0 } } }), /Invalid transport/);
});

for (const status of [403, 413] as const) {
  test(`FIX-RPC2 batch limits: JSON-RPC batch falls back once on HTTP ${status} and remembers per endpoint`, async () => {
    const httpBatches: number[] = [];
    let rejected = 0;
    const customFetch: typeof fetch = async (input, init) => {
      const parsed = JSON.parse(String(init?.body)) as { id: number; method: string; params: any[] } | { id: number; method: string; params: any[] }[];
      const list = Array.isArray(parsed) ? parsed : [parsed];
      httpBatches.push(list.length);
      if (String(input) === ENDPOINTS[0] && list.length > 1) {
        rejected++;
        return new Response('', { status });
      }
      const replies = list.map(req => ({ jsonrpc: '2.0', id: req.id, result: withContext(rawAccount()) }));
      return new Response(encode(Array.isArray(parsed) ? replies : replies[0]), { status: 200 });
    };

    const rpc = new SolanaRpc(ENDPOINTS, { fetch: customFetch, retries: 0, retryDelayMs: 0 });
    assert.equal(rpc.endpointBatchLimits(ENDPOINTS[0]).batchSize, 20);

    // First concurrent burst tries batch(3) -> gets 403/413 -> falls back once to 3 single requests.
    const first = await Promise.all([rpc.getAccount(A), rpc.getAccount(B), rpc.getAccount(MINT)]);
    assert.deepEqual(first.map(a => a?.address), [A, B, MINT]);
    assert.equal(rejected, 1);
    assert.deepEqual(httpBatches, [3, 1, 1, 1]);
    assert.equal(rpc.endpointBatchLimits(ENDPOINTS[0]).batchSize, 1);
    assert.equal(rpc.endpointBatchLimits(ENDPOINTS[1]).batchSize, 20);

    // Second concurrent burst sends single requests immediately with zero 403/413 rejections.
    const second = await Promise.all([rpc.getAccount(A), rpc.getAccount(B)]);
    assert.deepEqual(second.map(a => a?.address), [A, B]);
    assert.equal(rejected, 1);
    assert.deepEqual(httpBatches, [3, 1, 1, 1, 1, 1]);
  });

  test(`FIX-RPC2 batch limits: getMultipleAccounts falls back once on HTTP ${status} and remembers per endpoint`, async () => {
    const keys25 = distinctKeys(25);
    const keyCounts: number[] = [];
    let rejected = 0;

    const { rpc } = fixture(call => {
      const count = call.params[0].length;
      keyCounts.push(count);
      if (count > 10) {
        rejected++;
        return new Response('', { status });
      }
      return withContext(call.params[0].map(() => rawAccount()));
    }, { batchSize: 1 });

    // First call tries 25 -> 403/413 -> falls back once to 10 ([10, 10, 5]) and remembers 10.
    const first = await rpc.getAccounts(keys25);
    assert.deepEqual(first.map(a => a?.address), keys25);
    assert.equal(rejected, 1);
    assert.deepEqual(keyCounts, [25, 10, 10, 5]);
    assert.equal(rpc.endpointBatchLimits(ENDPOINTS[0]).accountsBatchSize, 10);
    assert.equal(rpc.endpointBatchLimits(ENDPOINTS[1]).accountsBatchSize, 100);

    // Second call starts at 10 directly -> zero 403/413 rejections.
    const second = await rpc.getAccounts(keys25);
    assert.deepEqual(second.map(a => a?.address), keys25);
    assert.equal(rejected, 1);
    assert.deepEqual(keyCounts, [25, 10, 10, 5, 10, 10, 5]);
  });
}

test('FIX-RPC2 batch limits: combined refusal of JSON-RPC batches and >10 accounts falls back cleanly and permanent 403 stops after one fallback', async () => {
  const keys25 = distinctKeys(25);
  const log: { batch: number; keys: number; status: number }[] = [];
  const customFetch: typeof fetch = async (_input, init) => {
    const parsed = JSON.parse(String(init?.body)) as { id: number; params: any[] } | { id: number; params: any[] }[];
    const list = Array.isArray(parsed) ? parsed : [parsed];
    if (list.length > 1) {
      log.push({ batch: list.length, keys: list[0]!.params[0].length, status: 403 });
      return new Response('', { status: 403 });
    }
    const keys = list[0]!.params[0] as string[];
    if (keys.length > 10) {
      log.push({ batch: 1, keys: keys.length, status: 403 });
      return new Response('', { status: 403 });
    }
    log.push({ batch: 1, keys: keys.length, status: 200 });
    return new Response(encode({ jsonrpc: '2.0', id: list[0]!.id, result: withContext(keys.map(() => rawAccount())) }), { status: 200 });
  };

  const rpc = new SolanaRpc(ENDPOINTS, { fetch: customFetch, retries: 0, retryDelayMs: 0 });
  assert.deepEqual((await rpc.getAccounts(keys25)).map(a => a?.address), keys25);
  assert.deepEqual(rpc.endpointBatchLimits(ENDPOINTS[0]), { batchSize: 1, accountsBatchSize: 10 });
  const beforeSecond = log.length;
  assert.deepEqual((await rpc.getAccounts(keys25)).map(a => a?.address), keys25);
  assert.ok(log.slice(beforeSecond).every(entry => entry.status === 200 && entry.batch === 1 && entry.keys <= 10));

  // Small chunk (<= 10) refusing >1 key falls back once to 1 and remembers 1.
  const strict = fixture(call => call.params[0].length > 1 ? new Response('', { status: 403 }) : withContext([rawAccount()]), { batchSize: 1, accountsBatchSize: 10 });
  const keys4 = distinctKeys(4);
  assert.deepEqual((await strict.rpc.getAccounts(keys4)).map(a => a?.address), keys4);
  assert.equal(strict.rpc.endpointBatchLimits(ENDPOINTS[0]).accountsBatchSize, 1);

  // Permanent auth 403 on every request falls back at most once and never fails over to endpoint 1.
  const denied = fixture(() => new Response('', { status: 403 }), { batchSize: 1 });
  await assert.rejects(denied.rpc.getAccounts(distinctKeys(15)), /HTTP 403/);
  assert.ok(denied.calls.every(c => c.endpoint === ENDPOINTS[0]));
  assert.deepEqual(denied.calls.map(c => c.params[0].length), [15, 10, 5]);
});

test('FIX-RPC2 batch limits: two-endpoint readVerified agreement stays intact across different batch sizes and 403 fallback', async () => {
  const keys25 = distinctKeys(25);
  const byEndpoint = new Map<string, number[]>();
  const batchSizesByEndpoint = new Map<string, number[]>();

  // 1. Measured public defaults: mainnet-beta (100 keys, batch 1) vs publicnode (10 keys, batch 1).
  let publicnodeChunk = 0;
  const customFetch: typeof fetch = async (input, init) => {
    const endpoint = String(input);
    const parsed = JSON.parse(String(init?.body)) as { id: number; params: any[] } | { id: number; params: any[] }[];
    const list = Array.isArray(parsed) ? parsed : [parsed];
    batchSizesByEndpoint.set(endpoint, [...(batchSizesByEndpoint.get(endpoint) ?? []), list.length]);
    const req = list[0]!;
    const reqKeys = req.params[0] as string[];
    byEndpoint.set(endpoint, [...(byEndpoint.get(endpoint) ?? []), reqKeys.length]);
    if (endpoint === PUBLIC_PUBLICNODE && (list.length > 1 || reqKeys.length > 10)) {
      return new Response('', { status: 403 });
    }
    const slot = endpoint === PUBLIC_MAINNET ? 1000 : 1000 + (publicnodeChunk++);
    return new Response(encode({
      jsonrpc: '2.0',
      id: req.id,
      result: withContext(reqKeys.map(k => rawAccount(Buffer.from(k.slice(0, 4)).toString('base64'))), slot),
    }), { status: 200 });
  };
  const pubRpc = new SolanaRpc([PUBLIC_MAINNET, PUBLIC_PUBLICNODE], { fetch: customFetch, retries: 0, retryDelayMs: 0 });
  const verified = await pubRpc.readVerified(keys25);
  assert.equal(verified.read.match, true);
  assert.deepEqual(verified.accounts.map(a => a?.address), keys25);
  assert.deepEqual(byEndpoint.get(PUBLIC_MAINNET), [25]);
  assert.deepEqual(byEndpoint.get(PUBLIC_PUBLICNODE), [10, 10, 5]);
  assert.ok((batchSizesByEndpoint.get(PUBLIC_PUBLICNODE) ?? []).every(b => b === 1));

  // 2. Mismatch on account #17 (inside chunk 2 of the smaller-batch leg) still stops verification with no payload.
  const mismatch = fixture(call => {
    const reqKeys = call.params[0] as string[];
    return withContext(reqKeys.map(k => {
      const altered = call.endpoint === PUBLIC_PUBLICNODE && k === keys25[17];
      return rawAccount(altered ? 'AQIE' : 'AQID');
    }), 1000);
  }, {}, [PUBLIC_MAINNET, PUBLIC_PUBLICNODE]);
  const stopped = await mismatch.rpc.readVerified(keys25);
  assert.equal(stopped.read.match, false);
  assert.deepEqual(stopped.accounts, []);
  assert.equal(stopped.read.accounts.length, 25);

  // 3. Slot spread > 150 across chunks on the smaller-batch endpoint rejects even when bytes match.
  let driftChunk = 0;
  const drifted = fixture(call => {
    const reqKeys = call.params[0] as string[];
    const slot = call.endpoint === PUBLIC_MAINNET ? 1000 : (driftChunk++ === 0 ? 1000 : 1151);
    return withContext(reqKeys.map(() => rawAccount()), slot);
  }, {}, [PUBLIC_MAINNET, PUBLIC_PUBLICNODE]);
  await assert.rejects(drifted.rpc.readVerified(keys25), /slot gap/);

  // 4. Unlisted second endpoint refusing >10 keys with 403 falls back pinned (never switching to endpoint 3) and agrees.
  const third = 'https://three.example/';
  const fallbackVerified = fixture(call => {
    const reqKeys = call.params[0] as string[];
    if (call.endpoint === ENDPOINTS[1] && reqKeys.length > 10) return new Response('', { status: 403 });
    return withContext(reqKeys.map(() => rawAccount()), 1000);
  }, { batchSize: 1 }, [...ENDPOINTS, third]);
  const firstRun = await fallbackVerified.rpc.readVerified(keys25);
  assert.equal(firstRun.read.match, true);
  assert.deepEqual(firstRun.read.endpoints, ENDPOINTS);
  assert.equal(firstRun.accounts.length, 25);
  assert.ok(fallbackVerified.calls.every(c => c.endpoint !== third));
  assert.equal(fallbackVerified.rpc.endpointBatchLimits(ENDPOINTS[1]).accountsBatchSize, 10);

  // Second verified read uses remembered 10-key limit on endpoint 1 with zero 403s.
  const beforeSecond = fallbackVerified.calls.length;
  const secondRun = await fallbackVerified.rpc.readVerified(keys25);
  assert.equal(secondRun.read.match, true);
  assert.deepEqual(
    fallbackVerified.calls.slice(beforeSecond).filter(c => c.endpoint === ENDPOINTS[1]).map(c => c.params[0].length),
    [10, 10, 5],
  );

  // 5. Ordinary unpinned getAccounts failover from unavailable 100-key primary to 10-key secondary uses secondary's limit.
  const failover = fixture(call => {
    if (call.endpoint === PUBLIC_MAINNET) return new Response('', { status: 503 });
    const reqKeys = call.params[0] as string[];
    if (reqKeys.length > 10) return new Response('', { status: 403 });
    return withContext(reqKeys.map(() => rawAccount()));
  }, {}, [PUBLIC_MAINNET, PUBLIC_PUBLICNODE]);
  const failoverRes = await failover.rpc.getAccounts(keys25);
  assert.deepEqual(failoverRes.map(a => a?.address), keys25);
  assert.deepEqual(
    failover.calls.filter(c => c.endpoint === PUBLIC_PUBLICNODE).map(c => c.params[0].length),
    [10, 10, 5],
  );
});
