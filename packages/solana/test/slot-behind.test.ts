import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CLOCK_SYSVAR,
  DEFAULT_SLOT_BEHIND_DELAYS_MS,
  DEFAULT_SLOT_BEHIND_MAX_WAIT_MS,
  EndpointBehindError,
  RpcError,
  SolanaRpc,
  isEndpointBehindError,
} from '../src/index.ts';
import { A, ENDPOINTS, SIG, encode, fixture, rawAccount, withContext } from './support.ts';

const SYSVAR = 'Sysvar1111111111111111111111111111111111111';

function rpcErrorResponse(id: number, code: number, message: string, data?: unknown): Response {
  return new Response(
    encode({ jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function clockData(slot: bigint, unix: bigint, epoch = 700n): string {
  const data = Buffer.alloc(40);
  data.writeBigUInt64LE(slot, 0);
  data.writeBigInt64LE(unix - 100n, 8);
  data.writeBigUInt64LE(epoch, 16);
  data.writeBigUInt64LE(epoch + 1n, 24);
  data.writeBigInt64LE(unix, 32);
  return data.toString('base64');
}

test('FIX-SLOT: aligned reread retries -32016 on lagging second leg until caught up without switching endpoints', async () => {
  const third = 'https://three.example/';
  let secondAlignedAttempts = 0;
  const { rpc, calls } = fixture(
    call => {
      const minSlot = call.params[1]?.minContextSlot as number | undefined;
      if (call.endpoint === ENDPOINTS[0]) {
        return withContext([rawAccount('AQIE')], minSlot ? 477_660_066 : 477_660_065);
      }
      if (call.endpoint === ENDPOINTS[1]) {
        if (minSlot === undefined) {
          // Lagging endpoint has not seen the newly created account yet.
          return withContext([null], 477_660_061);
        }
        secondAlignedAttempts++;
        if (secondAlignedAttempts === 1) {
          return rpcErrorResponse(call.id, -32016, 'Minimum context slot has not been reached', {
            contextSlot: 477_660_061,
          });
        }
        if (secondAlignedAttempts === 2) {
          return rpcErrorResponse(call.id, -32016, 'Minimum context slot has not been reached', {
            contextSlot: 477_660_063,
          });
        }
        return withContext([rawAccount('AQIE')], 477_660_066);
      }
      throw new Error(`Unexpected failover to ${call.endpoint}`);
    },
    { retries: 2, slotBehindDelaysMs: [1, 1, 1] },
    [...ENDPOINTS, third],
  );

  const result = await rpc.readVerified([A]);
  assert.equal(result.read.match, true);
  assert.deepEqual(result.read.endpoints, ENDPOINTS);
  assert.equal(result.accounts[0]?.dataB64, 'AQIE');
  assert.equal(secondAlignedAttempts, 3);
  assert.equal(calls.filter(c => c.endpoint === ENDPOINTS[0]).length, 2);
  assert.equal(calls.filter(c => c.endpoint === ENDPOINTS[1]).length, 4);
  assert.ok(calls.every(c => c.endpoint !== third));
});

test('FIX-SLOT: caller-supplied minContextSlot retries both -32016 and stale context slots', async () => {
  // 1. -32016 on caller minContextSlot catches up on retry 2.
  {
    let secondCalls = 0;
    const { rpc } = fixture(
      call => {
        if (call.endpoint === ENDPOINTS[0]) return withContext([rawAccount()], 505);
        secondCalls++;
        if (secondCalls <= 2) {
          return rpcErrorResponse(call.id, -32016, 'Minimum context slot has not been reached', { contextSlot: 500 - 3 + secondCalls });
        }
        return withContext([rawAccount()], 505);
      },
      { retries: 2, slotBehindDelaysMs: [1, 1, 1] },
    );
    const result = await rpc.readVerified([A], { minContextSlot: 500 });
    assert.equal(result.read.match, true);
    assert.equal(secondCalls, 3);
  }

  // 2. Context slot below minContextSlot (RPC ignored minContextSlot) is also retried as BEHIND.
  {
    let secondCalls = 0;
    const { rpc } = fixture(
      call => {
        if (call.endpoint === ENDPOINTS[0]) return withContext([rawAccount()], 505);
        secondCalls++;
        return withContext([rawAccount()], secondCalls <= 2 ? 497 : 501);
      },
      { retries: 2, slotBehindDelaysMs: [1, 1, 1] },
    );
    const result = await rpc.readVerified([A], { minContextSlot: 500 });
    assert.equal(result.read.match, true);
    assert.equal(secondCalls, 3);
  }
});

test('FIX-SLOT: persistent -32016 or stale context throws typed EndpointBehindError with sanitized endpoint and slotsBehind', async () => {
  // 1. -32016 with contextSlot in data, and query string stripped from endpoint/message.
  {
    const endpointsWithQuery = ['https://one.example/', 'https://two.example/rpc?region=west&tag=stripped-query'];
    let secondCalls = 0;
    const { rpc } = fixture(
      call => {
        if (call.endpoint === endpointsWithQuery[0]) return withContext([rawAccount()], 477_660_065);
        secondCalls++;
        return rpcErrorResponse(call.id, -32016, 'Minimum context slot has not been reached', {
          contextSlot: 477_660_061,
        });
      },
      { retries: 2, slotBehindDelaysMs: [1, 1] },
      endpointsWithQuery,
    );
    await assert.rejects(
      rpc.readVerified([A], { minContextSlot: 477_660_065 }),
      (error: unknown) => {
        assert.equal(isEndpointBehindError(error), true);
        assert.ok(error instanceof EndpointBehindError);
        assert.equal(error.code, 'ENDPOINT_BEHIND');
        assert.equal(error.endpoint, 'https://two.example/rpc');
        assert.equal(error.minContextSlot, 477_660_065);
        assert.equal(error.observedSlot, 477_660_061);
        assert.equal(error.slotsBehind, 4);
        assert.equal(error.attempts, 3);
        assert.ok(error.message.includes('two.example'));
        assert.ok(error.message.includes('4 slots'));
        assert.ok(!error.message.includes('stripped-query'));
        return true;
      },
    );
    // Must NOT multiply by Transport's retries (2): exactly 1 initial + 2 slot-behind retries = 3 calls.
    assert.equal(secondCalls, 3);
  }

  // 2. -32016 without data.contextSlot leaves observedSlot/slotsBehind undefined.
  {
    const { rpc } = fixture(
      call => call.endpoint === ENDPOINTS[0]
        ? withContext([rawAccount()], 500)
        : rpcErrorResponse(call.id, -32016, 'Minimum context slot has not been reached'),
      { retries: 2, slotBehindDelaysMs: [1] },
    );
    await assert.rejects(
      rpc.readVerified([A], { minContextSlot: 500 }),
      (error: unknown) => {
        assert.ok(error instanceof EndpointBehindError);
        assert.equal(error.endpoint, ENDPOINTS[1]);
        assert.equal(error.minContextSlot, 500);
        assert.equal(error.observedSlot, undefined);
        assert.equal(error.slotsBehind, undefined);
        assert.equal(error.attempts, 2);
        return true;
      },
    );
  }

  // 3. Persistent context.slot < minContextSlot throws EndpointBehindError with exact slotsBehind.
  {
    const { rpc } = fixture(
      call => call.endpoint === ENDPOINTS[0]
        ? withContext([rawAccount()], 510)
        : withContext([rawAccount()], 503),
      { retries: 2, slotBehindDelaysMs: [1] },
    );
    await assert.rejects(
      rpc.readVerified([A], { minContextSlot: 510 }),
      (error: unknown) => {
        assert.ok(error instanceof EndpointBehindError);
        assert.equal(error.endpoint, ENDPOINTS[1]);
        assert.equal(error.minContextSlot, 510);
        assert.equal(error.observedSlot, 503);
        assert.equal(error.slotsBehind, 7);
        assert.equal(error.attempts, 2);
        return true;
      },
    );
  }
});

test('FIX-SLOT: total wall-clock bound stops retries early and cancellation aborts backoff immediately', async () => {
  // 1. Total bound prevents sleeping for a 5 s delay when budget is 50 ms.
  {
    let secondCalls = 0;
    const { rpc } = fixture(
      call => {
        if (call.endpoint === ENDPOINTS[0]) return withContext([rawAccount()], 500);
        secondCalls++;
        return rpcErrorResponse(call.id, -32016, 'Minimum context slot has not been reached', { contextSlot: 495 });
      },
      { slotBehindDelaysMs: [5, 5_000, 5_000], slotBehindMaxWaitMs: 50 },
    );
    const start = Date.now();
    await assert.rejects(rpc.readVerified([A], { minContextSlot: 500 }), EndpointBehindError);
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 500, `Expected early bound stop, took ${elapsed}ms`);
    assert.equal(secondCalls, 2);
  }

  // 2. Per-call AbortSignal cancels backoff sleep immediately with zero extra calls.
  {
    let secondCalls = 0;
    const controller = new AbortController();
    const { rpc } = fixture(
      call => {
        if (call.endpoint === ENDPOINTS[0]) return withContext([rawAccount()], 500);
        secondCalls++;
        setTimeout(() => controller.abort(new DOMException('Cancelled', 'AbortError')), 15);
        return rpcErrorResponse(call.id, -32016, 'Minimum context slot has not been reached', { contextSlot: 495 });
      },
      { slotBehindDelaysMs: [5_000, 5_000], slotBehindMaxWaitMs: 15_000 },
    );
    const start = Date.now();
    await assert.rejects(
      rpc.readVerified([A], { minContextSlot: 500, signal: controller.signal }),
      (error: unknown) => error instanceof Error && error.name === 'AbortError',
    );
    assert.ok(Date.now() - start < 500);
    assert.equal(secondCalls, 1);
  }

  // 3. Constructor-level AbortSignal (used by live DataProvider) also cancels backoff immediately.
  {
    let secondCalls = 0;
    const controller = new AbortController();
    const { rpc } = fixture(
      call => {
        if (call.endpoint === ENDPOINTS[0]) return withContext([rawAccount()], 500);
        secondCalls++;
        setTimeout(() => controller.abort(new DOMException('Cancelled', 'AbortError')), 15);
        return rpcErrorResponse(call.id, -32016, 'Minimum context slot has not been reached', { contextSlot: 495 });
      },
      { signal: controller.signal, slotBehindDelaysMs: [5_000, 5_000], slotBehindMaxWaitMs: 15_000 },
    );
    const start = Date.now();
    await assert.rejects(
      rpc.readVerified([A], { minContextSlot: 500 }),
      (error: unknown) => error instanceof Error && error.name === 'AbortError',
    );
    assert.ok(Date.now() - start < 500);
    assert.equal(secondCalls, 1);
  }
});

test('FIX-SLOT: readClock and getSignaturesForAddressVerified retry behind leg and keep Clock/agreement rules', async () => {
  // 1. readClock retries lagging leg on -32016 and still returns the earlier clock.
  {
    let secondClockCalls = 0;
    const { rpc } = fixture(
      call => {
        assert.deepEqual(call.params[0], [CLOCK_SYSVAR]);
        if (call.endpoint === ENDPOINTS[0]) {
          return withContext([rawAccount(clockData(1006n, 1_800_000_006n), { owner: SYSVAR })], 1006);
        }
        secondClockCalls++;
        if (secondClockCalls === 1) {
          return rpcErrorResponse(call.id, -32016, 'Minimum context slot has not been reached', { contextSlot: 1002 });
        }
        return withContext([rawAccount(clockData(1005n, 1_800_000_005n), { owner: SYSVAR })], 1005);
      },
      { slotBehindDelaysMs: [1, 1] },
    );
    const result = await rpc.readClock({ minContextSlot: 1005 });
    assert.equal(result.read.match, true);
    assert.deepEqual(result.clock, { slot: 1005, epoch: 700, unixTimestamp: 1_800_000_005 });
    assert.equal(secondClockCalls, 2);
  }

  // 2. getSignaturesForAddressVerified retries -32016 on lagging leg and fails with EndpointBehindError if still behind.
  {
    let secondSigCalls = 0;
    const { rpc } = fixture(
      call => {
        if (call.endpoint === ENDPOINTS[0]) return [{ signature: SIG, slot: 500, err: null }];
        secondSigCalls++;
        if (secondSigCalls === 1) {
          return rpcErrorResponse(call.id, -32016, 'Minimum context slot has not been reached', { contextSlot: 498 });
        }
        return [{ signature: SIG, slot: 500, err: null }];
      },
      { slotBehindDelaysMs: [1, 1] },
    );
    const res = await rpc.getSignaturesForAddressVerified(A, { minContextSlot: 500 });
    assert.equal(res.read.match, true);
    assert.equal(res.signatures.length, 1);
    assert.equal(secondSigCalls, 2);
  }

  // 3. Agreement rule unchanged: differing bytes at valid slots still return match: false with no slot-behind retries.
  {
    const { rpc, calls } = fixture(
      call => withContext([rawAccount(call.endpoint === ENDPOINTS[0] ? 'AQID' : 'AQIE')], 500),
      { slotBehindDelaysMs: [1, 1, 1] },
    );
    const res = await rpc.readVerified([A], { minContextSlot: 500 });
    assert.equal(res.read.match, false);
    assert.deepEqual(res.accounts, []);
    assert.equal(calls.length, 4);
  }
});

test('FIX-SLOT: other JSON-RPC errors keep their existing handling and default schedule bounds are sane', async () => {
  // Deterministic -32602 still throws RpcError immediately with no retries.
  {
    const { rpc, calls } = fixture(
      call => call.endpoint === ENDPOINTS[0]
        ? withContext([rawAccount()], 500)
        : rpcErrorResponse(call.id, -32602, 'Invalid params'),
      { retries: 2, slotBehindDelaysMs: [1, 1] },
    );
    await assert.rejects(rpc.readVerified([A], { minContextSlot: 500 }), (error: unknown) => {
      assert.ok(error instanceof RpcError);
      assert.equal(error.code, -32602);
      assert.equal(isEndpointBehindError(error), false);
      return true;
    });
    assert.equal(calls.filter(c => c.endpoint === ENDPOINTS[1]).length, 1);
  }

  // Transient -32005 still uses transport retries and throws EndpointUnavailableError (not EndpointBehindError).
  {
    const { rpc, calls } = fixture(
      call => call.endpoint === ENDPOINTS[0]
        ? withContext([rawAccount()], 500)
        : rpcErrorResponse(call.id, -32005, 'Node is unhealthy'),
      { retries: 1, retryDelayMs: 0, slotBehindDelaysMs: [1, 1, 1] },
    );
    await assert.rejects(rpc.readVerified([A], { minContextSlot: 500 }), (error: unknown) => {
      assert.equal(isEndpointBehindError(error), false);
      assert.match(String(error), /unavailable/i);
      return true;
    });
    assert.equal(calls.filter(c => c.endpoint === ENDPOINTS[1]).length, 2);
  }

  // Default schedule sanity and option validation.
  assert.deepEqual(DEFAULT_SLOT_BEHIND_DELAYS_MS, [800, 2_000, 4_000]);
  assert.equal(DEFAULT_SLOT_BEHIND_MAX_WAIT_MS, 12_000);
  assert.throws(() => new SolanaRpc(ENDPOINTS, { slotBehindDelaysMs: [-1] }), /Invalid/);
  assert.throws(() => new SolanaRpc(ENDPOINTS, { slotBehindMaxWaitMs: -1 }), /Invalid/);
});
