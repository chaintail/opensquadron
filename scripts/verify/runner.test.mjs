import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { guardCommands, runCommand, saveReceipt } from './runner.mjs';
import { sha256 } from './files.mjs';

test('guard discovery finds runnable guard types without executing tests or documents', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qa10-guards-'));
  assert.deepEqual(await guardCommands(root), []);
  await mkdir(join(root, 'scripts/guards'), { recursive: true });
  for (const name of ['check-ownership', 'check-frozen.mjs', 'check-boundaries.ts', 'text-gate.sh', 'secret-scan.js', 'README.md', 'guards.test.mjs']) {
    await writeFile(join(root, 'scripts/guards', name), '');
  }
  const commands = await guardCommands(root);
  assert.equal(commands.length, 5);
  assert.equal(commands.find(c => c.name === 'check-frozen.mjs').command, process.execPath);
  assert.equal(commands.find(c => c.name === 'text-gate.sh').command, 'bash');
  assert.deepEqual(commands.find(c => c.name === 'check-ownership').args, ['--whole-tree']);
  assert.deepEqual(commands.find(c => c.name === 'check-frozen.mjs').args, ['scripts/guards/check-frozen.mjs']);
});

test('a failing subprocess propagates failure and preserves stdout/stderr with a verified log hash', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qa10-runner-'));
  const result = await runCommand(root, root, 'failure-control', process.execPath, ['-e', 'console.log("one"); console.error("two"); process.exitCode = 7;']);
  assert.equal(result.status, 'FAIL');
  assert.equal(result.code, 7);
  const bytes = await readFile(result.log);
  assert.match(bytes.toString(), /one/);
  assert.match(bytes.toString(), /two/);
  assert.equal(sha256(bytes), result.sha256);
  const path = join(root, 'receipt.json');
  assert.equal(await saveReceipt(path, result), sha256(await readFile(path)));
  const absent = await runCommand(root, root, 'absent', join(root, 'missing-command'), []);
  assert.equal(absent.status, 'FAIL');
  assert.match(absent.error, /ENOENT/);
});
