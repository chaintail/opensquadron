import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EndpointUnavailableError, parseRetryAfter, RateLimitedError, rateLimitOf } from '../src/index.ts';
import { Transport } from '../src/transport.ts';
import { A, encode, fixture, rawAccount, withContext } from './support.ts';

const limited = (headers: Record<string, string> = {}) => new Response(
  JSON.stringify({ error: { code: 'RATE_LIMITED', message: 'Too many RPC requests. Try again shortly.' } }),
  { status: 429, headers: { 'content-type': 'application/json', ...headers } },
);
const ok = (id: number, result: unknown = 42) => new Response(encode({ jsonrpc: '2.0', id, result }));
const idOf = (init?: RequestInit) => (JSON.parse(String(init?.body)) as { id: number }).id;

test('parseRetryAfter reads whole seconds and HTTP dates', () => {
  const now = Date.parse('2026-12-09T00:00:00Z');
  assert.equal(parseRetryAfter('12', now), 12_000);
  assert.equal(parseRetryAfter(' 0 ', now), 0);
  assert.equal(parseRetryAfter('Wed, 09 Dec 2026 00:00:05 GMT', now), 5_000);
  assert.equal(parseRetryAfter('Tue, 08 Dec 2026 23:59:00 GMT', now), 0);
  assert.equal(parseRetryAfter(null, now), undefined);
  assert.equal(parseRetryAfter('soon', now), undefined);
  assert.equal(parseRetryAfter('1.5', now), undefined);
});

test('429 with Retry-After keeps the existing retries, never waits for it, and reports the rate limit', async () => {
  let calls = 0;
  const transport = new Transport(['https://rpc.example.test/key/abc'], {
    fetch: async () => { calls++; return limited({ 'retry-after': '7' }); }, retries: 2, retryDelayMs: 0, batchSize: 1,
  });
  const started = Date.now();
  const error = await transport.call('getSlot', []).then(() => assert.fail('expected a rate limit'), (e: unknown) => e);
  assert.ok(Date.now() - started < 1_000, 'the Retry-After wait belongs to the caller, not the transport');
  assert.ok(error instanceof RateLimitedError);
  assert.ok(error instanceof EndpointUnavailableError, 'existing fallbacks still treat it as unavailable');
  assert.equal(error.retryable, true);
  assert.equal(error.status, 429);
  assert.equal(error.code, 'RATE_LIMITED');
  assert.equal(error.host, 'rpc.example.test');
  assert.equal(error.retryAfterMs, 7_000);
  assert.ok(error.retryAt! >= Date.now() + 6_000);
  assert.equal(calls, 3, 'the same retry budget as any other retryable failure');
  assert.doesNotMatch(error.message, /abc/);
});

test('a 429 that clears on a retry succeeds', async () => {
  let calls = 0;
  const transport = new Transport(['https://rpc.example.test'], {
    fetch: async (_input, init) => ++calls === 1 ? limited({ 'retry-after': '7' }) : ok(idOf(init)),
    retries: 2, retryDelayMs: 0, batchSize: 1,
  });
  assert.equal((await transport.call('getSlot', [])).value, '42');
  assert.equal(calls, 2);
});

test('a rate limit on one endpoint is not the cause when another endpoint failed for another reason', async () => {
  const transport = new Transport(['https://one.example/', 'https://two.example/'], {
    fetch: async input => String(input).startsWith('https://one.example') ? limited({ 'retry-after': '30' }) : new Response('', { status: 502 }),
    retries: 2, retryDelayMs: 0, batchSize: 1,
  });
  const error = await transport.call('getSlot', []).catch((e: unknown) => e);
  assert.ok(error instanceof EndpointUnavailableError);
  assert.ok(!(error instanceof RateLimitedError));
  assert.equal(rateLimitOf(error), null);
});

test('when every endpoint answers 429 the latest known retry time is reported', async () => {
  const transport = new Transport(['https://one.example/', 'https://two.example/'], {
    fetch: async input => String(input).startsWith('https://one.example') ? limited({ 'retry-after': '9' }) : limited(),
    retries: 0, retryDelayMs: 0, batchSize: 1,
  });
  const error = await transport.call('getSlot', []).catch((e: unknown) => e);
  assert.ok(error instanceof RateLimitedError);
  assert.equal(error.host, 'one.example');
  assert.equal(error.retryAfterMs, 9_000);
});

test('429 without Retry-After keeps the existing retry budget and reports the rate limit', async () => {
  let calls = 0;
  const transport = new Transport(['https://rpc.example.test'], {
    fetch: async () => { calls++; return new Response('', { status: 429 }); }, retries: 2, retryDelayMs: 0, batchSize: 1,
  });
  const error = await transport.call('getSlot', []).catch((e: unknown) => e);
  assert.ok(error instanceof RateLimitedError);
  assert.equal(error.retryAfterMs, undefined);
  assert.equal(error.retryAt, undefined);
  assert.equal(error.code, undefined);
  assert.equal(calls, 3);
});

test('a rate-limited first endpoint falls back to the second without waiting for Retry-After', async () => {
  const { rpc, calls } = fixture(call => call.endpoint === 'https://one.example/'
    ? limited({ 'retry-after': '5' })
    : withContext(call.method === 'getMultipleAccounts' ? [rawAccount()] : rawAccount()), { retries: 2 });
  const started = Date.now();
  assert.equal((await rpc.getAccount(A))?.address, A);
  assert.equal((await rpc.getAccounts([A]))[0]?.address, A);
  assert.ok(Date.now() - started < 3_000, 'no Retry-After wait');
  assert.equal(calls.filter(c => c.endpoint === 'https://one.example/').length, 6, 'the existing retries per read to the limited endpoint');
});

test('a verified read still forms a pair from the endpoints that are not rate limited', async () => {
  const endpoints = ['https://one.example/', 'https://two.example/', 'https://three.example/'];
  const { rpc } = fixture(call => call.endpoint === endpoints[0] ? limited({ 'retry-after': '30' }) : withContext([rawAccount()]), {}, endpoints);
  const { read } = await rpc.readVerified([A]);
  assert.deepEqual(read.endpoints, [endpoints[1], endpoints[2]]);
});

test('a verified read that cannot form a pair keeps the rate limit as its cause', async () => {
  const { rpc } = fixture(call => call.endpoint === 'https://one.example/' ? limited({ 'retry-after': '30' }) : withContext([rawAccount()]));
  const error = await rpc.readVerified([A]).catch((e: unknown) => e);
  assert.ok(error instanceof EndpointUnavailableError);
  const limit = rateLimitOf(error);
  assert.ok(limit);
  assert.equal(limit.retryAfterMs, 30_000);
  assert.equal(rateLimitOf(new EndpointUnavailableError('RPC endpoints unavailable')), null);
});

const display = { projectionReads: true, retries: 2, retryDelayMs: 0, batchSize: 1 };
const primary = 'https://one.example/';
const alternate = 'https://two.example/';

test('a display read with an explicit wait reports the deadline once, with no delayed work', async t => {
  const now = Date.UTC(2026, 11, 12, 12);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  let calls = 0;
  for (const wait of ['3', new Date(now + 3_000).toUTCString()]) {
    const before = calls;
    const transport = new Transport([primary, alternate], {
      projectionReads: true, fetch: async () => { calls++; return limited({ 'Retry-After': wait }); },
    });
    const failure = await transport.call('getMultipleAccounts', [[A]], primary).catch((e: unknown) => e);
    assert.ok(failure instanceof RateLimitedError);
    assert.equal(failure.code, 'RATE_LIMITED');
    assert.equal(failure.retryAt, now + 3_000);
    assert.equal(calls, before + 1);
  }
  t.mock.timers.tick(60_000);
  assert.equal(calls, 2);
});

test('a missing, invalid, zero or elapsed display wait preserves per-endpoint retries', async () => {
  for (const wait of [null, 'later', '2.5', '0', 'Thu, 01 Jan 1970 00:00:00 GMT']) {
    let calls = 0;
    const transport = new Transport([primary], {
      ...display, fetch: async (_, init) => ++calls === 3 ? ok(idOf(init)) :
        limited(wait === null ? {} : { 'retry-after': wait }),
    });
    assert.equal((await transport.call('getSlot', [])).value, '42');
    assert.equal(calls, 3);
  }
});

test('display failover tries independent endpoints and retains the longest explicit wait', async () => {
  for (const both of [false, true]) {
    const calls: string[] = [];
    const transport = new Transport([primary, alternate], {
      ...display, fetch: async (url, init) => {
        calls.push(String(url));
        if (url === primary) return limited({ 'retry-after': '60' });
        return both ? limited({ 'retry-after': '1' }) : ok(idOf(init));
      },
    });
    if (both) {
      const error = await transport.call('getSlot', []).catch((e: unknown) => e);
      assert.ok(error instanceof RateLimitedError);
      assert.equal(error.host, 'one.example');
      assert.equal(error.retryAfterMs, 60_000);
    } else {
      assert.deepEqual(await transport.call('getSlot', []), { endpoint: alternate, value: '42' });
    }
    assert.deepEqual(calls, [primary, alternate]);
  }
});

test('display verification still requires two agreeing legs and carries a pinned refusal', async () => {
  const third = 'https://three.example/';
  for (const endpoints of [[primary, alternate], [primary, alternate, third]]) {
    const { rpc, calls } = fixture(c => c.endpoint === primary ? limited({ 'retry-after': '3' }) :
      withContext([rawAccount()]), display, endpoints);
    if (endpoints.length === 2) {
      const failure = await rpc.readVerified([A]).catch((e: unknown) => e);
      assert.ok(failure instanceof EndpointUnavailableError);
      assert.equal(rateLimitOf(failure)?.retryAfterMs, 3_000);
      assert.deepEqual(calls.map(c => c.endpoint), [primary]);
    } else {
      const { read } = await rpc.readVerified([A]);
      assert.deepEqual(read.endpoints, [alternate, third]);
      assert.deepEqual(calls.map(c => c.endpoint), endpoints);
    }
  }
  const { rpc, calls } = fixture(c => c.endpoint === alternate ? limited({ 'retry-after': '4' }) :
    withContext([rawAccount()]), display, [primary, alternate, third]);
  const failure = await rpc.readVerified([A]).catch((e: unknown) => e);
  assert.equal(rateLimitOf(failure)?.retryAfterMs, 4_000);
  assert.deepEqual(calls.map(c => c.endpoint), [primary, alternate], 'never switch a selected pair');
});

test('one display refusal leaves default verification retries and fresh signing reads independent', async () => {
  const { rpc: reader, calls } = fixture(() => limited({ 'retry-after': '3' }), display);
  await assert.rejects(reader.readVerified([A]), EndpointUnavailableError);
  assert.equal(calls.length, 1);
  let tries = 0;
  const { rpc, calls: actual } = fixture(c => c.endpoint === primary && ++tries < 3 ?
    limited({ 'retry-after': '3' }) : withContext([rawAccount()]), { retries: 2 });
  await rpc.readVerified([A]);
  await rpc.readVerified([A]);
  assert.deepEqual(actual.map(c => c.endpoint), [primary, primary, primary, alternate, primary, alternate]);
});

test('cancellation during a limited display fetch prevents retries and fallback', async () => {
  const controller = new AbortController();
  const cause = new Error('cancelled');
  let calls = 0;
  const transport = new Transport([primary, alternate], {
    ...display, signal: controller.signal, fetch: async () => {
      calls++;
      controller.abort(cause);
      return limited({ 'retry-after': '60' });
    },
  });
  await assert.rejects(transport.call('getSlot', []), e => e === cause);
  assert.equal(calls, 1);
});
