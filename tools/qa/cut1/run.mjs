#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { mutations } from './mutations.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const own = 'tools/qa/cut1';
const evidence = `${own}/evidence`;
mkdirSync(resolve(root, evidence), { recursive: true });
const sha = value => createHash('sha256').update(value).digest('hex');
const fileSha = path => sha(readFileSync(resolve(root, path)));
const start = performance.now();
const receiptPath = `${evidence}/acceptance.json`;
const receipt = { task: 'QA-09a', status: 'FAIL', node: process.version,
  recordedAt: new Date().toISOString(), sourceHead: '', sourceInputs: {}, harnessInputs: {},
  runs: [], mutations: [], oracle: { comparisons: 0, drift: 'unchecked', fields: {} },
  cleanup: { diskUnchanged: false, injectedProcessesFinished: false } };
const baselineFiles = ['fraction.test.ts', 'risk.test.ts', 'security.test.ts'].map(name => `${own}/${name}`);

function pins(directory) {
  const result = {};
  for (const entry of readdirSync(resolve(root, directory), { withFileTypes: true })) {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory() && !['evidence', 'proof'].includes(entry.name)) Object.assign(result, pins(path));
    else if (entry.isFile() && /\.(ts|mjs)$/.test(path) && !path.endsWith('.test.ts')) result[path] = fileSha(path);
  }
  return result;
}
function unchanged(inputs) {
  for (const [path, expected] of Object.entries(inputs)) assert.equal(fileSha(path), expected, `Input changed: ${path}`);
}

function run(id, files, mutation) {
  const args = ['--test', '--test-reporter=tap'];
  if (mutation) args.push('--import', `./${own}/inject.mjs`);
  if (files.length === 1) {
    const name = (mutation ?? mutations.find(item => id.startsWith(item.id))).test;
    args.push('--test-name-pattern', `^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
  }
  args.push(...files);
  const env = { ...process.env };
  delete env.QA09_MUTATION;
  if (mutation) env.QA09_MUTATION = mutation.id;
  const began = performance.now();
  const result = spawnSync(process.execPath, args, { cwd: root, env, encoding: 'utf8', timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const log = `${evidence}/${id}.log`;
  writeFileSync(resolve(root, log), output);
  const records = [...output.matchAll(/^(not )?ok \d+ - (.+)$/gm)].map(match => ({ name: match[2], pass: !match[1] }));
  const counters = Object.fromEntries([...output.matchAll(/^# (tests|pass|fail|cancelled|skipped|todo) (\d+)$/gm)].map(match => [match[1], Number(match[2])]));
  const diagnostics = label => [...output.matchAll(new RegExp(`^(?:# )?${label} (.+)$`, 'gm'))].map(match => JSON.parse(match[1]));
  const record = { id, command: ['node', ...args], exitCode: result.status,
    signal: result.signal, error: result.error?.message, durationSeconds: (performance.now() - began) / 1000,
    log, sha256: sha(output), counters, failures: records.filter(item => !item.pass).map(item => item.name),
    injection: diagnostics('QA09_MUTATION'), oracle: diagnostics('QA09_ORACLE'), permissions: diagnostics('QA09_PERMISSIONS') };
  receipt.runs.push(record);
  assert.equal(fileSha(log), record.sha256, `Log hash: ${id}`);
  if (result.error) throw result.error;
  assert.equal(counters.cancelled, 0, `Cancelled tests: ${id}`);
  assert.equal(counters.skipped, 0, `Skipped tests: ${id}`);
  assert.equal(counters.todo, 0, `Unfinished tests: ${id}`);
  if (mutation) {
    assert.equal(result.status, 1, `Mutation did not turn red: ${id}`);
    assert.deepEqual(record.failures, [mutation.test], `Unexpected failing case: ${id}`);
    assert.equal(counters.tests, 1);
    assert.equal(counters.fail, 1);
    assert.equal(record.injection.length, 1, `Injection receipt missing or repeated: ${id}`);
    assert.equal(record.injection[0].id, mutation.id);
    assert.equal(record.injection[0].target, mutation.target);
    assert.equal(record.injection[0].replacements, 1);
    assert.notEqual(record.injection[0].originalSha256, record.injection[0].transformedSha256);
    assert.equal(record.injection[0].originalSha256, fileSha(mutation.target));
    if (mutation.id === 'agent-vote-bit') {
      assert.equal(record.permissions[0]?.mask, 3);
      assert.ok(record.permissions[0].observations.some(row => row.operation === 'approve' && row.ok && !row.unauthorized));
    }
  } else {
    assert.equal(result.status, 0, `Clean run failed: ${id}; see ${log}`);
    assert.equal(counters.fail, 0);
    assert.equal(counters.tests, files.length === 1 ? 1 : 10);
    assert.equal(record.injection.length, 0);
    if (files.length > 1 || id.startsWith('agent-vote-bit')) assert.equal(record.permissions[0]?.mask, 1);
  }
  return record;
}

try {
  assert.match(process.version, /^v24\./, 'Node 24 is required');
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
  assert.equal(head.status, 0);
  receipt.sourceHead = head.stdout.trim();
  // Pin only exercised code and its declared immutable inputs, never historical evidence trees.
  for (const area of ['packages/risk/src/exact', 'packages/risk/src/nav', 'packages/risk/src/hedge',
    'packages/txcheck/src', 'packages/decode/src/core', 'packages/testkit/src']) Object.assign(receipt.sourceInputs, pins(area));
  for (const name of ['risk', 'txcheck', 'decode', 'testkit']) {
    for (const path of [`packages/${name}/package.json`, `packages/${name}/src/index.ts`]) receipt.sourceInputs[path] = fileSha(path);
  }
  for (const path of ['package-lock.json', 'packages/testkit/fixtures/manifest.json', 'packages/testkit/fixtures/features.json',
    'packages/testkit/fixtures/snapshots/jupiter.json', `packages/testkit/fixtures/programs/SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf.so`]) receipt.sourceInputs[path] = fileSha(path);
  for (const entry of readdirSync(resolve(root, own))) {
    if (/\.(ts|mjs|json)$/.test(entry)) receipt.harnessInputs[`${own}/${entry}`] = fileSha(`${own}/${entry}`);
  }
  const baseline = run('baseline', baselineFiles);
  assert.equal(baseline.oracle.length, 5, 'Every oracle group must report comparisons');
  for (const group of baseline.oracle) {
    assert.equal(group.drift, '0');
    assert.ok(group.comparisons > 0);
    receipt.oracle.comparisons += group.comparisons;
    for (const [field, count] of Object.entries(group.fields)) receipt.oracle.fields[field] = (receipt.oracle.fields[field] ?? 0) + count;
  }
  receipt.oracle.drift = '0';
  for (const mutation of mutations) {
    run(`${mutation.id}-red`, [`${own}/security.test.ts`], mutation);
    // Fresh process with no loader is the frozen control, immediately after the red run.
    run(`${mutation.id}-restored`, [`${own}/security.test.ts`]);
    unchanged(receipt.sourceInputs);
    unchanged(receipt.harnessInputs);
    receipt.mutations.push({ id: mutation.id, test: mutation.test, instrument: mutation.instrument, killed: true, restored: true });
  }
  const final = run('restored-final', baselineFiles);
  assert.deepEqual(final.oracle, baseline.oracle, 'Restored oracle coverage differs');
  unchanged(receipt.sourceInputs);
  unchanged(receipt.harnessInputs);
  receipt.cleanup = { diskUnchanged: true, injectedProcessesFinished: true };
  receipt.status = 'PASS';
} catch (error) {
  receipt.error = error instanceof Error ? error.message : String(error);
} finally {
  receipt.durationSeconds = (performance.now() - start) / 1000;
  const content = JSON.stringify(receipt, null, 2) + '\n';
  writeFileSync(resolve(root, receiptPath), content);
  const hash = sha(content);
  const match = fileSha(receiptPath) === hash;
  writeFileSync(resolve(root, `${evidence}/acceptance.sha256`), `${hash}  acceptance.json\n`);
  const failures = receipt.runs.flatMap(run => run.failures.map(test => `${run.id}: ${test}`));
  const counts = { cleanTests: receipt.runs.filter(run => !run.id.endsWith('-red')).reduce((n, run) => n + (run.counters.pass ?? 0), 0),
    oracleComparisons: receipt.oracle.comparisons, drift: receipt.oracle.drift, killed: receipt.mutations.length, expectedMutations: mutations.length };
  console.log(`${receipt.status === 'PASS' && match ? 'PASS' : 'FAIL'} counts=${JSON.stringify(counts)} sha=${hash} duration=${receipt.durationSeconds.toFixed(3)}s receipt=${receiptPath} hash=${match ? 'match' : 'mismatch'}${receipt.status === 'FAIL' ? ` error=${JSON.stringify(receipt.error)} failingCases=${JSON.stringify(failures)}` : ''}`);
  if (receipt.status !== 'PASS' || !match) process.exitCode = 1;
}
