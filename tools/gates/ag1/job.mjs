import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

const [label, command, ...args] = process.argv.slice(2);
if (!label || !command) {
  console.error('Usage: node tools/gates/ag1/job.mjs <label> <command> [...args]');
  process.exit(1);
}
mkdirSync(resolve('tools/gates/ag1/receipts'), { recursive: true });
const started = performance.now();
const log = resolve(`tools/gates/ag1/receipts/${label}.log`);
const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
writeFileSync(log, `${result.stdout ?? ''}${result.stderr ?? ''}${result.error?.message ?? ''}`);
const sha = createHash('sha256').update(readFileSync(log)).digest('hex');
const receipt = {
  status: result.status === 0 ? 'PASS' : 'FAIL',
  command: [command, ...args],
  counts: { jobs: 1 },
  sha256: sha,
  durationMs: Math.round(performance.now() - started),
  log,
};
writeFileSync(`${log}.json`, JSON.stringify(receipt, null, 2) + '\n');
console.log(`${receipt.status} count=1 sha=${sha} duration=${receipt.durationMs}ms receipt=${log}.json`);
process.exitCode = result.status === 0 ? 0 : 1;
