import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { relative, resolve } from 'node:path';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const directory = resolve(root, 'packages/venues');
const manifest = resolve(directory, 'proof/evidence.json');
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const hash = async (path) => sha(await readFile(path));
const checks = ['acceptance', 'typecheck', 'browser', 'ownership', 'frozen', 'boundaries', 'secrets', 'guards', 'guards-control'];

async function filesIn(path) {
  const files = [];
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = resolve(path, entry.name);
    if (entry.isDirectory()) files.push(...await filesIn(child));
    else if (entry.isFile()) files.push(child);
  }
  return files.sort();
}

if (process.argv.includes('--write')) {
  const files = (await filesIn(directory)).filter((path) => !path.startsWith(resolve(directory, 'proof') + '/'));
  const outcomes = {};
  for (const name of checks) {
    const path = resolve(directory, `proof/${name}.json`);
    const receipt = JSON.parse(await readFile(path, 'utf8'));
    const log = resolve(root, receipt.log);
    if (await hash(log) !== receipt.sha256) throw new Error(`${name}: log hash mismatch`);
    const expected = name === 'guards' || name === 'guards-control' ? 1 : 0;
    if (receipt.exit_code !== expected) throw new Error(`${name}: unexpected exit ${receipt.exit_code}`);
    outcomes[name] = { exit_code: receipt.exit_code, counts: receipt.counts };
    files.push(path, log);
  }
  const pinned = {};
  for (const path of [...new Set(files)].sort()) pinned[relative(root, path)] = await hash(path);
  await writeFile(manifest, JSON.stringify({
    task: 'VEN-06', network_transactions: 0,
    scope: 'Offline fake-venue conformance and gate-controlled read-path status; no live trading claim',
    baseline_guard_failures: [
      'packages/market/src/coingecko/README.md',
      'packages/market/src/coingecko/index.ts',
      'packages/market/src/coingecko/smoke.ts',
    ],
    checks: outcomes, sha256: pinned,
  }, null, 2) + '\n');
}
const evidence = JSON.parse(await readFile(manifest, 'utf8'));
for (const [path, expected] of Object.entries(evidence.sha256)) {
  if (!path.startsWith('packages/venues/') || await hash(resolve(root, path)) !== expected) {
    throw new Error(`Evidence mismatch: ${path}`);
  }
}
console.log(`PASS files=${Object.keys(evidence.sha256).length} sha=${await hash(manifest)} hash=match`);
