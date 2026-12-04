import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '@opensquadron/policy';
import type { PolicyInputs } from '@opensquadron/policy';
import { observation, policy, snapshot } from './fixtures.ts';

test('policy rule boundary: exact runway floor passes and any deficit breaches', () => {
  // Integer-scaled oracle; no production arithmetic or binary float for money.
  const scale = 10n ** 18n;
  let cases = 0;
  for (const monthly of [100n, 9007199254740993n]) {
    for (const delta of [0n, -1n, 1n, -scale, scale]) {
      const numerator = monthly * 6n * scale + delta;
      const reserves = `${numerator / scale}.${(numerator % scale).toString().padStart(18, '0')}`;
      const risk: PolicyInputs['risk'] = { liquidReservesUsd: reserves, concentration: [], exposure: [], leverage: '0' };
      const rows = evaluate(policy({ monthlySpendUsd: String(monthly) }), { snapshot: snapshot(), risk });
      const runway = rows.find(row => row.rule === 'runway');
      assert.ok(runway);
      const expected = numerator < monthly * 6n * scale ? 'breach' : 'pass';
      observation('policy-rule-boundary', { reserves, monthly: String(monthly), expected, actual: runway.state });
      assert.equal(runway.state, expected, 'QA09C_BOUNDARY: runway floor must compare the exact ratio inclusively');
      assert.equal(runway.limit, '6');
      assert.equal(runway.onChain, false);
      if (delta === 0n) assert.equal(runway.current, '6');
      cases++;
    }
  }
  assert.equal(cases, 10);
});
