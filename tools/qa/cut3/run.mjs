#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mutations } from './mutations.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const own = 'tools/qa/cut3', evidence = `${own}/evidence`;
mkdirSync(`${root}${evidence}`, { recursive: true });
const sha = value => createHash('sha256').update(value).digest('hex');
const fileSha = path => sha(readFileSync(`${root}${path}`));
const start = performance.now();
const receiptPath = `${evidence}/acceptance.json`;
const receipt = { task: 'QA-09c', status: 'FAIL', node: process.version, sourceHead: '',
  inputs: {}, runs: [], mutations: [], cleanup: { diskUnchanged: false, injectedProcessesFinished: false } };
const suite = ['security.test.ts', 'boundary.test.ts', 'cap.test.ts'].map(file => `${own}/${file}`);

function pinTree(directory) {
  for (const entry of readdirSync(`${root}${directory}`, { withFileTypes: true })) {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory() && !['proof', 'evidence', 'fixtures', 'support'].includes(entry.name)) pinTree(path);
    else if (entry.isFile() && /\.(ts|mjs|json)$/.test(path) && !path.endsWith('.test.ts')) receipt.inputs[path] = fileSha(path);
  }
}
function unchanged() {
  for (const [path, expected] of Object.entries(receipt.inputs)) assert.equal(fileSha(path), expected, `Input changed: ${path}`);
}
function run(id, mutation, restored = false) {
  const args = ['--test', '--test-reporter=tap'];
  if (mutation && !restored) args.push('--import', `./${own}/inject.mjs`);
  if (mutation) args.push('--test-name-pattern', `^${mutation.test.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
  args.push(...(mutation ? [`${own}/${mutation.file}`] : suite));
  const env = { ...process.env };
  delete env.QA09C_MUTATION;
  if (mutation && !restored) env.QA09C_MUTATION = mutation.id;
  const began = performance.now();
  const child = spawnSync(process.execPath, args, { cwd: root, env, encoding: 'utf8', timeout: 60000, maxBuffer: 4 * 1024 * 1024 });
  const output = `${child.stdout ?? ''}${child.stderr ?? ''}`;
  const log = `${evidence}/${id}.log`;
  writeFileSync(`${root}${log}`, output);
  const counts = Object.fromEntries([...output.matchAll(/^# (tests|pass|fail|cancelled|skipped|todo) (\d+)$/gm)]
    .map(match => [match[1], Number(match[2])]));
  const failures = [...output.matchAll(/^not ok \d+ - (.+)$/gm)].map(match => match[1]);
  const diagnostics = label => [...output.matchAll(new RegExp(`^(?:# )?${label} (.+)$`, 'gm'))].map(match => JSON.parse(match[1]));
  const record = { id, command: ['node', ...args], exit: child.status, signal: child.signal, error: child.error?.message,
    durationSeconds: (performance.now() - began) / 1000, counts, failures, log, sha256: sha(output),
    injections: diagnostics('QA09C_MUTATION'), observations: diagnostics('QA09C_OBSERVATION') };
  receipt.runs.push(record);
  assert.equal(fileSha(log), record.sha256, `Log hash mismatch: ${id}`);
  if (child.error) throw child.error;
  assert.equal(child.signal, null);
  for (const key of ['cancelled', 'skipped', 'todo']) assert.equal(counts[key], 0, `${id}: ${key}`);
  assert.equal(counts.tests, mutation ? 1 : 4, `${id}: test count`);
  if (mutation && !restored) {
    assert.equal(child.status, 1, `Mutation survived: ${id}`);
    assert.equal(counts.fail, 1);
    assert.equal(counts.pass, 0);
    assert.deepEqual(failures, [mutation.test], `Unexpected failing test: ${id}`);
    assert.match(output, /ERR_ASSERTION/);
    assert.ok(output.includes(mutation.assertion), `Wrong failure instrument: ${id}`);
    assert.ok(record.observations.some(mutation.witness), `Missing fault witness: ${id}`);
    assert.equal(record.injections.length, 1);
    const injection = record.injections[0];
    assert.equal(injection.id, mutation.id);
    assert.equal(injection.target, mutation.target);
    assert.equal(injection.replacements, 1);
    assert.equal(injection.originalSha256, fileSha(mutation.target));
    const expected = readFileSync(`${root}${mutation.target}`, 'utf8').replace(mutation.before, mutation.after);
    assert.equal(injection.transformedSha256, sha(expected));
    assert.notEqual(injection.originalSha256, injection.transformedSha256);
  } else {
    assert.equal(child.status, 0, `Clean control failed: ${id}; see ${log}`);
    assert.equal(counts.fail, 0);
    assert.equal(counts.pass, mutation ? 1 : 4);
    assert.equal(record.injections.length, 0);
  }
  return record;
}

try {
  assert.match(process.version, /^v24\./);
  assert.equal(mutations.length, 3, 'QA-09c requires exactly three mutations');
  assert.equal(new Set(mutations.map(item => item.id)).size, 3);
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
  assert.equal(head.status, 0);
  receipt.sourceHead = head.stdout.trim();
  // Scope pins to exercised source areas and immutable inputs, excluding old receipts.
  for (const area of ['packages/squads/src/config', 'packages/squads/src/read', 'packages/squads/src/write',
    'packages/policy/src', 'packages/agent/src/tools', 'packages/risk/src/exact', 'packages/risk/src/nav',
    'packages/risk/src/treasury', 'packages/testkit/src', own]) pinTree(area);
  for (const name of ['squads', 'policy', 'agent', 'risk', 'testkit', 'contracts']) {
    for (const path of [`packages/${name}/package.json`, `packages/${name}/src/index.ts`]) receipt.inputs[path] = fileSha(path);
  }
  for (const path of [...suite, 'package-lock.json', `${own}/tsconfig.json`,
    'packages/contracts/fixtures/agentic/policy.json', 'packages/contracts/fixtures/core/snapshot.json',
    'packages/testkit/fixtures/manifest.json', 'packages/testkit/fixtures/features.json',
    'packages/testkit/fixtures/snapshots/jupiter.json',
    'packages/testkit/fixtures/programs/SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf.so']) receipt.inputs[path] = fileSha(path);
  const baseline = run('baseline');
  assert.equal(baseline.observations.filter(row => row.caseId === 'policy-rule-boundary').length, 10);
  assert.equal(baseline.observations.filter(row => row.caseId === 'pool-impact-cap').length, 7);
  for (const mutation of mutations) {
    run(`${mutation.id}-red`, mutation);
    // Immediate frozen control after each red: no loader and no source rewrite.
    const restored = run(`${mutation.id}-restored`, mutation, true);
    assert.deepEqual(restored.observations, baseline.observations.filter(row => row.caseId === mutation.id));
    unchanged();
    receipt.mutations.push({ id: mutation.id, test: mutation.test, instrument: mutation.instrument, killed: true, restored: true });
  }
  const final = run('restored-final');
  assert.deepEqual(final.observations, baseline.observations);
  unchanged();
  receipt.cleanup = { diskUnchanged: true, injectedProcessesFinished: true };
  receipt.status = 'PASS';
} catch (error) {
  receipt.error = error instanceof Error ? error.message : String(error);
} finally {
  receipt.durationSeconds = (performance.now() - start) / 1000;
  const content = JSON.stringify(receipt, null, 2) + '\n';
  writeFileSync(`${root}${receiptPath}`, content);
  const hash = sha(content), match = fileSha(receiptPath) === hash;
  writeFileSync(`${root}${evidence}/acceptance.sha256`, `${hash}  acceptance.json\n`);
  const counts = { killed: receipt.mutations.length, expectedMutations: mutations.length,
    cleanTests: receipt.runs.filter(row => !row.id.endsWith('-red')).reduce((n, row) => n + (row.counts.pass ?? 0), 0) };
  console.log(`${receipt.status} counts=${JSON.stringify(counts)} sha=${hash} duration=${receipt.durationSeconds.toFixed(3)}s receipt=${receiptPath} hash=${match ? 'match' : 'mismatch'}${receipt.error ? ` error=${JSON.stringify(receipt.error)}` : ''}`);
  if (receipt.status !== 'PASS' || !match) process.exitCode = 1;
}
