import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
const started = Date.now();
const packageRoot = resolve(import.meta.dirname, '..');
const repoRoot = resolve(packageRoot, '../..');
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const read = name => JSON.parse(readFileSync(resolve(import.meta.dirname, `${name}.json`), 'utf8'));
const mismatches = [];
let checked = 0;
function compare(file, expected) {
  checked++;
  try { if (digest(file) !== expected) mismatches.push(file); }
  catch { mismatches.push(file); }
}
const inventory = read('fix-rpc-inventory');
for (const [path, sha] of Object.entries(inventory.files)) compare(resolve(repoRoot, path), sha);
for (const [path, sha] of Object.entries(inventory.externalOutputs)) compare(path, sha);
for (const name of ['fix-rpc-tests', 'fix-rpc-typecheck', 'fix-rpc-browser', 'fix-rpc-offline', 'fix-rpc-final-guards']) {
  const receipt = read(name);
  if (!receipt.pass || receipt.exitCode !== 0) mismatches.push(`${name}:status`);
  compare(resolve(import.meta.dirname, `${name}.log`), receipt.sha256);
  for (const [path, sha] of Object.entries(receipt.sourceSha256)) compare(resolve(packageRoot, path), sha);
  for (const [path, sha] of Object.entries(receipt.dependencySha256)) compare(resolve(packageRoot, path), sha);
  compare(resolve(repoRoot, 'package-lock.json'), receipt.packageLockSha256);
}
for (const [name, expected] of [['fix-rpc-install', 0], ['fix-rpc-before', 1], ['fix-rpc-control', 0]]) {
  const receipt = read(name);
  if (receipt.exitCode !== expected) mismatches.push(`${name}:status`);
  compare(resolve(import.meta.dirname, `${name}.log`), receipt.sha256);
}
const details = read('fix-rpc-offline-details');
if (details.status !== 'PASS' || details.skipped.length || details.checks.some(check => check.status !== 'PASS')) mismatches.push('offline-details:status');
const record = { match: !mismatches.length, checked, mismatches, packageTests: read('fix-rpc-tests').tests,
  offlineChecks: inventory.offlineChecks, offlineSkipped: inventory.offlineSkipped, durationMs: Date.now() - started };
const output = resolve(import.meta.dirname, 'fix-rpc-verified.json');
writeFileSync(output, JSON.stringify(record, null, 2) + '\n');
console.log(`${record.match ? 'PASS' : 'FAIL'} hashes=${record.match ? 'match' : 'mismatch'} counts=${checked} sha=${digest(output)} duration=${record.durationMs}ms receipt=${output}`);
process.exitCode = record.match ? 0 : 1;
