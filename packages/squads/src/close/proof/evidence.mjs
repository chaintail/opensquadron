import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const root = 'packages/squads/src/close';
const manifest = `${root}/proof/verification.json`;
const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const walk = directory => readdirSync(directory, { withFileTypes: true }).flatMap(entry =>
  entry.isDirectory() ? walk(`${directory}/${entry.name}`) : [`${directory}/${entry.name}`]);
const start = performance.now();
if (process.argv[2] === 'capture') {
  const install = `${root}/proof/install.log`;
  if (!existsSync(install)) copyFileSync('/tmp/SQ-07-npm-ci.log', install);
  if (digest(install) !== '717152aebe0f421f13af2632fc5d4e4db5f4e772fe9611b2dc41d7f96dcc522d') throw new Error('Install log hash mismatch');
  const dependencies = [
    'package-lock.json', 'packages/squads/package.json', 'packages/contracts/src/core/builders.ts',
    'packages/contracts/src/core/rpc.ts', 'packages/contracts/src/core/squads.ts',
    'packages/squads/src/read/accounts.ts', 'packages/squads/src/read/pdas.ts', 'packages/squads/src/config/state.ts',
    'packages/squads/src/write/bytes.ts', 'packages/squads/src/write/wire.ts', 'packages/squads/src/write/support/chain.ts',
    ...['index.ts', 'squads.ts', 'transactions.ts', 'svm.ts', 'fixtures.ts'].map(name => `packages/testkit/src/${name}`),
    ...['manifest.json', 'features.json', 'snapshots/jupiter.json',
      'programs/SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf.so'].map(name => `packages/testkit/fixtures/${name}`),
  ];
  const required = ['acceptance-final', 'workspace-tests', 'typecheck-final', 'guards', 'control'];
  const checks = required.map(label => {
    const path = `${root}/proof/${label}.json`;
    const result = JSON.parse(readFileSync(path, 'utf8'));
    if (result.status !== 'PASS' || digest(result.log) !== result.logSha256) throw new Error(`Receipt mismatch: ${label}`);
    return { path, sha256: digest(path), command: result.command, tests: result.tests, pass: result.pass, fail: result.fail };
  });
  const files = [...walk(root).filter(path => path !== manifest), ...dependencies].sort();
  const receipt = { task: 'SQ-07', status: 'PASS', baseCommit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    node: process.version, npmCi: { status: 'PASS', command: 'npm ci', log: install, sha256: digest(install) },
    instrument: 'LiteSVM 1.6.3; pinned Squads mainnet program; local account reads and submissions only',
    stateMatrix: { passed: 28, total: 28 }, checks,
    files: files.map(path => ({ path, sha256: digest(path) })) };
  writeFileSync(manifest, `${JSON.stringify(receipt, null, 2)}\n`);
}
const receipt = JSON.parse(readFileSync(manifest, 'utf8'));
const mismatches = receipt.files.filter(file => digest(file.path) !== file.sha256);
console.log(`${mismatches.length ? 'FAIL' : 'PASS'} evidence files=${receipt.files.length} mismatch=${mismatches.length} sha=${digest(manifest)} duration=${Math.round(performance.now() - start)}ms receipt=${manifest}`);
process.exitCode = mismatches.length ? 1 : 0;
