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
