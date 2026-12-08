#!/usr/bin/env node
// Fetch pinned program binaries that this repository does not redistribute (fixtures/external.json)
// from mainnet-beta with read-only JSON-RPC, and write them only if they match fixtures/manifest.json.
//
// Usage: npm -w @opensquadron/testkit run fetch-programs [-- --out <dir>] [--force] [--from <file>]
//   RPC_URL   read-only mainnet RPC endpoint (default https://api.mainnet-beta.solana.com)
//   --from    install a locally held copy (for example an earlier `solana program dump`) instead of
//             reading mainnet; the same pin check applies. Only valid with one external fixture.
//
// Equivalent with the Solana CLI (then compare the sha256 with the manifest pin):
//   solana program dump -u m PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu \
//     packages/testkit/fixtures/programs/PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu.so
//   sha256sum packages/testkit/fixtures/programs/PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu.so
//
// The bytes are the ProgramData account minus its 45-byte header (u32 tag, u64 deploy slot,
// Option<Pubkey> authority), exactly what `solana program dump` writes. If the program was upgraded
// after the pinned deploy slot, the pinned bytes no longer exist in current chain state: the script
// refuses to write and the tests that need them stay skipped.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PublicKey } from '@solana/web3.js';

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), '../fixtures');
const RPC = process.env.RPC_URL ?? 'https://api.mainnet-beta.solana.com';
const HEADER = 45;
const CHUNK = 2 * 1024 * 1024;
const READ_ONLY = new Set(['getAccountInfo']);

const args = process.argv.slice(2);
const force = args.includes('--force');
const outIndex = args.indexOf('--out');
const outRoot = outIndex >= 0 ? resolve(args[outIndex + 1] ?? '') : FIXTURES;
const fromIndex = args.indexOf('--from');
const fromFile = fromIndex >= 0 ? resolve(args[fromIndex + 1] ?? '') : undefined;

const manifest = JSON.parse(readFileSync(join(FIXTURES, 'manifest.json'), 'utf8'));
const external = JSON.parse(readFileSync(join(FIXTURES, 'external.json'), 'utf8'));
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function rpc(method, params) {
  if (!READ_ONLY.has(method)) throw new Error(`rpc: ${method} is not a read method allowed here`);
  let delay = 2000;
  for (let attempt = 0; attempt < 6; attempt++) {
    const res = await fetch(RPC, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    if (res.status === 429 || res.status >= 500) {
      process.stderr.write(`rpc ${method}: HTTP ${res.status}, retrying in ${delay} ms\n`);
      await new Promise((done) => setTimeout(done, delay));
      delay *= 2;
      continue;
    }
    const body = await res.json();
    if (body.error) throw new Error(`rpc ${method}: ${JSON.stringify(body.error)}`);
    return body.result;
  }
  throw new Error(`rpc ${method}: gave up after retries`);
}

async function accountBytes(address, offset, length) {
  const params = { encoding: 'base64', commitment: 'finalized' };
  if (length !== undefined) params.dataSlice = { offset, length };
  const result = await rpc('getAccountInfo', [address, params]);
  if (!result.value) throw new Error(`account ${address} not found`);
  return { bytes: Buffer.from(result.value.data[0], 'base64'), owner: result.value.owner };
}

async function fetchProgram(name, pin) {
  const programId = new PublicKey(pin.programId).toBase58();
  const program = await accountBytes(programId);
  if (program.owner !== 'BPFLoaderUpgradeab1e11111111111111111111111' || program.bytes.readUInt32LE(0) !== 2) {
    throw new Error(`${programId} is not an upgradeable-loader program account`);
  }
  const programData = new PublicKey(program.bytes.subarray(4, 36)).toBase58();
  const header = (await accountBytes(programData, 0, HEADER)).bytes;
  const deploySlot = Number(header.readBigUInt64LE(4));
  const parts = [];
  for (let offset = HEADER; offset < HEADER + pin.bytes; offset += CHUNK) {
    parts.push((await accountBytes(programData, offset, Math.min(CHUNK, HEADER + pin.bytes - offset))).bytes);
  }
  const bytes = Buffer.concat(parts);
  const digest = sha256(bytes);
  if (bytes.length !== pin.bytes || digest !== pin.sha256) {
    throw new Error(
      `${name}: mainnet bytes do not match the pin (deploy slot ${deploySlot}, pinned ${pin.deploySlot}; ` +
      `${bytes.length} B sha256 ${digest}, pinned ${pin.bytes} B ${pin.sha256}). The program was probably upgraded; ` +
      'the pinned deployment cannot be read from current state, so nothing was written.',
    );
  }
  return { bytes, deploySlot };
}

function localCopy(name, pin, file) {
  if (Object.keys(external).length !== 1) throw new Error('--from needs exactly one external fixture');
  const bytes = readFileSync(file);
  const digest = sha256(bytes);
  if (bytes.length !== pin.bytes || digest !== pin.sha256) {
    throw new Error(`${name}: ${file} does not match the pin (${bytes.length} B sha256 ${digest}, pinned ${pin.bytes} B ${pin.sha256}); nothing was written.`);
  }
  return { bytes, deploySlot: `${pin.deploySlot} (pinned; local copy ${file})` };
}

let failed = 0;
for (const name of Object.keys(external)) {
  const pin = manifest.files[name];
  if (!pin?.programId) { console.error(`${name}: no program pin in manifest.json`); failed++; continue; }
  const target = join(outRoot, name);
  if (!force && existsSync(target)) {
    const bytes = readFileSync(target);
    if (bytes.length === pin.bytes && sha256(bytes) === pin.sha256) { console.log(`${name}: present, pin matches`); continue; }
    console.error(`${name}: present but does not match the pin; rerun with --force to replace it`);
    failed++;
    continue;
  }
  try {
    const { bytes, deploySlot } = fromFile ? localCopy(name, pin, fromFile) : await fetchProgram(name, pin);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(`${target}.partial`, bytes);
    renameSync(`${target}.partial`, target);
    console.log(`${name}: ${fromFile ? 'installed' : 'fetched'} ${bytes.length} B, deploy slot ${deploySlot}, sha256 ${pin.sha256} matches the pin`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    failed++;
  }
}
process.exitCode = failed ? 1 : 0;
