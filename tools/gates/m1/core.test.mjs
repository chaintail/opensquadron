import test from 'node:test';
import assert from 'node:assert/strict';
import { applyFollowup, buildProof, createBudget, creditCount, endpointsFrom, planFrom, shapeOf } from './core.mjs';

const keyInfo = { data: { plan: { credit_limit_monthly: 15000, credit_limit_monthly_reset: 'In 5 days', credit_limit_monthly_reset_timestamp: '2027-01-01T00:00:00.000Z', rate_limit_minute: 50 }, usage: { current_month: { credits_used: 10, credits_left: 14990 } } } };
const call = (path, status, credits, subject = 'SOL') => ({ path, method: 'GET', subject, status, credits, latencyMs: 5 });

test('credit count and plan facts come only from provider fields', () => {
  assert.equal(creditCount({ status: { credit_count: 2 } }), 2);
  assert.equal(creditCount({ status: {} }), null);
  const plan = planFrom(keyInfo);
  assert.equal(plan.creditLimitMonthly, 15000);
  assert.equal(plan.rateLimitMinute, 50);
  assert.deepEqual(plan.planExpiryFields, {});
  assert.equal(plan.usage.monthCreditsLeft, 14990);
});

test('proof has the shape the CoinMarketCap adapter reads and omits a guessed expiry', () => {
  const calls = [
    call('/v1/key/info', 200, 0),
    call('/v2/cryptocurrency/quotes/latest', 200, 1),
    call('/v1/global-metrics/quotes/latest', 200, 1),
    call('/v4/dex/spot-pairs/latest', 403, 0),
    call('/v4/dex/spot-pairs/latest', 200, 1, 'USDC'),
  ];
  const doc = buildProof({ readAt: '2026-12-04T00:00:00Z', start: keyInfo, end: keyInfo, calls });
  assert.equal(doc.gate, 'G-M1');
  assert.equal(doc.status, 'PASS');
  assert.equal('expiresAt' in doc, false);
  const spot = doc.endpoints.find(e => e.path === '/v4/dex/spot-pairs/latest');
  assert.equal(spot.status, 403);
  assert.equal(spot.served, true);
  assert.ok(doc.endpoints.every(e => typeof e.path === 'string' && Number.isInteger(e.status)));
  assert.equal(new Set(doc.endpoints.map(e => e.path)).size, doc.endpoints.length);
  assert.equal(JSON.stringify(doc).includes('X-CMC'), false);
});

test('without quotes and global metrics the gate fails', () => {
  const doc = buildProof({ readAt: 'x', start: keyInfo, end: keyInfo, calls: [call('/v2/cryptocurrency/quotes/latest', 403, 0)] });
  assert.equal(doc.status, 'FAIL');
});

test('an expiry reported by the provider is carried through', () => {
  const doc = buildProof({ readAt: 'x', start: keyInfo, end: keyInfo, calls: [], planExpiresAt: '2026-12-25T00:00:00Z' });
  assert.equal(doc.expiresAt, '2026-12-25T00:00:00Z');
});

test('budget spaces calls and stops at the cap', async () => {
  let t = 0;
  const slept = [];
  const b = createBudget({ max: 2, gapMs: 1500, now: () => t, sleep: async ms => { slept.push(ms); t += ms; } });
  await b.take(); await b.take();
  assert.deepEqual(slept, [1500]);
  await assert.rejects(b.take(), /budget/);
  assert.equal(b.used, 2);
});

test('shape lists field names of the first record', () => {
  assert.deepEqual(shapeOf({ data: [{ b: 1, a: 2 }] }), { at: '[0]', fields: ['a', 'b'] });
  assert.deepEqual(endpointsFrom([]).length, 0);
});

test('a follow-up replaces a parameter-error status and keeps the first attempt', () => {
  const first = buildProof({ readAt: 'x', start: keyInfo, end: keyInfo, calls: [call('/v2/cryptocurrency/quotes/latest', 200, 1), call('/v1/global-metrics/quotes/latest', 200, 1), { ...call('/v4/dex/spot-pairs/latest', 400, 0), error: 'Please provide either a dex id or dex slug.' }] });
  assert.equal(first.endpoints.find(e => e.path === '/v4/dex/spot-pairs/latest').status, 400);
  const next = applyFollowup(first, [call('/v4/dex/spot-pairs/latest', 200, 1), call('/v1/key/info', 200, 0)], keyInfo);
  const spot = next.endpoints.find(e => e.path === '/v4/dex/spot-pairs/latest');
  assert.equal(spot.status, 200);
  assert.deepEqual(spot.subjects.map(s => s.attempt), [1, 2]);
  assert.ok(next.servedPaths.includes('/v4/dex/spot-pairs/latest'));
  assert.equal(next.calls.total, first.calls.total + 2);
  assert.equal(first.endpoints.find(e => e.path === '/v4/dex/spot-pairs/latest').status, 400);
});
