// Diagnostic only: corpus generation and acceptance tests do not import this consumer.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { decode } from '@opensquadron/venue-percolator';

const start = performance.now();
const corpusPath = new URL('../../out/decode-percolator/ix.json', import.meta.url);
const ven04Path = new URL('../../out/decode-percolator/ven04.json', import.meta.url);
const corpusBytes = readFileSync(corpusPath);
const ven04Bytes = readFileSync(ven04Path);
const { cases } = JSON.parse(corpusBytes);
const { cases: ven04Cases } = JSON.parse(ven04Bytes);
const allCases = [...cases, ...ven04Cases];
const failures = [];
for (const c of allCases) {
  const actual = decode(c.input);
  try { assert.deepEqual(actual, c.expected); }
  catch { failures.push({ name: c.name, op: c.parameters?.op ?? c.op, expected: c.expected, actual }); }
}
const stable = failures.length === 0;
const sha = b => createHash('sha256').update(b).digest('hex');
const receipt = new URL('./proof/consumer-compatibility.json', import.meta.url);
writeFileSync(receipt, JSON.stringify({ instrument: '@opensquadron/venue-percolator.decode',
  corpusSha256: sha(corpusBytes), ven04Sha256: sha(ven04Bytes), total: allCases.length, matched: allCases.length - failures.length,
  failed: failures.length, knownGapsMatch: stable, failures }, null, 2) + '\n');
console.log(`${stable ? 'PASS' : 'FAIL'} consumer-audit matches=${allCases.length - failures.length}/${allCases.length} gaps=${failures.length} sha=${sha(readFileSync(receipt))} duration=${((performance.now() - start) / 1000).toFixed(3)}s receipt=${receipt.pathname}`);
process.exitCode = stable ? 0 : 1;
