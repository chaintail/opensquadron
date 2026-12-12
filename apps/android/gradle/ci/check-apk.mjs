#!/usr/bin/env node
// Checks an APK built by CI (.github/workflows/android-debug.yml).
//
//   node apps/android/gradle/ci/check-apk.mjs --debug   <app-debug.apk>   --forbid <name> ...
//   node apps/android/gradle/ci/check-apk.mjs --release <app-release.apk> --forbid <name> ...
//
// Both: no entry carries a forbidden name (any case, UTF-8 or UTF-16). The workflow passes the
// names, so this file names no other product.
// --release: no fixture server class, no fixture asset, no fixture address or memo.
// --debug: the fixture server class, the fixture assets and a fixture address are all present,
// which shows the release check can see them.
// Exit 0 on pass, 1 on a finding, 2 on bad input.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

/** Strings only the debug fixture code and assets carry. */
export const FIXTURE_CODE = [
  'Lcom/opensquadron/app/fixture/',
  'com.opensquadron.app.fixture.',
  'Lcom/opensquadron/app/data/fixture/',
  'com.opensquadron.app.data.fixture.',
  '.fixtureserver',
];
export const FIXTURE_ASSET_PREFIX = 'assets/fixtures/';
// Check both package descriptors and the message literal, which survives name obfuscation.
export const DEVICE_CHECK = [
  'Lcom/opensquadron/app/feature/devicecheck/DeviceCheckFeature;',
  'Lcom/opensquadron/app/wallet/LocalSignIn;',
  'OpenSquadron local wallet rehearsal',
];

/** Reads every entry of a zip file (stored or deflated; no zip64). */
export function readZip(bytes) {
  const eocdSig = 0x06054b50;
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 0xffff); i--) {
    if (bytes.readUInt32LE(i) === eocdSig) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a zip file: end of central directory not found');
  const count = bytes.readUInt16LE(eocd + 10);
  let at = bytes.readUInt32LE(eocd + 16);
  const entries = [];
  for (let n = 0; n < count; n++) {
    if (bytes.readUInt32LE(at) !== 0x02014b50) throw new Error(`bad central directory entry ${n}`);
    const method = bytes.readUInt16LE(at + 10);
    const compressedSize = bytes.readUInt32LE(at + 20);
    const nameLength = bytes.readUInt16LE(at + 28);
    const extraLength = bytes.readUInt16LE(at + 30);
    const commentLength = bytes.readUInt16LE(at + 32);
    const localOffset = bytes.readUInt32LE(at + 42);
    const name = bytes.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    at += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith('/')) continue;
    if (bytes.readUInt32LE(localOffset) !== 0x04034b50) throw new Error(`bad local header for ${name}`);
    const start = localOffset + 30 + bytes.readUInt16LE(localOffset + 26) + bytes.readUInt16LE(localOffset + 28);
    const raw = bytes.subarray(start, start + compressedSize);
    let data;
    if (method === 0) data = raw;
    else if (method === 8) data = inflateRawSync(raw);
    else throw new Error(`${name}: compression method ${method} is not supported`);
    entries.push({ name, data });
  }
  return entries;
}

/** Addresses and memos of 12 characters or more from the contract fixtures (the text gate's rule). */
export function fixtureMarkers(root = join(repoRoot, 'packages/contracts/fixtures')) {
  const markers = new Set();
  const visit = (value) => {
    if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        if ((key === 'multisig' || key === 'memo') && typeof child === 'string' && child.length >= 12) markers.add(child);
        visit(child);
      }
    }
  };
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith('.json')) visit(JSON.parse(readFileSync(path, 'utf8')));
    }
  };
  walk(root);
  return [...markers];
}

/** ASCII letters lowered, so byte offsets stay put and UTF-16 text lowers too. */
function lowerAscii(data) {
  const lowered = Buffer.from(data);
  for (let i = 0; i < lowered.length; i++) if (lowered[i] >= 65 && lowered[i] <= 90) lowered[i] += 32;
  return lowered;
}

function contains(data, text) {
  return ['utf8', 'utf16le'].some((encoding) => data.indexOf(Buffer.from(text, encoding)) >= 0);
}

/** Returns the findings for one APK; an empty list is a pass. */
export function checkApk(bytes, mode, forbidden, markers = fixtureMarkers()) {
  if (mode !== 'debug' && mode !== 'release') throw new Error(`mode must be debug or release, got ${mode}`);
  if (!forbidden.length) throw new Error('give at least one --forbid name');
  const entries = readZip(bytes);
  const findings = [];
  for (const { name, data } of entries) {
    const lowered = lowerAscii(data);
    for (const word of forbidden) if (contains(lowered, word.toLowerCase())) findings.push(`FOREIGN_NAME ${name} contains "${word}"`);
  }
  const seen = {
    deviceCheck: DEVICE_CHECK.filter((s) => entries.some((e) => contains(e.data, s))),
    asset: entries.some((e) => e.name.startsWith(FIXTURE_ASSET_PREFIX)),
    code: FIXTURE_CODE.filter((s) => entries.some((e) => contains(e.data, s))),
    markers: markers.filter((s) => entries.some((e) => contains(e.data, s))),
  };
  if (mode === 'release') {
    for (const s of seen.deviceCheck) findings.push(`RELEASE_DEVICE_CHECK "${s}"`);
    for (const e of entries.filter((x) => /(?:^|\/)CHECKLIST\.md$/i.test(x.name))) findings.push(`RELEASE_DEVICE_CHECK ${e.name}`);
    for (const e of entries.filter((x) => x.name.startsWith(FIXTURE_ASSET_PREFIX))) findings.push(`RELEASE_FIXTURE_ASSET ${e.name}`);
    for (const s of seen.code) findings.push(`RELEASE_FIXTURE_CODE "${s}"`);
    for (const s of seen.markers) findings.push(`RELEASE_FIXTURE_DATA "${s}"`);
  } else {
    for (const s of DEVICE_CHECK) if (!seen.deviceCheck.includes(s)) findings.push(`DEBUG_DEVICE_CHECK missing: "${s}"`);
    if (!seen.asset) findings.push(`DEBUG_FIXTURE_ASSET missing: no entry under ${FIXTURE_ASSET_PREFIX}`);
    if (!seen.code.includes(FIXTURE_CODE[0])) findings.push(`DEBUG_FIXTURE_CODE missing: "${FIXTURE_CODE[0]}"`);
    if (seen.markers.length === 0) findings.push('DEBUG_FIXTURE_DATA missing: no fixture address found');
  }
  return { entries: entries.length, findings };
}

function main(args) {
  const mode = args[0]?.replace(/^--/, '');
  const path = args[1];
  const forbidden = [];
  let usage = !['debug', 'release'].includes(mode) || !path;
  for (let i = 2; i < args.length; i += 2) {
    if (args[i] !== '--forbid' || !args[i + 1]) usage = true;
    else forbidden.push(args[i + 1]);
  }
  if (usage || !forbidden.length) {
    console.error('usage: check-apk.mjs --debug|--release <apk> --forbid <name> [--forbid <name>]...');
    return 2;
  }
  let result;
  try {
    result = checkApk(readFileSync(path), mode, forbidden);
  } catch (error) {
    console.error(`APK_INPUT ${error.message}`);
    return 2;
  }
  for (const finding of result.findings) console.error(finding);
  console.log(`${result.findings.length ? 'FAIL' : 'PASS'} check-apk --${mode} entries=${result.entries} findings=${result.findings.length}`);
  return result.findings.length ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
