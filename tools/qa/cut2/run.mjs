#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { mutations } from './mutations.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const own = 'tools/qa/cut2';
const evidence = `${own}/evidence`;
const receiptPath = `${evidence}/acceptance.json`;
mkdirSync(resolve(root, evidence), { recursive: true });
const sha = value => createHash('sha256').update(value).digest('hex');
const fileSha = path => sha(readFileSync(resolve(root, path)));
const start = performance.now();
const receipt = { task: 'QA-09b', status: 'FAIL', node: process.version, sourceHead: '',
  sourceInputs: {}, harnessInputs: {}, runs: [], mutations: [],
  cleanup: { diskUnchanged: false, injectedProcessesFinished: false } };

function pins(directory) {
  const result = {};
  for (const entry of readdirSync(resolve(root, directory), { withFileTypes: true })) {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory() && !['evidence', 'fixtures'].includes(entry.name)) Object.assign(result, pins(path));
    else if (entry.isFile() && /\.(ts|mjs|json)$/.test(path) && !path.endsWith('.test.ts')) result[path] = fileSha(path);
  }
  return result;
}

function unchanged(inputs) {
  for (const [path, expected] of Object.entries(inputs)) assert.equal(fileSha(path), expected, `Input changed: ${path}`);
}

function run(id, mutation) {
  const args = ['--test', '--test-reporter=tap'];
  if (mutation) args.push('--import', `./${own}/inject.mjs`);
  args.push(`${own}/market.test.ts`);
  const env = { ...process.env };
  delete env.QA09B_MUTATION;
  if (mutation) env.QA09B_MUTATION = mutation.id;
  const began = performance.now();
  const result = spawnSync(process.execPath, args, { cwd: root, env, encoding: 'utf8', timeout: 60_000, maxBuffer: 2 * 1024 * 1024 });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const log = `${evidence}/${id}.log`;
  writeFileSync(resolve(root, log), output);
  const counters = Object.fromEntries([...output.matchAll(/^# (tests|pass|fail|cancelled|skipped|todo) (\d+)$/gm)]
    .map(match => [match[1], Number(match[2])]));
  const failures = [...output.matchAll(/^not ok \d+ - (.+)$/gm)].map(match => match[1]);
  const injection = [...output.matchAll(/^(?:# )?QA09B_MUTATION (.+)$/gm)].map(match => JSON.parse(match[1]));
  const record = { id, command: ['node', ...args], exitCode: result.status, signal: result.signal,
    error: result.error?.message, durationSeconds: (performance.now() - began) / 1000,
    log, sha256: sha(output), counters, failures, injection };
  receipt.runs.push(record);
  assert.equal(fileSha(log), record.sha256, `Log hash: ${id}`);
  if (result.error) throw result.error;
  assert.equal(result.signal, null, `Signal: ${id}`);
  assert.equal(counters.tests, 3, `Expected the frozen three-test driver: ${id}`);
  for (const counter of ['cancelled', 'skipped', 'todo']) assert.equal(counters[counter], 0, `${counter}: ${id}`);
  if (mutation) {
    assert.equal(result.status, 1, `Mutation survived: ${id}`);
    assert.equal(counters.fail, 1, `One intended failure: ${id}`);
    assert.equal(counters.pass, 2, `Unrelated tests must remain green: ${id}`);
    assert.deepEqual(failures, [mutation.test], `Unexpected failing case: ${id}`);
    assert.match(output, /code: 'ERR_ASSERTION'/, `Expected an assertion failure: ${id}`);
    assert.equal(injection.length, 1, `Injection receipt count: ${id}`);
    assert.equal(injection[0].id, mutation.id);
    assert.equal(injection[0].target, mutation.target);
    assert.equal(injection[0].replacements, 1);
    assert.equal(injection[0].originalSha256, fileSha(mutation.target));
    assert.notEqual(injection[0].originalSha256, injection[0].transformedSha256);
  } else {
    assert.equal(result.status, 0, `Clean control failed: ${id}; see ${log}`);
    assert.equal(counters.fail, 0);
    assert.equal(counters.pass, 3);
    assert.deepEqual(failures, []);
    assert.deepEqual(injection, []);
  }
  return record;
}

try {
  assert.match(process.version, /^v24\./, 'Node 24 is required');
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
  assert.equal(head.status, 0);
  receipt.sourceHead = head.stdout.trim();
  for (const area of ['packages/intel/src', 'packages/market/src', 'packages/contracts/src']) {
    Object.assign(receipt.sourceInputs, pins(area));
  }
  for (const path of ['package-lock.json', 'packages/contracts/package.json', 'packages/intel/package.json', 'packages/market/package.json']) {
    receipt.sourceInputs[path] = fileSha(path);
  }
  for (const entry of readdirSync(resolve(root, own))) {
    if (/\.(ts|mjs|json)$/.test(entry)) receipt.harnessInputs[`${own}/${entry}`] = fileSha(`${own}/${entry}`);
  }
  run('baseline');
  for (const mutation of mutations) {
    const red = run(`${mutation.id}-red`, mutation);
    // Diagnose the named fault, then immediately run the unchanged binary/driver without the hook.
    receipt.mutations.push({ id: mutation.id, test: mutation.test, cause: mutation.cause,
      instrument: mutation.instrument, failure: red.failures[0], killed: true, restored: false });
    run(`${mutation.id}-restored`);
    unchanged(receipt.sourceInputs);
    unchanged(receipt.harnessInputs);
    receipt.mutations.at(-1).restored = true;
  }
  run('restored-final');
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
  const match = fileSha(receiptPath) === hash && receipt.runs.every(run => fileSha(run.log) === run.sha256);
  writeFileSync(resolve(root, `${evidence}/acceptance.sha256`), `${hash}  acceptance.json\n`);
  const counts = { killed: receipt.mutations.filter(m => m.killed).length,
    restored: receipt.mutations.filter(m => m.restored).length, expectedMutations: mutations.length,
    cleanTests: receipt.runs.filter(r => !r.id.endsWith('-red')).reduce((n, r) => n + (r.counters.pass ?? 0), 0) };
  console.log(`${receipt.status === 'PASS' && match ? 'PASS' : 'FAIL'} counts=${JSON.stringify(counts)} sha256=${hash} duration=${receipt.durationSeconds.toFixed(3)}s receipt=${receiptPath} hash=${match ? 'match' : 'mismatch'}${receipt.error ? ` error=${JSON.stringify(receipt.error)}` : ''}`);
  if (receipt.status !== 'PASS' || !match) process.exitCode = 1;
}
