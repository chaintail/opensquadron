#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectProof, inspectVectors } from './verify/files.mjs';
import { createRpc, verifyLive } from './verify/live.mjs';
import { guardCommands, runCommand, saveReceipt } from './verify/runner.mjs';

const started = performance.now();
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
let receiptPath = join(tmpdir(), 'opensquadron-verify', `${Date.now()}-${process.pid}.json`);
const receipt = { format: 'opensquadron-verify-v1', checks: [], skipped: [], signatures: [] };
async function check(name, operation) {
  const start = performance.now();
  try {
    const detail = await operation();
    receipt.checks.push({ name, status: 'PASS', durationMs: Math.round(performance.now() - start), detail });
    return detail;
  } catch (error) {
    receipt.checks.push({ name, status: 'FAIL', durationMs: Math.round(performance.now() - start), error: error.message });
  }
}

try {
  let offline = false;
  let liveOnly = false;
  let proofDirectory = join(root, 'proof');
  let endpoint = process.env.SOLANA_RPC_URL ?? 'https://api.mainnet-beta.solana.com';
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--offline') offline = true;
    else if (arg === '--live-only') liveOnly = true;
    else if (['--proof-dir', '--rpc', '--receipt'].includes(arg)) {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw new Error(`${arg} requires a value`);
      if (arg === '--proof-dir') proofDirectory = resolve(value);
      else if (arg === '--rpc') endpoint = value;
      else receiptPath = resolve(value);
    } else throw new Error(`unknown argument: ${arg}`);
  }
  if (offline && liveOnly) throw new Error('--offline and --live-only are mutually exclusive');
  receipt.mode = offline ? 'offline' : liveOnly ? 'live-only' : 'offline-and-live';
  receipt.head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  receipt.proofDirectory = proofDirectory;
  const logDirectory = `${receiptPath}.logs`;
  if (!liveOnly) {
    for (const [name, command, commandArgs] of [
      ['verifier-tests', process.execPath, ['--test', 'scripts/verify/files.test.mjs', 'scripts/verify/live.test.mjs', 'scripts/verify/cli.test.mjs', 'scripts/verify/runner.test.mjs']],
      ['workspace-tests', 'npm', ['test']],
      ['typecheck', 'npm', ['run', 'typecheck']],
    ]) receipt.checks.push(await runCommand(root, logDirectory, name, command, commandArgs));
    const guards = await guardCommands(root);
    const required = ['check-ownership', 'check-frozen', 'check-boundaries', 'text-gate', 'check-secrets'];
    for (const name of required) {
      if (!guards.some(guard => guard.name.replace(/\.(mjs|js|ts|sh)$/, '') === name ||
        (name === 'check-secrets' && guard.name.replace(/\.(mjs|js|ts|sh)$/, '') === 'secret-scan'))) {
        receipt.skipped.push({ name, reason: 'F-08 guard is not present in this checkout' });
      }
    }
    for (const guard of guards) receipt.checks.push(await runCommand(root, logDirectory, guard.name, guard.command, guard.args));
    await check('vectors', () => inspectVectors(join(root, 'packages/vectors/out')));
  }
  const proof = await check('proof-and-gate-files', () => inspectProof(proofDirectory));
  if (!offline && proof) {
    await check('live-signatures', async () => {
      receipt.rpcOrigin = new URL(endpoint).origin;
      receipt.signatures = await verifyLive(proof.entries, createRpc(endpoint));
      const failures = receipt.signatures.filter(result => result.status === 'FAIL');
      if (failures.length) throw new Error(`${failures.length} of ${proof.entries.length} signature assertions failed; see signatures in this receipt`);
      return { checked: proof.entries.length };
    });
  }
  if (!liveOnly || (await import('node:fs')).existsSync(join(proofDirectory, 'cut1', 'signatures.json'))) await check('cut1-proof', async () => (await import('../tools/proof/cut1/verify.mjs')).verifyCut1({ proofDirectory, offline, rpcPrimary: endpoint }));
} catch (error) {
  receipt.checks.push({ name: 'configuration', status: 'FAIL', error: error.message });
}

receipt.durationMs = Math.round(performance.now() - started);
const passed = receipt.checks.filter(check => check.status === 'PASS').length;
const status = passed === receipt.checks.length ? 'PASS' : 'FAIL';
receipt.status = status;
try {
  const hash = await saveReceipt(receiptPath, receipt);
  console.log(`${status} checks=${passed}/${receipt.checks.length} skipped=${receipt.skipped.length} signatures=${receipt.signatures.length} sha=${hash} duration=${receipt.durationMs}ms receipt=${receiptPath}`);
} catch (error) {
  console.log(`FAIL checks=${passed}/${receipt.checks.length} sha=unavailable duration=${receipt.durationMs}ms receipt=${receiptPath} error=${error.message}`);
  process.exitCode = 1;
}
if (status === 'FAIL') process.exitCode = 1;
