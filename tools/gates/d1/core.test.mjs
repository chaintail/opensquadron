import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { median, summarise, chooseOrder, burstCeiling } from './core.mjs';

const expected = ['A', 'B'];
const run = (found, ms, error = null) => ({ found, ms, error });

test('median', () => {
  assert.equal(median([]), null);
  assert.equal(median([5, 1, 3]), 3);
  assert.equal(median([1, 2, 3, 10]), 3);
});

test('summarise classifies outcomes', () => {
  assert.equal(summarise([run(['A', 'B'], 10), run(['A', 'B'], 20)], expected).outcome, 'works');
  assert.equal(summarise([run(['A'], 10), run(['A', 'B'], 20)], expected).outcome, 'partial');
  const e = summarise([run([], 5, 'HTTP 403'), run([], 7, 'HTTP 403')], expected);
  assert.equal(e.outcome, 'error');
  assert.deepEqual(e.errors, ['HTTP 403']);
});

test('a run that found everything but errored is not complete', () => {
  assert.equal(summarise([run(['A', 'B'], 10, 'late failure')], expected).outcome, 'partial');
});

test('chooseOrder puts working methods first, then speed', () => {
  const s = {
    'signature-history': { outcome: 'works', medianMs: 900 },
    'member-offset': { outcome: 'works', medianMs: 300 },
  };
  assert.deepEqual(chooseOrder(s), ['member-offset', 'signature-history']);
  s['member-offset'] = { outcome: 'error', medianMs: 10 };
  assert.deepEqual(chooseOrder(s), ['signature-history', 'member-offset']);
});

test('burstCeiling', () => {
  assert.equal(burstCeiling([]), null);
  assert.equal(burstCeiling([{ size: 10, limited: 0, failed: 0 }, { size: 40, limited: 3, failed: 0 }]), 10);
});

test('the recorded result is accepted by the discovery reader', async () => {
  const file = new URL('../../../proof/gates/d1.json', import.meta.url);
  if (!existsSync(file)) return;
  const { discoveryPlan } = await import('@opensquadron/squads');
  const gate = JSON.parse(readFileSync(file, 'utf8'));
  const plan = discoveryPlan(gate);
  assert.equal(plan.source, gate.status === 'pass' ? 'gate' : 'default');
  for (const host of Object.keys(gate.endpoints ?? {})) discoveryPlan(gate, `https://${host}/`);
});
