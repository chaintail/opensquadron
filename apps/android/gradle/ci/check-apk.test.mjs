// node --test apps/android/gradle/ci/check-apk.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { DEVICE_CHECK, checkApk, fixtureMarkers, readZip } from './check-apk.mjs';

/** Writes a zip with one deflated and otherwise stored entries. */
function zip(files) {
  const locals = [], centrals = [];
  let offset = 0;
  Object.entries(files).forEach(([name, text], i) => {
    const data = Buffer.isBuffer(text) ? text : Buffer.from(text, 'utf8');
    const method = i === 0 ? 8 : 0;
    const body = method === 8 ? deflateRawSync(data) : data;
    const nameBytes = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(method, 8);
    local.writeUInt32LE(body.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(method, 10);
    central.writeUInt32LE(body.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, body);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + body.length;
  });
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(Object.keys(files).length, 8); eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const markers = fixtureMarkers();
const forbidden = ['otherbrand', 'privy'];
const address = markers[0];

test('reads stored and deflated entries', () => {
  const entries = readZip(zip({ 'a.txt': 'alpha', 'b/c.txt': 'gamma' }));
  assert.deepEqual(entries.map((e) => [e.name, e.data.toString()]), [['a.txt', 'alpha'], ['b/c.txt', 'gamma']]);
});

test('the contract fixtures give at least one address', () => {
  assert.ok(address && address.length >= 32);
});

test('a clean release passes', () => {
  const apk = zip({ 'classes.dex': 'Lcom/opensquadron/app/shell/ShellActivity;', 'AndroidManifest.xml': 'com.opensquadron.app' });
  assert.deepEqual(checkApk(apk, 'release', forbidden, markers).findings, []);
});

test('a release with fixture code, assets or data fails', () => {
  const apk = zip({
    'classes.dex': 'Lcom/opensquadron/app/fixture/FixtureServer;Lcom/opensquadron/app/data/fixture/FixtureRepositories;',
    'assets/fixtures/core/snapshot.json': '{}',
    'resources.arsc': Buffer.from(address, 'utf16le'),
  });
  const { findings } = checkApk(apk, 'release', forbidden, markers);
  assert.ok(findings.some((f) => f.startsWith('RELEASE_FIXTURE_ASSET')));
  assert.ok(findings.some((f) => f.includes('Lcom/opensquadron/app/fixture/')));
  assert.ok(findings.some((f) => f.includes('Lcom/opensquadron/app/data/fixture/')));
  assert.ok(findings.some((f) => f.startsWith('RELEASE_FIXTURE_DATA')));
});

test('a foreign product name fails in any case and encoding', () => {
  for (const text of ['https://OtherBrand.example', Buffer.from('privy', 'utf16le')]) {
    const { findings } = checkApk(zip({ 'classes.dex': text }), 'release', forbidden, markers);
    assert.equal(findings.filter((f) => f.startsWith('FOREIGN_NAME')).length, 1);
  }
});

test('a release cannot contain the developer screen, statement, prompt or checklist', () => {
  for (const code of DEVICE_CHECK) {
    const apk = zip({ 'classes2.dex': code });
    assert.deepEqual(checkApk(apk, 'release', forbidden, markers).findings, [`RELEASE_DEVICE_CHECK "${code}"`]);
  }
  const docs = zip({ 'assets/CHECKLIST.md': 'x' });
  assert.deepEqual(checkApk(docs, 'release', forbidden, markers).findings, ['RELEASE_DEVICE_CHECK assets/CHECKLIST.md']);
});

test('debug requires the hardware gate and its fixture server, assets and data', () => {
  assert.equal(checkApk(zip({ 'classes.dex': 'x' }), 'debug', forbidden, markers).findings.length, 3 + DEVICE_CHECK.length);
  const apk = zip({
    'classes.dex': 'Lcom/opensquadron/app/fixture/FixtureServer;',
    'classes2.dex': DEVICE_CHECK.join(''),
    [`assets/fixtures/core/snapshot.json`]: `{"multisig":"${address}"}`,
  });
  assert.deepEqual(checkApk(apk, 'debug', forbidden, markers).findings, []);
});
