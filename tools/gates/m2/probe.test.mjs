import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CANDIDATES, HOSTS, redact, run, shapeOf } from './probe.mjs';

const KEY = 'test-secret-value';
function fake(log) {
  return async (url, init) => {
    const u = new URL(url);
    const header = Object.keys(init.headers).find((h) => h.startsWith('x-cg-'));
    log.push({ host: u.origin + u.pathname.split('/').slice(0, 3).join('/'), header, search: u.search });
    const demo = u.host === 'api.coingecko.com';
    if (demo) return new Response(JSON.stringify({ status: { error_code: 10010, error_message: `bad key ${KEY}` } }), { status: 401 });
    if (u.pathname.endsWith('/key')) return new Response(JSON.stringify({ plan: 'Analyst', rate_limit_request_per_minute: 500, current_total_monthly_calls: 10 }), { status: 200 });
    if (u.pathname.includes('/tokens/') && u.pathname.endsWith('/pools')) return new Response(JSON.stringify({ data: [{ attributes: { address: 'PoolAddr1111111111111111111111111111111111' } }] }), { status: 200 });
    return new Response(JSON.stringify({ data: {} }), { status: 200 });
  };
}

test('the pro plan sends the pro header to the pro host and the demo plan the demo header to the demo host', async () => {
  const log = [];
  const result = await run({ apiKey: KEY, fetcher: fake(log), sleep: async () => {}, now: (() => { let t = 0; return () => (t += 2000); })() });
  assert.equal(HOSTS.demo.header, 'x-cg-demo-api-key');
  assert.ok(log.filter((l) => l.host.includes('pro-api')).every((l) => l.header === 'x-cg-pro-api-key'));
  assert.ok(log.filter((l) => !l.host.includes('pro-api')).every((l) => l.header === 'x-cg-demo-api-key'));
  assert.equal(result.plans.demo.checks[0].status, 401);
  assert.equal(result.plans.demo.checks[0].error_code, 10010);
  assert.equal(result.plans.demo.key_accepted, false);
  assert.equal(result.plans.pro.reported.plan, 'Analyst');
  assert.equal(result.endpoints.length, new Set(CANDIDATES.map((c) => c.template ?? c.path.replace('{pool}', ''))).size);
  assert.equal(new Set(result.endpoints.map((e) => e.path)).size, result.endpoints.length);
  const detail = result.endpoints.find((e) => e.path === '/onchain/networks/solana/pools/{pool}');
  assert.ok(detail.samples[0].pool_address.startsWith('PoolAddr'));
});

test('the written result never contains the key or the key in a URL', async () => {
  const result = await run({ apiKey: KEY, fetcher: fake([]), sleep: async () => {}, now: (() => { let t = 0; return () => (t += 2000); })() });
  assert.ok(!JSON.stringify(result).includes(KEY));
});

test('redact and shapeOf', () => {
  assert.equal(redact(`a ${KEY} b`, KEY), 'a [redacted] b');
  assert.deepEqual(shapeOf({ data: [{ attributes: { a: 1 } }] }), { keys: ['data'], attributes: ['a'], rows: 1 });
});

test('requests are spaced at least 1.5 seconds apart', async () => {
  let t = 0;
  const stamps = [];
  const fetcher = async (url, init) => { stamps.push(t); return fake([])(url, init); };
  await run({ apiKey: KEY, fetcher, sleep: async (ms) => { t += ms; }, now: () => t });
  for (let i = 1; i < stamps.length; i++) assert.ok(stamps[i] - stamps[i - 1] >= 1500, `gap ${stamps[i] - stamps[i - 1]}`);
});
