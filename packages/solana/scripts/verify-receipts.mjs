import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
const root = resolve(import.meta.dirname, '..');
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const start = Date.now();
let checked = 0;
const mismatches = [];
for (const name of ['acceptance', 'root-typecheck', 'smoke-rpc', 'browser-bundle']) {
  const file = resolve(root, 'proof', `${name}.json`);
  const receipt = JSON.parse(readFileSync(file, 'utf8'));
  if (!receipt.pass) mismatches.push(`${name}:failed`);
  const log = resolve(root, 'proof', `${name}.log`);
  if (digest(log) !== receipt.sha256) mismatches.push(`${name}:log`);
  checked++;
  for (const [path, sha] of Object.entries(receipt.sourceSha256)) {
    if (digest(resolve(root, path)) !== sha) mismatches.push(`${name}:${path}`);
    checked++;
  }
  for (const [path, sha] of Object.entries(receipt.outputSha256)) {
    if (digest(path) !== sha) mismatches.push(`${name}:output:${path}`);
    checked++;
  }
  for (const [path, sha] of Object.entries(receipt.dependencySha256)) {
    if (digest(resolve(root, path)) !== sha) mismatches.push(`${name}:dependency:${path}`);
    checked++;
  }
  if (digest(resolve(root, '../../package-lock.json')) !== receipt.packageLockSha256) mismatches.push(`${name}:lockfile`);
  checked++;
}
const summary = { match: mismatches.length === 0, checked, mismatches, durationMs: Date.now() - start };
const file = resolve(root, 'proof/verified.json');
writeFileSync(file, `${JSON.stringify(summary, null, 2)}\n`);
console.log(`${summary.match ? 'PASS' : 'FAIL'} receipts ${summary.match ? 'match' : 'mismatch'} checked=${checked} sha=${digest(file)} duration=${summary.durationMs}ms receipt=${file}`);
process.exitCode = summary.match ? 0 : 1;
