import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
const start = performance.now(), root = resolve(import.meta.dirname, '../../../..');
const sha = b => createHash('sha256').update(b).digest('hex');
const receiptPath = resolve(import.meta.dirname, 'evidence/acceptance.json');
const receiptBytes = await readFile(receiptPath), receipt = JSON.parse(receiptBytes);
const entries = [...Object.entries(receipt.sources), ...receipt.checks.map(c => [c.log, c.sha256]), [receipt.liveEvidence.path, receipt.liveEvidence.sha256], [receipt.baselineTextGate.log, receipt.baselineTextGate.sha256]];
const mismatches = [];
for (const [path, expected] of entries) {
  try { if (sha(await readFile(resolve(root, path))) !== expected) mismatches.push(path); }
  catch { mismatches.push(path); }
}
const result = { outcome: mismatches.length === 0 ? 'PASS' : 'FAIL', files: entries.length, mismatches, acceptanceSha256: sha(receiptBytes) };
const bytes = JSON.stringify(result, null, 2) + '\n', output = resolve(import.meta.dirname, 'evidence/verified.json');
await writeFile(output, bytes);
console.log(`${result.outcome} matches=${entries.length - mismatches.length}/${entries.length} sha=${sha(bytes)} duration=${((performance.now() - start) / 1000).toFixed(2)}s receipt=${output}`);
process.exitCode = mismatches.length ? 1 : 0;
