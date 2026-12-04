/** Run from the repository root. Each child job is captured; only one summary is printed. */
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, readdir } from 'node:fs/promises';
import { resolve, relative } from 'node:path';
const root = resolve(import.meta.dirname, '../../../..');
const evidence = resolve(import.meta.dirname, 'evidence');
const sha = b => createHash('sha256').update(b).digest('hex');
const start = performance.now();
await mkdir(evidence, { recursive: true });
async function files(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === 'evidence') continue;
    const path = resolve(dir, entry.name);
    if (entry.isDirectory()) out.push(...await files(path)); else if (entry.isFile()) out.push(path);
  }
  return out;
}
const paths = [...await files(import.meta.dirname), ...await files(resolve(root, 'packages/venue-percolator/vendor')),
  ...['packages/venue-percolator/src/pins.ts', 'packages/venue-percolator/src/index.ts', 'packages/venue-percolator/package.json',
    'packages/venue-percolator/tsconfig.json', 'tsconfig.base.json', 'package-lock.json', '.nvmrc',
    'packages/risk/src/exact/index.ts', 'packages/risk/src/index.ts', 'packages/contracts/src/core/venues.ts',
    'packages/contracts/src/core/rpc.ts', 'packages/contracts/src/core/base.ts'].map(p => resolve(root, p))].sort();
const sources = Object.fromEntries(await Promise.all(paths.map(async p => [relative(root, p), sha(await readFile(p))])));
async function run(name, command) {
  const began = performance.now(), chunks = [];
  const child = spawn(command[0], command.slice(1), { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', b => chunks.push(b)); child.stderr.on('data', b => chunks.push(b));
  let error;
  child.on('error', e => { error = String(e); });
  const code = await new Promise(r => child.on('close', c => r(c ?? 1)));
  if (error) chunks.push(Buffer.from(error));
  const bytes = Buffer.from(Buffer.concat(chunks).toString().trimEnd() + '\n'), path = resolve(evidence, name + '.log');
  await writeFile(path, bytes);
  const counts = Object.fromEntries([...bytes.toString().matchAll(/(?:# |ℹ )(tests|pass|fail) (\d+)/g)].map(m => [m[1], Number(m[2])]));
  return { name, command: command.join(' '), exitCode: code, counts, seconds: (performance.now() - began) / 1000, log: relative(root, path), sha256: sha(bytes) };
}
const checks = await Promise.all([
  run('workspace-tests', ['npm', '-w', '@opensquadron/venue-percolator', 'test']),
  run('root-typecheck', ['npm', 'run', 'typecheck']),
  run('browser-bundle', ['node_modules/.bin/esbuild', 'packages/venue-percolator/src/index.ts', '--bundle', '--platform=browser', '--outfile=/tmp/ven03-browser.js']),
]);
for (const gate of ['check-ownership', 'check-frozen', 'check-boundaries', 'text-gate', 'secret-scan']) checks.push(await run(gate, ['node', 'scripts/guards/' + gate, '--task', 'VEN-03']));
checks.push(await run('task-copy', ['node', 'packages/venue-percolator/src/read/check-copy.mjs']));
const baseline = execFileSync('git', ['merge-base', 'HEAD', 'main'], { cwd: root, encoding: 'utf8' }).trim();
const baselineText = await run('baseline-text-gate', ['node', 'scripts/guards/text-gate', '--head', baseline, '--task', 'VEN-03']);
const findings = async c => (await readFile(resolve(root, c.log), 'utf8')).split('\n').filter(l => l.startsWith('TEXT_')).sort();
const repositoryText = checks.find(c => c.name === 'text-gate');
const sameBaseline = repositoryText.exitCode !== 0 && baselineText.exitCode === repositoryText.exitCode
  && JSON.stringify(await findings(repositoryText)) === JSON.stringify(await findings(baselineText));
const changed = [];
for (const [path, digest] of Object.entries(sources)) if (sha(await readFile(resolve(root, path))) !== digest) changed.push(path);
const livePath = resolve(evidence, 'live.json'), live = await readFile(livePath);
const inputs = await readFile(resolve(root, 'packages/venue-percolator/src/read/fixtures/mainnet.json'));
const result = { outcome: checks.every(c => c.exitCode === 0 || (c.name === 'text-gate' && sameBaseline)) && changed.length === 0 ? 'PASS' : 'FAIL',
  scope: 'VEN-03 acceptance; unchanged repository text-gate failures remain reported separately',
  checks, baselineTextGate: { ...baselineText, commit: baseline, sameFindings: sameBaseline }, repositoryTextGate: repositoryText.exitCode === 0 ? 'PASS' : 'FAIL', sources, changedDuringChecks: changed, liveEvidence: { path: relative(root, livePath), sha256: sha(live) },
  accountRecording: { path: 'packages/venue-percolator/src/read/fixtures/mainnet.json', sha256: sha(inputs), origin: 'P0 harness cache/snapshots/percolator.json', slot: 477370937 },
  seconds: (performance.now() - start) / 1000 };
const bytes = JSON.stringify(result, null, 2) + '\n', receipt = resolve(evidence, 'acceptance.json');
await writeFile(receipt, bytes);
console.log(`${result.outcome} tests=${checks[0].counts.pass ?? 0}/${checks[0].counts.tests ?? 0} checks=${checks.filter(c => c.exitCode === 0).length}/${checks.length} repositoryText=${result.repositoryTextGate}${sameBaseline ? '(unchanged-baseline)' : ''} sha=${sha(bytes)} duration=${result.seconds.toFixed(2)}s receipt=${relative(root, receipt)}`);
process.exitCode = result.outcome === 'PASS' ? 0 : 1;
