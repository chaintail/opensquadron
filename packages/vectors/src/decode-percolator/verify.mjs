import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const root = new URL('../../../../', import.meta.url);
const proof = new URL('./proof/', import.meta.url);
mkdirSync(proof, { recursive: true });
const name = process.argv[2];
const checks = {
  control: ['node', ['packages/vectors/src/decode-jupiter/generate.ts', '--check']],
  generate: ['node', ['packages/vectors/src/decode-percolator/generate.ts']],
  regeneration: ['node', ['packages/vectors/src/decode-percolator/generate.ts', '--check']],
  focused: ['node', ['--test', 'packages/vectors/src/decode-percolator/vectors.test.ts']],
  acceptance: ['npm', ['-w', '@opensquadron/vectors', 'test']],
  typecheck: ['npm', ['run', 'typecheck']],
  ownership: ['node', ['scripts/guards/check-ownership', '--task', 'F-12']],
  frozen: ['node', ['scripts/guards/check-frozen', '--label', 'contract-cr']],
  boundaries: ['node', ['scripts/guards/check-boundaries']],
  secrets: ['node', ['scripts/guards/secret-scan']],
  consumer: ['node', ['packages/vectors/src/decode-percolator/consumer-check.mjs']],
  text: ['node', ['--input-type=module', '-e', `
    import { context, options } from './scripts/guards/context.mjs';
    import { textGate } from './scripts/guards/content.mjs';
    const ctx = context(options(['--task', 'F-12']));
    ctx.files = ctx.files.filter(p => p.startsWith('packages/vectors/src/decode-percolator/') || p.startsWith('packages/vectors/out/decode-percolator/'));
    const errors = textGate(ctx);
    for (const error of errors) console.error(error);
    console.log(errors.length ? 'FAIL scoped text' : 'PASS scoped text');
    process.exitCode = errors.length ? 1 : 0;
  `]],
};
if (!Object.hasOwn(checks, name)) throw new Error('Expected a declared F-12 check name');
const [command, args] = checks[name];
const start = performance.now();
const run = spawnSync(command, args, { cwd: root, encoding: 'utf8' });
const log = ((run.stdout ?? '') + (run.stderr ?? '') + (run.error ? String(run.error) : '')).trimEnd() + '\n';
const path = new URL(`${name}.log`, proof);
writeFileSync(path, log);
const sha = b => createHash('sha256').update(b).digest('hex');
const expected = sha(log), matches = sha(readFileSync(path)) === expected;
const passed = run.status === 0 && matches;
const counts = /(?:#|ℹ)\s+tests (\d+)[\s\S]*?(?:#|ℹ)\s+pass (\d+)[\s\S]*?(?:#|ℹ)\s+fail (\d+)/.exec(log);
const receipt = { command: [command, ...args], passed, exit: run.status,
  tests: counts ? { total: +counts[1], passed: +counts[2], failed: +counts[3] } : null,
  sha256: expected, hashMatch: matches, durationSeconds: +((performance.now() - start) / 1000).toFixed(3) };
const receiptPath = new URL(`${name}.json`, proof);
writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n');
console.log(`${passed ? 'PASS' : 'FAIL'} ${name} exit=${run.status} counts=${counts ? `${counts[2]}/${counts[1]}` : passed ? '1/1' : '0/1'} sha=${sha(readFileSync(receiptPath))} duration=${receipt.durationSeconds}s receipt=${receiptPath.pathname}`);
process.exitCode = passed ? 0 : 1;
