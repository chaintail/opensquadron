// Diagnostic only: corpus generation and acceptance tests do not import this consumer.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { decode } from '@opensquadron/venue-percolator';

const start = performance.now();
const corpusPath = new URL('../../out/decode-percolator/ix.json', import.meta.url);
const corpusBytes = readFileSync(corpusPath);
const { cases } = JSON.parse(corpusBytes);
const failures = [];
for (const c of cases) {
  const actual = decode(c.input);
  try { assert.deepEqual(actual, c.expected); }
  catch { failures.push({ name: c.name, op: c.parameters.op, expected: c.expected, actual }); }
}
const known = ['close_to_other_recipient', 'matcher_open_short', 'matcher_open_long',
  'matcher_close_short', 'matcher_close_long', 'matcher_eth_precision'];
const measured = failures.map(f => f.name);
const stable = JSON.stringify(measured) === JSON.stringify(known);
const sha = b => createHash('sha256').update(b).digest('hex');
const receipt = new URL('./proof/consumer-compatibility.json', import.meta.url);
writeFileSync(receipt, JSON.stringify({ instrument: '@opensquadron/venue-percolator.decode',
  corpusSha256: sha(corpusBytes), total: cases.length, matched: cases.length - failures.length,
  failed: failures.length, knownGapsMatch: stable, failures }, null, 2) + '\n');
console.log(`${stable ? 'PASS' : 'FAIL'} consumer-audit matches=${cases.length - failures.length}/${cases.length} gaps=${failures.length} sha=${sha(readFileSync(receipt))} duration=${((performance.now() - start) / 1000).toFixed(3)}s receipt=${receipt.pathname}`);
process.exitCode = stable ? 0 : 1;
