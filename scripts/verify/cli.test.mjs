import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { entry, absentSignature, failure } from './fixtures.mjs';
import { sha256 } from './files.mjs';

const cli = fileURLToPath(new URL('../verify.mjs', import.meta.url));
const transport = fileURLToPath(new URL('./transport-fixture.mjs', import.meta.url));
async function invoke(args) {
  return new Promise(resolve => {
    execFile(process.execPath, ['--import', transport, cli, ...args], { timeout: 20_000 }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }));
  });
}

test('live CLI accepts an expected failure and rejects a deliberately wrong signature without network', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'qa10-cli-'));
  const proof = join(directory, 'proof');
  await mkdir(proof);
  const path = join(proof, 'refusals.json');
  await writeFile(path, JSON.stringify({ signatures: [entry({ expectedError: failure, expectedErrorName: 'Unauthorized' })] }));
  const receiptPath = join(directory, 'accepted.json');
  const args = ['--live-only', '--proof-dir', proof, '--rpc', 'https://rpc.invalid', '--receipt', receiptPath];
  const good = await invoke(args);
  assert.equal(good.code, 0, good.stdout + good.stderr);
  assert.match(good.stdout, /^PASS checks=2\/2 skipped=0 signatures=1 sha=[a-f0-9]{64} duration=\d+ms receipt=.+\n$/);
  const bytes = await readFile(receiptPath);
  assert(good.stdout.includes(`sha=${sha256(bytes)}`));
  assert.equal(JSON.parse(bytes).signatures[0].status, 'PASS');
  await writeFile(path, JSON.stringify({ signatures: [entry({ signature: absentSignature, expectedError: failure })] }));
  const bad = await invoke(args);
  assert.equal(bad.code, 1);
  assert.match(bad.stdout, /^FAIL /);
  const receipt = JSON.parse(await readFile(receiptPath));
  assert.equal(receipt.signatures[0].status, 'FAIL');
  assert.match(receipt.signatures[0].error, /absent or not finalized/);
});

test('CLI rejects missing proof, empty live evidence, conflicting modes and unknown arguments', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qa10-invalid-'));
  for (const args of [
    ['--live-only', '--proof-dir', join(root, 'missing')],
    ['--live-only', '--proof-dir', root], ['--offline', '--live-only'], ['--unknown'], ['--rpc'],
  ]) {
    const result = await invoke([...args, '--receipt', join(root, 'receipt.txt')]);
    assert.equal(result.code, 1, result.stdout);
    assert.match(result.stdout, /^FAIL /);
    assert.equal(result.stderr, '');
  }
});
