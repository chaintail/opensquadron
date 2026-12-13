// Synthetic test data in a throwaway directory. No Android build, keys, real APK or external calls.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { parseReleaseTag, readPinnedKeystore } from '../../release/lib.mjs';
import { DEVICE_CHECK } from '../../gradle/ci/check-apk.mjs';
import { review } from './check.mjs';
import { instant, json, publicLink, sha, store } from './common.mjs';
import { architecture } from './frozen.mjs';
import { checkImages, checkListing, checkPublisher, draftInputs } from './listing.mjs';

const draft = draftInputs();
const parsed = parseReleaseTag('android-0.1.0-rc1');
const commit = '3'.repeat(40);
const sourceTag = 'v0.1.0-synthetic';
const builtAt = '2025-01-10T10:00:00.000Z';
const cert = readPinnedKeystore().sha256;
const number = (n) => { const x = Buffer.alloc(4); x.writeUInt32BE(n); return x; };
const chunk = (tag, body) => {
  const payload = Buffer.concat([Buffer.from(tag), body]);
  return Buffer.concat([number(body.length), payload, number(crc32(payload))]);
};

// Tiny pixel patterns test the decoder. They never go into the real capture directory.
function pattern(seed, w = 9, h = 16, rgb = true) {
  const rows = [];
  for (let y = 0; y < h; y++) {
    const row = Buffer.alloc(w * (rgb ? 3 : 4) + 1, seed + y);
    row[0] = 0;
    rows.push(row);
  }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.concat([number(w), number(h), Buffer.from([8, rgb ? 2 : 6, 0, 0, 0])])),
    chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0)),
  ]);
}

const captures = [1, 2, 3, 4].map((seed) => pattern(seed));
function zip(extra = {}) {
  const files = { 'AndroidManifest.xml': 'test', 'classes.dex': 'test', ...extra };
  return execFileSync('python3', ['-I', '-c', [
    'import sys, io, json, base64, zipfile',
    'output = io.BytesIO()',
    'with zipfile.ZipFile(output,"w") as z:',
    ' for name, data in json.load(sys.stdin).items():',
    '  z.writestr(zipfile.ZipInfo(name), base64.b64decode(data))',
    'sys.stdout.buffer.write(output.getvalue())',
  ].join('\n')], { input: json(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, Buffer.from(v).toString('base64')]))) });
}
const sample = zip();
function owner(apk = sample) {
  const readout = {
    publisherName: 'Synthetic test', profileType: 'individual', publisherWebsite: 'https://publisher.unit.demo/',
    appWebsite: 'https://app.unit.demo/', supportEmail: 'support@unit.demo', contactEmail: 'publisher@unit.demo',
    termsUrl: 'https://app.unit.demo/terms', privacyUrl: 'https://app.unit.demo/privacy', eulaUrl: 'https://app.unit.demo/terms',
    portal: {
      checkedAt: builtAt, identityApproved: true, accountCanAddApp: true, packageAvailable: true, nameAvailable: true,
      dedicatedWalletRetained: true, storage: 'R2',
      fees: { registration: { USD: '0' }, appMint: { SOL: '0.000000001' }, release: { SOL: '0.1' },
        network: { SOL: '0.2' }, storage: { USD: '1.10' }, other: { USD: '0' } },
      totals: { USD: '1.1', SOL: '0.300000001' },
    },
    release: { sourceTag, androidTag: parsed.tag, commit, apkSha256: sha(apk), pushEnabled: false },
    approval: { ...draft.pins, listingReviewed: true, publicLinksAndContactsChecked: true, inAppPoliciesAndLinksChecked: true,
      policyAndAgreementReviewed: true, feesReviewed: true, arm64InstallAndFlowsChecked: true, deviceModel: 'Synthetic input',
      capturedAt: builtAt, screenshots: captures.map(sha), capturesGenuineAndCleared: true },
  };
  return readout;
}

function temp(t) {
  const path = mkdtempSync(join(tmpdir(), 'store-test-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test('draft pins the public icon, names outstanding work and never overwrites', (t) => {
  const dir = join(temp(t), 'draft');
  assert.equal(review(['draft', dir]).stage, 'incomplete-draft');
  const status = JSON.parse(readFileSync(join(dir, 'status.json')));
  assert.equal(status.submissionAuthorized, false);
  assert.equal(status.images.screenshots, 0);
  assert.ok(status.outstanding.length >= 4);
  assert.equal(status.pins.iconSha256, 'ffbf18322a0e648f3977b5424de46acf657607ede9e9297fbeafad1e428cd84d');
  assert.throws(() => review(['draft', dir]), /new private/);
  assert.throws(() => review(['draft', join(store, 'unwanted')]), /outside/);
});

test('wrong package, modified fields or invalid copy fail before rendering', () => {
  for (const update of [
    (x) => { x.package = 'com.wrong.app'; }, (x) => { x.listing.name = 'x'.repeat(26); },
    (x) => { x.listing.subtitle = 'x'.repeat(51); }, (x) => { x.listing.description = 'TBD'; },
    (x) => { x.listing.whatsNew = ''; }, (x) => { x.visualApproval = true; }, (x) => { x.icon = '../wrong.png'; },
  ]) {
    const cfg = structuredClone(draft.cfg);
    update(cfg);
    assert.throws(() => checkListing(cfg));
  }
});

test('exact mixed-denomination quote and private declaration schema', () => {
  assert.deepEqual(checkPublisher(owner(), draft), ['01.png', '02.png', '03.png', '04.png']);
  assert.throws(() => checkPublisher(draft.form, draft));
  for (const field of ['portal', 'approval']) {
    for (const [name, value] of Object.entries(draft.form[field])) {
      if (value !== false) continue;
      const data = owner();
      data[field][name] = false;
      assert.throws(() => checkPublisher(data, draft), new RegExp(name));
    }
  }
});

for (const [what, update] of [
  ['unexpected form fields', (d) => { d.extra = 'redacted'; }],
  ['broken contact', (d) => { d.supportEmail = 'nobody'; }],
  ['overlapping legal pages', (d) => { d.termsUrl = d.privacyUrl + '/'; }],
  ['unconfirmed zero', (d) => { d.portal.fees.registration = null; }],
  ['floating-point charge', (d) => { d.portal.fees.appMint.SOL = 0.1; }],
  ['one lamport discrepancy', (d) => { d.portal.totals.SOL = '0.3'; }],
  ['omitted currency', (d) => { delete d.portal.totals.USD; }],
  ['replaced artwork', (d) => { d.approval.bannerSha256 = sha('different'); }],
  ['edited copy', (d) => { d.approval.configSha256 = sha('different'); }],
  ['missing captures', (d) => { d.approval.screenshots.pop(); }],
  ['duplicate capture', (d) => { d.approval.screenshots.push(sha(captures[0])); }],
]) {
  test(`reject ${what}`, () => {
    const data = owner();
    update(data);
    assert.throws(() => checkPublisher(data, draft));
  });
}

test('unusable private, reserved and credential-bearing URLs or impossible dates fail', () => {
  for (const bad of ['http://app.unit.demo', 'https://localhost/', 'https://0x7f000001', 'https://[::1]',
    'https://org.example.org', 'https://me@public.unit.demo/', 'https://public.unit.demo/?key=blocked']) {
    assert.throws(() => publicLink(bad));
  }
  assert.throws(() => instant('2025-02-29T00:00:00Z'));
});

test('RGB, order and matching dimensions accepted in both orientations', () => {
  for (const [w, h] of [[9, 16], [16, 9]]) {
    const images = captures.map((_, i) => pattern(i, w, h));
    assert.deepEqual(checkImages([draft.icon, draft.banner, ...images]), { screenshots: 4, dimensions: [w, h] });
  }
});

test('opacity, ratio, duplicate, geometry, corrupt or appended PNG evidence fail', () => {
  for (const bad of [pattern(7, 9, 16, false), pattern(7, 8), captures[0], pattern(7, 18, 32),
    captures[3].subarray(0, -4), Buffer.concat([captures[3], Buffer.from('trailing')])]) {
    assert.throws(() => checkImages([draft.icon, draft.banner, ...captures.slice(0, 3), bad]));
  }
  assert.throws(() => checkImages([draft.banner, draft.icon]));
});

test('require arm64 equivalents for packaged native libraries and inspect ELF header', () => {
  const elf = Buffer.alloc(64);
  elf.writeUInt32BE(0x7f454c46);
  elf[4] = 2; elf[5] = 1;
  elf.writeUInt16LE(3, 16); elf.writeUInt16LE(183, 18);
  const x86 = { 'lib/x86_64/libdemo.so': 'other' };
  assert.match(architecture(sample), /No packaged/);
  assert.match(architecture(zip({ ...x86, 'lib/arm64-v8a/libdemo.so': elf })), /arm64/);
  assert.throws(() => architecture(zip(x86)), /Missing an arm64/);
  assert.throws(() => architecture(zip({ 'lib/arm64-v8a/libdemo.so': 'other' })), /AArch64/);
  assert.throws(() => architecture(zip({ '../libdemo.so': elf })), /entry/);
});

// Simulate only the local tools' reported facts, under a temporary PATH in a child process.
// The normal CLI has no alternate verification path and does not take test switches.
function rehearse(t, change = () => {}, apk = sample) {
  const base = temp(t);
  const input = join(base, 'input');
  const out = join(base, 'out');
  mkdirSync(input);
  const data = owner(apk);
  const key = `android/${parsed.tag}/${parsed.apkFilename}`;
  const meta = {
    tag: parsed.tag, versionName: parsed.versionName, versionCode: parsed.versionCode,
    channel: 'rc', prerelease: true, applicationId: 'com.opensquadron.app', minSdk: '26', targetSdk: '35',
    commit, builtAt, pushEnabled: false, certSha256: cert, signingSchemes: { v1: false, v2: true, v3: true },
    apk: { filename: parsed.apkFilename, size: apk.length, sha256: sha(apk), key, url: null },
    checksum: { filename: parsed.checksumFilename, key: key + '.sha256', url: null },
  };
  const state = {
    hash: sha(apk), checksum: `${sha(apk)}  ${parsed.apkFilename}\n`, cert, debug: false,
    target: commit, id: meta.applicationId, code: meta.versionCode, aligned: true,
  };
  for (let i = 0; i < 4; i++) writeFileSync(join(input, `0${i + 1}.png`), captures[i]);
  writeFileSync(join(input, parsed.apkFilename), apk);
  change({ input, base, state, data, meta });
  writeFileSync(join(input, 'publisher.json'), json(data));
  writeFileSync(join(input, parsed.metadataFilename), state.rawMetadata ?? json(meta));
  writeFileSync(join(input, parsed.checksumFilename), state.checksum);
  const shim = (name, script) => writeFileSync(join(base, name), '#!/bin/sh\nset -eu\n' + script + '\n', { mode: 0o700 });
  shim('git', `[ "$1 $2 $3" = "--no-replace-objects rev-parse --verify" ]
case "$4" in
  'refs/tags/${sourceTag}^{commit}') echo '${state.target}' ;;
  'refs/tags/${parsed.tag}^{commit}') echo '${commit}' ;;
  *) exit 8 ;;
esac`);
  shim('zipalign', `[ "$1" = "-c" ] && exit ${state.aligned ? 0 : 1}`);
  shim('apksigner', `[ "$1" = "verify" ]
cat <<'END'
Verifies
Verified using v1 scheme (JAR signing): false
Verified using v2 scheme (APK Signature Scheme v2): true
Verified using v3 scheme (APK Signature Scheme v3): true
Number of signers: 1
Signer #1 certificate SHA-256 digest: ${state.cert}
END`);
  shim('aapt2', `[ "$1" = "dump" ]
if [ "$2" = "badging" ]; then
cat <<'END'
package: name='${state.id}' versionCode='${state.code}' versionName='${parsed.versionName}'
sdkVersion:'26'
targetSdkVersion:'35'
${state.debug ? 'application-debuggable' : ''}
END
else
cat <<'END'
N: android=http://schemas.android.com/apk/res/android (line=7)
  E: manifest (line=7)
    E: application (line=22)
      E: service (line=57)
        A: http://schemas.android.com/apk/res/android:name(0x01010003)="opensquadron.push.PushService" (Raw: "opensquadron.push.PushService")
        A: http://schemas.android.com/apk/res/android:enabled(0x0101000e)=(type 0x12)0x0
END
fi`);
  const result = spawnSync(process.execPath, [join(import.meta.dirname, 'check.mjs'), 'bundle', input, out, state.hash], {
    encoding: 'utf8', env: { PATH: base + ':' + process.env.PATH, ANDROID_BUILD_TOOLS_DIR: base, TMPDIR: base },
  });
  assert.equal(result.error, undefined);
  assert.doesNotMatch(result.stdout + result.stderr, /@unit\.demo|Synthetic test|SHOULD_STAY_PRIVATE/);
  return { result, out, input };
}

test('full synthetic offline packet preserves inputs, rechecks hashes and grants no approval', (t) => {
  const { result, out, input } = rehearse(t);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /submission-authorized=false/);
  const manifest = readFileSync(join(out, 'SHA256SUMS'), 'utf8');
  assert.match(result.stdout, new RegExp(sha(manifest)));
  for (const row of manifest.trim().split('\n')) {
    const [expected, name] = row.split('  ');
    assert.equal(sha(readFileSync(join(out, name))), expected);
  }
  for (const name of [parsed.apkFilename, parsed.metadataFilename, parsed.checksumFilename, '01.png', '04.png']) {
    assert.deepEqual(readFileSync(join(out, name)), readFileSync(join(input, name)));
  }
  assert.equal(JSON.parse(readFileSync(join(out, 'status.json'))).submissionAuthorized, false);
  assert.equal(existsSync(join(out, 'publisher.json')), false);
});

for (const [what, update, reason] of [
  ['mismatched independent digest', ({ state }) => { state.hash = sha('other'); }, /independent/],
  ['different freeze tags', ({ state }) => { state.target = '5'.repeat(40); }, /same approved/],
  ['replaced APK', ({ input }) => writeFileSync(join(input, parsed.apkFilename), 'changed'), /checksum/],
  ['bad checksum', ({ state }) => { state.checksum += 'extra'; }, /checksum/],
  ['earlier device captures', ({ data }) => { data.approval.capturedAt = '2024-01-01T00:00:00Z'; }, /after it is built/],
  ['altered source metadata', ({ meta }) => { meta.commit = '4'.repeat(40); }, /metadata differs/],
  ['duplicate metadata key', ({ state, meta }) => { state.rawMetadata = '{"commit":"SHOULD_STAY_PRIVATE",' + json(meta).toString().slice(1); }, /unmodified metadata/],
  ['unexpected metadata', ({ meta }) => { meta.sensitive = 'SHOULD_STAY_PRIVATE'; }, /metadata differs/],
  ['wrong certificate on APK', ({ state }) => { state.cert = '0'.repeat(64); }, /Android verification/],
  ['release marked debug', ({ state }) => { state.debug = true; }, /Android verification/],
  ['wrong application ID', ({ state }) => { state.id = 'com.other.application'; }, /Android verification/],
  ['wrong version code', ({ state }) => { state.code++; }, /Android verification/],
  ['misaligned APK', ({ state }) => { state.aligned = false; }, /Android verification/],
  ['different push configuration', ({ data }) => { data.release.pushEnabled = true; }, /Android verification/],
  ['unexpected file', ({ input }) => writeFileSync(join(input, 'extra'), 'SHOULD_STAY_PRIVATE'), /Provide only/],
  ['out of order image', ({ data }) => { data.approval.screenshots.reverse(); }, /ordered screenshots/],
  ['image symlink', ({ input }) => {
    rmSync(join(input, '01.png'));
    symlinkSync(join(input, '02.png'), join(input, '01.png'));
  }, /unreadable/],
]) {
  test(`block ${what} and leave no packet`, (t) => {
    const { result, out } = rehearse(t, update);
    assert.equal(result.status, 1);
    assert.match(result.stderr, reason);
    assert.equal(existsSync(out), false);
  });
}

test('rehearsal-only code in an otherwise matching package blocks the packet', (t) => {
  const { result, out } = rehearse(t, undefined, zip({ 'classes.dex': DEVICE_CHECK[0] }));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /release content/);
  assert.equal(existsSync(out), false);
});
