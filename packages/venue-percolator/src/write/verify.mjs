// Offline receipt wrapper: jobs write logs, and only one summary reaches stdout.
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const own = resolve(root, 'packages/venue-percolator/src/write');
const output = resolve(own, 'proof');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
await mkdir(output, { recursive: true });
const start = performance.now();
async function run(name, command, args) {
  const started = performance.now(), path = resolve(output, `${name}.log`), log = createWriteStream(path);
  const exit = await new Promise((done, reject) => {
    const child = spawn(command, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false });
    child.on('error', reject);
    child.on('close', code => log.end(() => done(code)));
  });
  const data = await readFile(path), text = data.toString('utf8').replace(/\x1b\[[0-9;]*m/g, '');
  const counts = {};
  for (const [, key, value] of text.matchAll(/(?:#|ℹ) (tests|pass|fail) (\d+)/g)) counts[key] = Number(value);
  const measurements = [];
  for (const line of text.split('\n')) {
    const marker = /VEN04_(PROOF|BILATERAL) (\{.*\})/.exec(line);
    if (marker) measurements.push({ name: marker[1], ...JSON.parse(marker[2]) });
  }
  return { command: [command, ...args], exit, durationSec: (performance.now() - started) / 1000,
    counts, log: relative(root, path), sha256: sha(data), measurements };
}
const jobs = await Promise.all([
  run('acceptance', 'npm', ['-w', '@opensquadron/venue-percolator', 'test']),
  run('typecheck', 'npm', ['run', 'typecheck']),
  run('ownership', 'node', ['scripts/guards/check-ownership', '--task', 'VEN-04']),
  run('boundaries', 'node', ['scripts/guards/check-boundaries']),
  run('frozen', 'node', ['scripts/guards/check-frozen']),
]);
const inputs = {};
for (const entry of await readdir(own, { withFileTypes: true })) {
  if (entry.isFile()) {
    const path = resolve(own, entry.name);
    inputs[relative(root, path)] = sha(await readFile(path));
  }
}
for (const path of [
  'package-lock.json', 'tsconfig.base.json', 'packages/venue-percolator/package.json', 'packages/venue-percolator/tsconfig.json',
  'packages/testkit/fixtures/manifest.json', 'packages/risk/src/exact/index.ts',
]) inputs[path] = sha(await readFile(resolve(root, path)));
let matches = true;
for (const [path, hash] of Object.entries(inputs)) matches &&= sha(await readFile(resolve(root, path))) === hash;
for (const job of jobs) matches &&= sha(await readFile(resolve(root, job.log))) === job.sha256;
const passed = jobs.every(job => job.exit === 0) && matches;
const evidence = {
  task: 'VEN-04', verdict: passed ? 'PASS' : 'FAIL',
  baselineCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
  instrument: 'LiteSVM 1.6.3 with pinned mainnet program binaries and account snapshot; offline metadata fixtures for status',
  networkTransactions: 0, hashVerification: matches ? 'match' : 'mismatch',
  inputs, jobs, durationSec: (performance.now() - start) / 1000,
};
const path = resolve(output, 'evidence.json'), bytes = Buffer.from(JSON.stringify(evidence, null, 2) + '\n');
await writeFile(path, bytes);
const receiptMatches = sha(await readFile(path)) === sha(bytes);
console.log(`${passed && receiptMatches ? 'PASS' : 'FAIL'} jobs=${jobs.filter(job => job.exit === 0).length}/${jobs.length} tests=${jobs[0].counts.pass ?? '?'} failed=${jobs[0].counts.fail ?? '?'} hashes=${matches && receiptMatches ? 'match' : 'mismatch'} sha=${sha(bytes)} duration=${evidence.durationSec.toFixed(2)}s receipt=${relative(root, path)}`);
process.exitCode = passed && receiptMatches ? 0 : 1;
