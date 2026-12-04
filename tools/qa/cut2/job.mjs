#!/usr/bin/env node
// Bound execution output to one summary; keep the complete instrument in a hashed log.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const [id, command, ...args] = process.argv.slice(2);
if (!id || !/^[a-z0-9-]+$/.test(id) || !command) throw new Error('Usage: node job.mjs <job-id> <command> [args...]');
const root = fileURLToPath(new URL('../../../', import.meta.url));
const dir = new URL('./evidence/', import.meta.url);
mkdirSync(dir, { recursive: true });
const start = performance.now();
const result = spawnSync(command, args, { cwd: root, encoding: 'utf8', timeout: 300_000, maxBuffer: 8 * 1024 * 1024 });
const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
const sha = value => createHash('sha256').update(value).digest('hex');
const log = new URL(`${id}.log`, dir);
writeFileSync(log, output);
const match = sha(readFileSync(log)) === sha(output);
const counters = Object.fromEntries(['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo'].map(key => [key,
  [...output.matchAll(new RegExp(`^[#ℹ]\\s+${key} (\\d+)\\b`, 'gm'))].reduce((n, m) => n + Number(m[1]), 0)]));
const receipt = { command: [command, ...args], status: result.status === 0 && !result.error && match ? 'PASS' : 'FAIL',
  exitCode: result.status, signal: result.signal, error: result.error?.message, counters,
  log: `tools/qa/cut2/evidence/${id}.log`, logSha256: sha(output), hashMatch: match,
  durationSeconds: (performance.now() - start) / 1000 };
const receiptPath = new URL(`${id}.json`, dir);
const content = JSON.stringify(receipt, null, 2) + '\n';
writeFileSync(receiptPath, content);
const receiptMatch = sha(readFileSync(receiptPath)) === sha(content);
console.log(`${receipt.status === 'PASS' && receiptMatch ? 'PASS' : 'FAIL'} job=${id} counts=${JSON.stringify(counters)} sha256=${sha(content)} duration=${receipt.durationSeconds.toFixed(3)}s receipt=tools/qa/cut2/evidence/${id}.json hash=${match && receiptMatch ? 'match' : 'mismatch'}`);
if (receipt.status !== 'PASS' || !receiptMatch) process.exitCode = 1;
