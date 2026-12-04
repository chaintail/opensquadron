import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve, relative } from 'node:path';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const dir = fileURLToPath(new URL('./proof/', import.meta.url));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = path => hash(readFileSync(path));
const started = performance.now(), mismatches = [];
let checked = 0;
for (const mode of ['acceptance', 'typecheck', 'boundaries', 'ownership', 'text', 'secrets']) {
  const file = resolve(dir, `${mode}.json`), receipt = JSON.parse(readFileSync(file, 'utf8'));
  if (receipt.status !== (mode === 'text' ? 'FAIL' : 'PASS')) mismatches.push(`${mode}:status`);
  if (digest(file) !== readFileSync(resolve(dir, `${mode}.sha256`), 'utf8').split(' ')[0]) mismatches.push(`${mode}:receipt`);
  if (digest(resolve(dir, `${mode}.log`)) !== receipt.sha256) mismatches.push(`${mode}:log`);
  checked += 3;
  for (const [path, sha] of Object.entries(receipt.inputs)) {
    if (digest(resolve(root, path)) !== sha) mismatches.push(`${mode}:${path}`);
    checked++;
  }
}
// Keep the global text failure visible. Accept only these three proven unchanged baseline files.
const baseline = JSON.parse(readFileSync(resolve(dir, 'text-baseline.json'), 'utf8'));
if (baseline.status !== 'PASS' || baseline.files.length !== 3) mismatches.push('text:baseline');
const log = readFileSync(resolve(dir, 'text.log'), 'utf8');
const errors = log.split('\n').filter(line => line.startsWith('TEXT_')).sort();
const expected = baseline.files.map(f => `TEXT_FORBIDDEN_COPY ${f.path} contains prohibited product copy`).sort();
if (JSON.stringify(errors) !== JSON.stringify(expected)) mismatches.push('text:unexpected-failures');
for (const f of baseline.files) {
  if (f.sha256 !== f.headSha256 || digest(resolve(root, f.path)) !== f.sha256) mismatches.push(`text:changed:${f.path}`);
  checked++;
}
if (digest(resolve(dir, 'text-baseline.json')) !== readFileSync(resolve(dir, 'text-baseline.sha256'), 'utf8').split(' ')[0]) mismatches.push('text:baseline-receipt');
checked++;
const value = { status: mismatches.length ? 'FAIL' : 'PASS', match: !mismatches.length, checked, mismatches,
  knownRepositoryTextFailures: errors.length, seconds: Number(((performance.now() - started) / 1000).toFixed(3)) };
const file = resolve(dir, 'verified.json');
writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
writeFileSync(resolve(dir, 'verified.sha256'), `${digest(file)}  verified.json\n`);
console.log(`${value.status} receipts ${value.match ? 'match' : 'mismatch'} count=${checked} knownTextFailures=${errors.length} sha=${digest(file)} duration=${value.seconds}s receipt=${relative(root, file)}`);
process.exitCode = value.match ? 0 : 1;
