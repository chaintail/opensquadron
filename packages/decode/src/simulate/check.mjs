import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve, relative } from 'node:path';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const area = fileURLToPath(new URL('./', import.meta.url));
const proof = resolve(area, 'proof');
mkdirSync(proof, { recursive: true });
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const files = readdirSync(area).filter(f => /\.(ts|mjs)$/.test(f)).sort();
const dependencies = ['package-lock.json', 'tsconfig.base.json', 'packages/decode/package.json', 'packages/decode/tsconfig.json',
  'packages/decode/src/core/message.ts', 'packages/decode/src/core/bytes.ts', 'packages/contracts/src/core/base.ts',
  'packages/contracts/src/core/rpc.ts', 'packages/contracts/src/core/squads.ts', 'packages/contracts/src/core/decode.ts',
  'packages/testkit/fixtures/manifest.json'];
const inputs = Object.fromEntries([...files.map(f => relative(root, resolve(area, f))), ...dependencies].map(f => [f, hash(readFileSync(resolve(root, f)))]));
const mode = process.argv[2] ?? 'acceptance';
const commands = {
  acceptance: ['npm', ['-w', '@opensquadron/decode', 'test', '--', '--test-reporter=tap']],
  focused: ['node', ['--test', '--test-reporter=tap', 'packages/decode/src/simulate/simulate.test.ts']],
  control: ['node', ['--test', '--test-reporter=tap', '--test-name-pattern=Jupiter increase', 'packages/testkit/test/lifecycle.test.ts']],
  typecheck: ['npm', ['run', 'typecheck']],
  boundaries: ['node', ['scripts/guards/check-boundaries']],
  ownership: ['node', ['scripts/guards/check-ownership', '--task', 'DEC-03']],
  text: ['node', ['scripts/guards/text-gate']],
  secrets: ['node', ['scripts/guards/secret-scan']],
};
if (!(mode in commands)) throw new Error('Unknown check');
const [command, args] = commands[mode];
const started = performance.now();
const result = spawnSync(command, args, { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
const log = `${result.stdout ?? ''}${result.stderr ?? ''}${result.error ? String(result.error) : ''}`.replace(/[ \t]+$/gm, '').trimEnd() + '\n';
writeFileSync(resolve(proof, `${mode}.log`), log);
const tests = Number(/^# tests (\d+)$/m.exec(log)?.[1] ?? 0);
const failures = Number(/^# fail (\d+)$/m.exec(log)?.[1] ?? 0);
const receipt = { status: result.status === 0 ? 'PASS' : 'FAIL', command: [command, ...args].join(' '), tests, failures,
  seconds: Number(((performance.now() - started) / 1000).toFixed(2)), sha256: hash(log), inputs, node: process.version };
const path = resolve(proof, `${mode}.json`);
writeFileSync(path, `${JSON.stringify(receipt, null, 2)}\n`);
writeFileSync(resolve(proof, `${mode}.sha256`), `${hash(readFileSync(path))}  ${mode}.json\n`);
console.log(`${receipt.status} ${mode} tests=${tests} failures=${failures} sha=${hash(readFileSync(path))} duration=${receipt.seconds}s receipt=${relative(root, path)}`);
process.exitCode = result.status === 0 ? 0 : 1;
