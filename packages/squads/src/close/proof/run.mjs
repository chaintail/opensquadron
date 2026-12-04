// Keep job output on disk and print one summary. Run from the repository root.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, openSync, closeSync } from 'node:fs';
import { resolve } from 'node:path';

const [label, command, ...args] = process.argv.slice(2);
if (!label || !/^[a-z0-9-]+$/.test(label) || !command) throw new Error('Usage: run.mjs label command [args]');
const directory = resolve('packages/squads/src/close/proof');
mkdirSync(directory, { recursive: true });
const log = `${directory}/${label}.log`, receipt = `${directory}/${label}.json`;
const fd = openSync(log, 'w');
const start = performance.now();
const result = spawnSync(command, args, { stdio: ['ignore', fd, fd] });
closeSync(fd);
const raw = readFileSync(log);
const content = raw.toString().replace(/\n+$/, '\n');
writeFileSync(log, content);
const bytes = readFileSync(log);
const count = name => Number(new RegExp(`^(?:#|ℹ) ${name} (\\d+)$`, 'm').exec(content)?.[1] ?? 0);
const summary = { status: result.status === 0 ? 'PASS' : 'FAIL', command: [command, ...args], exit: result.status,
  tests: count('tests'), pass: count('pass'), fail: count('fail'), durationMs: Math.round(performance.now() - start),
  log, logSha256: createHash('sha256').update(bytes).digest('hex'),
  rawLogSha256: createHash('sha256').update(raw).digest('hex'), error: result.error?.message };
writeFileSync(receipt, `${JSON.stringify(summary, null, 2)}\n`);
const sha = createHash('sha256').update(readFileSync(receipt)).digest('hex');
console.log(`${summary.status} ${label} tests=${summary.tests} pass=${summary.pass} fail=${summary.fail} sha=${sha} duration=${summary.durationMs}ms receipt=${receipt}`);
process.exitCode = result.status === 0 ? 0 : 1;
