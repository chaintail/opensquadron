#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const evidence = 'tools/qa/cut3/evidence';
const sha = data => createHash('sha256').update(data).digest('hex');
const read = path => readFileSync(`${root}${path}`);
const receipt = JSON.parse(read(`${evidence}/acceptance.json`));
assert.equal(receipt.status, 'PASS');
assert.equal(receipt.mutations.length, 3);
assert.ok(receipt.mutations.every(row => row.killed && row.restored));
assert.equal(receipt.cleanup.diskUnchanged, true);
assert.equal(receipt.cleanup.injectedProcessesFinished, true);
const expected = read(`${evidence}/acceptance.sha256`).toString().split(/\s+/)[0];
assert.equal(sha(read(`${evidence}/acceptance.json`)), expected);
let checked = 1;
for (const [path, hash] of Object.entries(receipt.inputs)) { assert.equal(sha(read(path)), hash, path); checked++; }
for (const row of receipt.runs) { assert.equal(sha(read(row.log)), row.sha256, row.log); checked++; }
for (const name of ['npm-ci', 'workspace-tests', 'typecheck', 'qa-typecheck']) {
  const row = JSON.parse(read(`${evidence}/${name}.json`));
  assert.equal(row.exit_code, 0, name);
  assert.equal(sha(read(row.log)), row.sha256, row.log);
  checked++;
}
console.log(`match: ${checked} input, log and acceptance hashes; 3/3 mutations killed and restored`);
