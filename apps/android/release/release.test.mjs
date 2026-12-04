// node --test apps/android/release/release.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';

import {
  REPO_ROOT,
  buildR2PutHeaders,
  canonicalS3Path,
  certDerToSha256,
  formatSha256Sum,
  normalizeCertSha256,
  parseAapt2Badging,
  parseApksignerOutput,
  parseCertSha256List,
  parseGoogleServicesJson,
  parseManifestXmlTree,
  parseReleaseTag,
  readOwnerAppId,
  readPinnedKeystore,
  verifySha256SumFile,
} from './lib.mjs';
import { resolveReleasePlan, verifyGitReleaseState } from './parse-tag.mjs';
import { prepareKeystore } from './prepare-keystore.mjs';
import { prepareFirebase } from './prepare-firebase.mjs';
import { signApk } from './sign-apk.mjs';
import { verifyApk } from './verify-apk.mjs';
import { publishToR2, resolveR2Auth } from './publish-r2.mjs';
import { renderReleaseNotes, renderStepSummary } from './release-notes.mjs';
import { cleanupReleaseSecrets } from './cleanup.mjs';

function makeTempDir(prefix = 'osq-android-release-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Writes a minimal valid ZIP file (used as a synthetic APK archive in offline tests). */
function buildZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  Object.entries(files).forEach(([name, content], index) => {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const method = index === 0 ? 8 : 0;
    const body = method === 8 ? deflateRawSync(data) : data;
    const nameBytes = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, body);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + body.length;
  });
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

/** Generates a real PKCS12 keystore via `keytool` in a temporary directory and returns its DER SHA-256. */
function createEphemeralKeystore(dir, alias = 'opensquadron', pass = 'osq-ks-pass') {
  const ksPath = join(dir, 'ephemeral.p12');
  execFileSync(
    'keytool',
    [
      '-genkeypair',
      '-v',
      '-keystore',
      ksPath,
      '-storetype',
      'PKCS12',
      '-keyalg',
      'RSA',
      '-keysize',
      '2048',
      '-validity',
      '365',
      '-alias',
      alias,
      '-dname',
      'CN=OpenSquadron Test, O=OpenSquadron, C=US',
      '-storepass:env',
      'TEST_KS_PASS',
      '-keypass:env',
      'TEST_KS_PASS',
    ],
    {
      env: { ...process.env, TEST_KS_PASS: pass },
      stdio: 'ignore',
    },
  );
  const der = execFileSync(
    'keytool',
    [
      '-exportcert',
      '-keystore',
      ksPath,
      '-alias',
      alias,
      '-storepass:env',
      'TEST_KS_PASS',
    ],
    {
      env: { ...process.env, TEST_KS_PASS: pass },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const certSha256 = certDerToSha256(der);
  const base64 = readFileSync(ksPath).toString('base64');
  return { ksPath, alias, pass, certSha256, base64 };
}

test('parseReleaseTag parses stable and rc tags with strictly monotonic versionCode', () => {
  const rc1 = parseReleaseTag('android-0.1.0-rc1');
  const rc2 = parseReleaseTag('android-0.1.0-rc2');
  const stable = parseReleaseTag('android-0.1.0');
  const nextRc = parseReleaseTag('android-0.1.1-rc1');
  const major = parseReleaseTag('android-1.0.0');

  assert.equal(rc1.versionName, '0.1.0-rc1');
  assert.equal(rc1.versionCode, 10001);
  assert.equal(rc1.prerelease, true);
  assert.equal(rc1.channel, 'rc');
  assert.equal(rc1.apkFilename, 'opensquadron-0.1.0-rc1.apk');
  assert.equal(rc1.checksumFilename, 'opensquadron-0.1.0-rc1.apk.sha256');
  assert.equal(rc1.metadataFilename, 'opensquadron-0.1.0-rc1.release.json');

  assert.equal(stable.versionName, '0.1.0');
  assert.equal(stable.versionCode, 10099);
  assert.equal(stable.prerelease, false);
  assert.equal(stable.channel, 'stable');

  assert.ok(rc1.versionCode < rc2.versionCode);
  assert.ok(rc2.versionCode < stable.versionCode);
  assert.ok(stable.versionCode < nextRc.versionCode);
  assert.ok(nextRc.versionCode < major.versionCode);

  for (const bad of [
    '',
    'v0.1.0',
    '0.1.0-rc1',
    'android-0.1',
    'android-0.1.0-rc0',
    'android-0.1.0-rc01',
    'android-0.1.0-rc99',
    'android-0.1.0-beta1',
    'android-01.0.0',
    'android-0.100.0',
  ]) {
    assert.throws(() => parseReleaseTag(bad), `should reject "${bad}"`);
  }
});

test('repository metadata pins appId and release keystore fingerprint', () => {
  const appId = readOwnerAppId(REPO_ROOT);
  assert.equal(appId, 'com.chaintail.opensquadron');

  const pinned = readPinnedKeystore(REPO_ROOT);
  assert.equal(pinned.alias, 'opensquadron');
  assert.match(pinned.sha256, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
});

test('normalizeCertSha256 normalizes compact and colon-separated fingerprints', () => {
  const compact = 'c2fab806d50eba6d048a37b97cd266f2a84237e4a235f8b28ca8e6d1ee26f9a4';
  const expected =
    'C2:FA:B8:06:D5:0E:BA:6D:04:8A:37:B9:7C:D2:66:F2:A8:42:37:E4:A2:35:F8:B2:8C:A8:E6:D1:EE:26:F9:A4';
  assert.equal(normalizeCertSha256(compact), expected);
  assert.equal(normalizeCertSha256(expected.toLowerCase()), expected);
  assert.deepEqual(parseCertSha256List(`${compact}, ${expected}`), [expected, expected]);
  assert.throws(() => normalizeCertSha256('not-hex'));
  assert.throws(() => normalizeCertSha256('C2:FA:B8'));
});

test('parse-tag verifies git tag ancestry on main and release/* branches', () => {
  const dir = makeTempDir('osq-git-tag-');
  try {
    const git = (...args) =>
      execFileSync('git', ['-C', dir, ...args], {
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'Test Runner',
          GIT_AUTHOR_EMAIL: 'test@opensquadron.invalid',
          GIT_COMMITTER_NAME: 'Test Runner',
          GIT_COMMITTER_EMAIL: 'test@opensquadron.invalid',
        },
        stdio: 'pipe',
      });

    git('init', '-b', 'main');
    writeFileSync(join(dir, 'README.md'), 'init\n');
    git('add', 'README.md');
    git('commit', '-m', 'init');
    git('tag', 'android-0.1.0-rc1');

    const onMain = verifyGitReleaseState(dir, 'android-0.1.0-rc1');
    assert.equal(onMain.releaseBranch, 'main');
    assert.match(onMain.commitSha, /^[0-9a-f]{40}$/);

    // Release branch tag succeeds
    git('checkout', '-b', 'release/cut1');
    writeFileSync(join(dir, 'README.md'), 'cut1\n');
    git('add', 'README.md');
    git('commit', '-m', 'cut1');
    git('tag', 'android-0.1.0');
    const onRelease = verifyGitReleaseState(dir, 'android-0.1.0');
    assert.equal(onRelease.releaseBranch, 'release/cut1');

    // Unmerged feature branch tag fails
    git('checkout', '-b', 'feature/unmerged', 'main');
    writeFileSync(join(dir, 'README.md'), 'feature\n');
    git('add', 'README.md');
    git('commit', '-m', 'feature');
    git('tag', 'android-0.2.0-rc1');
    assert.throws(
      () => verifyGitReleaseState(dir, 'android-0.2.0-rc1'),
      /not reachable from main or any release\/\*/,
    );

    // Tag pointing to different commit fails
    assert.throws(() => verifyGitReleaseState(dir, 'android-0.1.0-rc1'), /points to .* but HEAD is/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveReleasePlan writes expected GitHub outputs', () => {
  const dir = makeTempDir('osq-plan-');
  try {
    const outFile = join(dir, 'github_output.txt');
    const plan = resolveReleasePlan({
      tag: 'android-0.1.0-rc1',
      publish: false,
      checkGit: false,
      repoRoot: REPO_ROOT,
      githubOutput: outFile,
    });
    assert.equal(plan.versionCode, 10001);
    const out = readFileSync(outFile, 'utf8');
    assert.match(out, /^tag=android-0\.1\.0-rc1$/m);
    assert.match(out, /^version_name=0\.1\.0-rc1$/m);
    assert.match(out, /^version_code=10001$/m);
    assert.match(out, /^prerelease=true$/m);
    assert.match(out, /^publish=false$/m);
    assert.match(out, /^application_id=com\.chaintail\.opensquadron$/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prepare-keystore decodes keystore, checks DER cert SHA-256 via keytool, and cleans up on mismatch', () => {
  const dir = makeTempDir('osq-ks-test-');
  try {
    const ks = createEphemeralKeystore(dir, 'opensquadron', 'osq-ks-pw');
    const outDir = join(dir, 'decoded');
    const ghOut = join(dir, 'gh-out.txt');

    const ok = prepareKeystore({
      env: {
        ...process.env,
        ANDROID_KEYSTORE_BASE64: ks.base64,
        ANDROID_KEYSTORE_PASSWORD: ks.pass,
        ANDROID_KEY_ALIAS: ks.alias,
        ANDROID_KEY_PASSWORD: ks.pass,
        ANDROID_CERT_SHA256: ks.certSha256,
      },
      outDir,
      expectedCertSha256: ks.certSha256,
      expectedAlias: ks.alias,
      githubOutput: ghOut,
    });

    assert.equal(ok.certSha256, ks.certSha256);
    assert.equal(statSync(ok.keystorePath).mode & 0o777, 0o600);
    assert.match(readFileSync(ghOut, 'utf8'), new RegExp(`cert_sha256=${ks.certSha256}`));

    // Wrong expected fingerprint rejects and deletes the decoded keystore file
    const badDir = join(dir, 'decoded-bad');
    const wrongPin = '00:'.repeat(31) + '00';
    assert.throws(
      () =>
        prepareKeystore({
          env: {
            ...process.env,
            ANDROID_KEYSTORE_BASE64: ks.base64,
            ANDROID_KEYSTORE_PASSWORD: ks.pass,
            ANDROID_KEY_ALIAS: ks.alias,
            ANDROID_KEY_PASSWORD: ks.pass,
          },
          outDir: badDir,
          expectedCertSha256: wrongPin,
          expectedAlias: ks.alias,
        }),
      /certificate SHA-256 mismatch/,
    );
    assert.equal(existsSync(join(badDir, 'release.keystore')), false);

    // Mismatched ANDROID_CERT_SHA256 fails loudly
    assert.throws(
      () =>
        prepareKeystore({
          env: {
            ...process.env,
            ANDROID_KEYSTORE_BASE64: ks.base64,
            ANDROID_KEYSTORE_PASSWORD: ks.pass,
            ANDROID_KEY_ALIAS: ks.alias,
            ANDROID_KEY_PASSWORD: ks.pass,
            ANDROID_CERT_SHA256: wrongPin,
          },
          outDir: join(dir, 'decoded-al-bad'),
          expectedCertSha256: ks.certSha256,
          expectedAlias: ks.alias,
        }),
      /not listed in ANDROID_CERT_SHA256/,
    );

    // Missing secret fails loudly with exact name
    assert.throws(
      () => prepareKeystore({ env: {}, expectedCertSha256: ks.certSha256, expectedAlias: ks.alias }),
      /ANDROID_KEYSTORE_BASE64/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prepare-firebase disables push when secret absent and validates package when present', () => {
  const dir = makeTempDir('osq-fb-');
  try {
    const target = join(dir, 'google-services.json');
    const ghOut = join(dir, 'out.txt');
    writeFileSync(target, '{"stale":true}\n');

    // Absent secret removes stale file and sets push_enabled=false
    const off = prepareFirebase({
      env: {},
      targetPath: target,
      applicationId: 'com.chaintail.opensquadron',
      githubOutput: ghOut,
    });
    assert.equal(off.pushEnabled, false);
    assert.equal(existsSync(target), false);
    assert.match(readFileSync(ghOut, 'utf8'), /^push_enabled=false$/m);

    // Valid raw JSON enables push
    const validDoc = JSON.stringify({
      project_info: { project_id: 'opensquadron-prod' },
      client: [{ client_info: { android_client_info: { package_name: 'com.chaintail.opensquadron' } } }],
    });
    const onRaw = prepareFirebase({
      env: { ANDROID_GOOGLE_SERVICES_JSON: validDoc },
      targetPath: target,
      applicationId: 'com.chaintail.opensquadron',
    });
    assert.equal(onRaw.pushEnabled, true);
    assert.equal(onRaw.projectId, 'opensquadron-prod');
    assert.equal(statSync(target).mode & 0o777, 0o600);

    // Valid base64-encoded JSON enables push
    const onB64 = prepareFirebase({
      env: { ANDROID_GOOGLE_SERVICES_JSON: Buffer.from(validDoc, 'utf8').toString('base64') },
      targetPath: target,
      applicationId: 'com.chaintail.opensquadron',
    });
    assert.equal(onB64.pushEnabled, true);

    // Wrong package name fails
    const wrongPkg = JSON.stringify({
      project_info: { project_id: 'other' },
      client: [{ client_info: { android_client_info: { package_name: 'com.other.app' } } }],
    });
    assert.throws(
      () => parseGoogleServicesJson(wrongPkg, 'com.chaintail.opensquadron'),
      /does not include package/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parsers handle apksigner, aapt2 badging, and aapt2 xmltree output accurately', () => {
  const sigOut = [
    'Verifies',
    'Verified using v1 scheme (JAR signing): true',
    'Verified using v2 scheme (APK Signature Scheme v2): true',
    'Verified using v3 scheme (APK Signature Scheme v3): true',
    'Number of signers: 1',
    'Signer #1 certificate DN: CN=OpenSquadron',
    'Signer #1 certificate SHA-256 digest: c2fab806d50eba6d048a37b97cd266f2a84237e4a235f8b28ca8e6d1ee26f9a4',
  ].join('\n');
  const sig = parseApksignerOutput(sigOut);
  assert.equal(sig.verifies, true);
  assert.equal(sig.v1, true);
  assert.equal(sig.v2, true);
  assert.equal(sig.v3, true);
  assert.equal(sig.signerCount, 1);
  assert.equal(
    sig.signers[0].sha256,
    'C2:FA:B8:06:D5:0E:BA:6D:04:8A:37:B9:7C:D2:66:F2:A8:42:37:E4:A2:35:F8:B2:8C:A8:E6:D1:EE:26:F9:A4',
  );

  const badgingOut = [
    "package: name='com.chaintail.opensquadron' versionCode='10001' versionName='0.1.0-rc1' compileSdkVersion='35'",
    "sdkVersion:'26'",
    "targetSdkVersion:'35'",
    "application-label:'OpenSquadron'",
  ].join('\n');
  const badging = parseAapt2Badging(badgingOut);
  assert.equal(badging.packageName, 'com.chaintail.opensquadron');
  assert.equal(badging.versionCode, 10001);
  assert.equal(badging.versionName, '0.1.0-rc1');
  assert.equal(badging.debuggable, false);

  const xmlPushOff = [
    'N: android=http://schemas.android.com/apk/res/android (line=7)',
    '  E: manifest (line=7)',
    '    E: application (line=22)',
    '      A: http://schemas.android.com/apk/res/android:allowBackup(0x01010280)=false',
    '      E: service (line=57)',
    '        A: http://schemas.android.com/apk/res/android:name(0x01010003)="opensquadron.push.PushService" (Raw: "opensquadron.push.PushService")',
    '        A: http://schemas.android.com/apk/res/android:enabled(0x0101000e)=(type 0x12)0x0',
    '        A: http://schemas.android.com/apk/res/android:exported(0x01010010)=(type 0x12)0x0',
  ].join('\n');
  const parsedOff = parseManifestXmlTree(xmlPushOff);
  assert.equal(parsedOff.applicationDebuggable, false);
  assert.equal(parsedOff.pushServiceFound, true);
  assert.equal(parsedOff.pushServiceEnabled, false);

  const xmlPushOn = xmlPushOff.replace('(type 0x12)0x0', 'true');
  const parsedOn = parseManifestXmlTree(xmlPushOn);
  assert.equal(parsedOn.pushServiceEnabled, true);
});

test('end-to-end sign, verify, checksum, release notes, and cleanup with test build-tools', () => {
  const dir = makeTempDir('osq-e2e-');
  try {
    const ks = createEphemeralKeystore(dir, 'opensquadron', 'osq-e2e-pw');
    const unsignedApk = join(dir, 'app-release-unsigned.apk');
    writeFileSync(
      unsignedApk,
      buildZip({
        'classes.dex': 'Lopensquadron/shell/ShellActivity;',
        'AndroidManifest.xml': 'opensquadron',
      }),
    );

    const toolsDir = join(dir, 'build-tools');
    const stateFile = join(dir, 'tool-state.json');
    writeFileSync(
      stateFile,
      JSON.stringify({
        certHex: ks.certSha256.replaceAll(':', '').toLowerCase(),
        appId: 'com.chaintail.opensquadron',
        versionName: '0.1.0-rc1',
        versionCode: 10001,
        debuggable: false,
        pushEnabled: false,
        v2: true,
      }),
    );

    // Write executable stub build tools that delegate inspection to tool-state.json
    const makeBin = (name, script) => {
      const p = join(toolsDir, name);
      writeFileSync(p, `#!/usr/bin/env node\n${script}\n`, { mode: 0o755 });
      chmodSync(p, 0o755);
    };
    execFileSync('mkdir', ['-p', toolsDir]);

    makeBin(
      'zipalign',
      `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      if (args.includes('-c')) process.exit(0);
      const src = args[args.length - 2];
      const dst = args[args.length - 1];
      fs.copyFileSync(src, dst);
      `,
    );
    makeBin(
      'apksigner',
      `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
      if (args[0] === 'sign') {
        if (!process.env.ANDROID_KEYSTORE_PASSWORD || !process.env.ANDROID_KEY_PASSWORD) {
          console.error('missing env pass');
          process.exit(2);
        }
        const outIdx = args.indexOf('--out');
        const outPath = args[outIdx + 1];
        const inPath = args[args.length - 1];
        fs.copyFileSync(inPath, outPath);
        process.exit(0);
      }
      if (args[0] === 'verify') {
        console.log('Verifies');
        console.log('Verified using v1 scheme (JAR signing): true');
        console.log('Verified using v2 scheme (APK Signature Scheme v2): ' + state.v2);
        console.log('Verified using v3 scheme (APK Signature Scheme v3): true');
        console.log('Number of signers: 1');
        console.log('Signer #1 certificate DN: CN=OpenSquadron');
        console.log('Signer #1 certificate SHA-256 digest: ' + state.certHex);
        process.exit(0);
      }
      process.exit(2);
      `,
    );
    makeBin(
      'aapt2',
      `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
      if (args[0] === 'dump' && args[1] === 'badging') {
        console.log("package: name='" + state.appId + "' versionCode='" + state.versionCode + "' versionName='" + state.versionName + "'");
        console.log("sdkVersion:'26'");
        console.log("targetSdkVersion:'35'");
        if (state.debuggable) console.log('application-debuggable');
        process.exit(0);
      }
      if (args[0] === 'dump' && args[1] === 'xmltree') {
        console.log('N: android=http://schemas.android.com/apk/res/android (line=7)');
        console.log('  E: manifest (line=7)');
        console.log('    E: application (line=22)');
        if (state.debuggable) console.log('      A: http://schemas.android.com/apk/res/android:debuggable(0x0101000f)=true');
        console.log('      E: service (line=57)');
        console.log('        A: http://schemas.android.com/apk/res/android:name(0x01010003)="opensquadron.push.PushService"');
        console.log('        A: http://schemas.android.com/apk/res/android:enabled(0x0101000e)=' + state.pushEnabled);
        process.exit(0);
      }
      process.exit(2);
      `,
    );

    const signedApk = join(dir, 'dist/opensquadron-0.1.0-rc1.apk');
    const signEnv = {
      ...process.env,
      ANDROID_KEYSTORE_PASSWORD: ks.pass,
      ANDROID_KEY_ALIAS: ks.alias,
      ANDROID_KEY_PASSWORD: ks.pass,
    };
    const signed = signApk({
      unsignedApk,
      keystorePath: ks.ksPath,
      outApk: signedApk,
      buildToolsDir: toolsDir,
      env: signEnv,
    });
    assert.equal(signed.outApk, signedApk);

    // Happy path (push off)
    const verified = verifyApk({
      apkPath: signedApk,
      tag: 'android-0.1.0-rc1',
      expectedCertSha256: ks.certSha256,
      assetlinksCertSha256: ks.certSha256,
      expectedPush: false,
      commitSha: '0123456789abcdef0123456789abcdef01234567',
      r2PublicUrl: 'https://releases.opensquadron.invalid',
      buildToolsDir: toolsDir,
    });
    assert.equal(verified.ok, true);
    assert.equal(verified.metadata.versionCode, 10001);
    assert.equal(verified.metadata.pushEnabled, false);
    assert.equal(verified.metadata.certSha256, ks.certSha256);

    const checkSum = verifySha256SumFile(verified.checksumPath, signedApk);
    assert.equal(checkSum.sha256, verified.metadata.apk.sha256);
    assert.equal(checkSum.filename, 'opensquadron-0.1.0-rc1.apk');

    const notes = renderReleaseNotes(verified.metadata);
    assert.match(notes, /OpenSquadron Android 0\.1\.0-rc1/);
    assert.match(notes, /Off \(built without Firebase configuration\)/);
    assert.match(notes, new RegExp(ks.certSha256));
    assert.match(notes, /Not affiliated with Squads Labs/);

    const summary = renderStepSummary(verified.metadata, {
      published: true,
      r2Bucket: 'opensquadron-releases',
      r2ApkKey: verified.metadata.apk.key,
      r2ApkUrl: verified.metadata.apk.url,
      githubReleaseUrl: 'https://github.com/chaintail/opensquadron/releases/tag/android-0.1.0-rc1',
    });
    assert.match(summary, /android-0\.1\.0-rc1/);
    assert.match(summary, /opensquadron-releases/);

    // Negative cases: certificate mismatch, wrong version, debuggable, push mismatch
    writeFileSync(
      stateFile,
      JSON.stringify({
        certHex: '00'.repeat(32),
        appId: 'com.wrong.app',
        versionName: '9.9.9',
        versionCode: 999,
        debuggable: true,
        pushEnabled: true,
        v2: false,
      }),
    );
    const failed = verifyApk({
      apkPath: signedApk,
      tag: 'android-0.1.0-rc1',
      expectedCertSha256: ks.certSha256,
      expectedPush: false,
      buildToolsDir: toolsDir,
    });
    assert.equal(failed.ok, false);
    assert.ok(failed.findings.some((f) => f.startsWith('APKSIGNER_NO_V2')));
    assert.ok(failed.findings.some((f) => f.startsWith('CERT_MISMATCH')));
    assert.ok(failed.findings.some((f) => f.startsWith('APP_ID_MISMATCH')));
    assert.ok(failed.findings.some((f) => f.startsWith('VERSION_NAME_MISMATCH')));
    assert.ok(failed.findings.some((f) => f.startsWith('VERSION_CODE_MISMATCH')));
    assert.ok(failed.findings.some((f) => f.startsWith('APK_DEBUGGABLE')));
    assert.ok(failed.findings.some((f) => f.startsWith('MANIFEST_DEBUGGABLE')));
    assert.ok(failed.findings.some((f) => f.startsWith('PUSH_STATE_MISMATCH')));

    // Cleanup removes transient files
    const fbFile = join(dir, 'google-services.json');
    const ksDir = join(dir, 'ks-tmp');
    execFileSync('mkdir', ['-p', ksDir]);
    writeFileSync(join(ksDir, 'release.keystore'), 'x');
    writeFileSync(fbFile, '{}');
    cleanupReleaseSecrets({ keystoreDir: ksDir, firebaseTarget: fbFile });
    assert.equal(existsSync(ksDir), false);
    assert.equal(existsSync(fbFile), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('publish-r2 uploads APK, checksum, metadata, and channel pointer with valid SigV4 headers', async () => {
  const dir = makeTempDir('osq-r2-');
  const received = new Map();
  let corruptEtagKey = null;

  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      received.set(req.url, {
        method: req.method,
        headers: req.headers,
        body,
      });
      const md5 = createHash('md5').update(body).digest('hex');
      const etag = req.url === corruptEtagKey ? '"00000000000000000000000000000000"' : `"${md5}"`;
      res.writeHead(200, { ETag: etag });
      res.end();
    });
  });

  await new Promise((resolveReady) => server.listen(0, '127.0.0.1', resolveReady));
  const { port } = server.address();
  const endpoint = `http://127.0.0.1:${port}`;

  try {
    const apkPath = join(dir, 'opensquadron-0.1.0-rc1.apk');
    const checksumPath = join(dir, 'opensquadron-0.1.0-rc1.apk.sha256');
    const metadataPath = join(dir, 'opensquadron-0.1.0-rc1.release.json');
    const apkBytes = Buffer.from('APK-BINARY-PAYLOAD-010RC1');
    const apkSha = createHash('sha256').update(apkBytes).digest('hex');
    writeFileSync(apkPath, apkBytes);
    writeFileSync(checksumPath, formatSha256Sum(apkSha, 'opensquadron-0.1.0-rc1.apk'));
    writeFileSync(metadataPath, JSON.stringify({ tag: 'android-0.1.0-rc1', versionCode: 10001 }));

    const result = await publishToR2({
      apkPath,
      checksumPath,
      metadataPath,
      tag: 'android-0.1.0-rc1',
      bucket: 'opensquadron-releases',
      prefix: 'android',
      publicBaseUrl: 'https://releases.opensquadron.invalid',
      endpoint,
      env: {
        R2_ACCESS_KEY_ID: 'osq-r2-ak',
        R2_SECRET_ACCESS_KEY: 'osq-r2-sk',
      },
    });

    assert.equal(result.mode, 's3');
    assert.equal(result.latestKey, 'android/latest-rc.json');
    assert.equal(
      result.apkUrl,
      'https://releases.opensquadron.invalid/android/android-0.1.0-rc1/opensquadron-0.1.0-rc1.apk',
    );

    const apkReq = received.get(
      '/opensquadron-releases/android/android-0.1.0-rc1/opensquadron-0.1.0-rc1.apk',
    );
    assert.ok(apkReq, 'APK PUT should be received');
    assert.equal(apkReq.method, 'PUT');
    assert.equal(apkReq.headers['content-type'], 'application/vnd.android.package-archive');
    assert.equal(apkReq.headers['cache-control'], 'public, max-age=31536000, immutable');
    assert.equal(apkReq.headers['x-amz-content-sha256'], apkSha);
    assert.match(apkReq.headers.authorization, /^AWS4-HMAC-SHA256 Credential=osq-r2-ak\/\d{8}\/auto\/s3\/aws4_request/);
    assert.deepEqual(apkReq.body, apkBytes);

    const latestRcReq = received.get('/opensquadron-releases/android/latest-rc.json');
    assert.ok(latestRcReq, 'latest-rc.json PUT should be received');
    assert.equal(latestRcReq.headers['cache-control'], 'public, max-age=60, must-revalidate');

    // Stable release updates latest.json instead of latest-rc.json
    const stableResult = await publishToR2({
      apkPath,
      checksumPath,
      metadataPath,
      tag: 'android-0.1.0',
      bucket: 'opensquadron-releases',
      prefix: 'android',
      endpoint,
      env: {
        R2_ACCESS_KEY_ID: 'osq-r2-ak',
        R2_SECRET_ACCESS_KEY: 'osq-r2-sk',
      },
    });
    assert.equal(stableResult.latestKey, 'android/latest.json');
    assert.ok(received.has('/opensquadron-releases/android/latest.json'));

    // Corrupted ETag fails loudly
    corruptEtagKey = '/opensquadron-releases/android/android-0.1.0-rc1/opensquadron-0.1.0-rc1.apk';
    await assert.rejects(
      () =>
        publishToR2({
          apkPath,
          checksumPath,
          metadataPath,
          tag: 'android-0.1.0-rc1',
          bucket: 'opensquadron-releases',
          prefix: 'android',
          endpoint,
          env: {
            R2_ACCESS_KEY_ID: 'osq-r2-ak',
            R2_SECRET_ACCESS_KEY: 'osq-r2-sk',
          },
        }),
      /ETag mismatch/,
    );

    // Wrangler API token fallback invokes CLI with --remote
    const wranglerCalls = join(dir, 'wrangler-calls.jsonl');
    const stubWrangler = join(dir, 'stub-wrangler');
    writeFileSync(
      stubWrangler,
      `#!/usr/bin/env node
      const fs = require('node:fs');
      fs.appendFileSync(${JSON.stringify(wranglerCalls)}, JSON.stringify({
        args: process.argv.slice(2),
        hasToken: Boolean(process.env.CLOUDFLARE_API_TOKEN),
        accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
      }) + '\\n');
      `,
      { mode: 0o755 },
    );
    chmodSync(stubWrangler, 0o755);

    const wranglerRes = await publishToR2({
      apkPath,
      checksumPath,
      metadataPath,
      tag: 'android-0.1.0-rc1',
      bucket: 'opensquadron-releases',
      prefix: 'android',
      env: {
        CLOUDFLARE_R2_API_TOKEN: 'cf-tok',
        CLOUDFLARE_ACCOUNT_ID: 'acct-123',
      },
      wranglerBin: stubWrangler,
      wranglerPrefixArgs: [],
    });
    assert.equal(wranglerRes.mode, 'wrangler');
    const logged = readFileSync(wranglerCalls, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(logged.length, 4);
    assert.ok(logged.every((c) => c.args.includes('--remote') && c.hasToken && c.accountId === 'acct-123'));

    // Missing credentials fail loudly
    assert.throws(() => resolveR2Auth({}), /missing Cloudflare R2 credentials/);
  } finally {
    server.closeAllConnections?.();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SigV4 signer produces deterministic signature and RFC 3986 path encoding', () => {
  assert.equal(canonicalS3Path('my-bucket', 'android/android-0.1.0-rc1/app.apk'), '/my-bucket/android/android-0.1.0-rc1/app.apk');
  const fixedNow = new Date('2026-12-04T19:00:00.000Z');
  const first = buildR2PutHeaders({
    endpoint: 'https://acct.r2.cloudflarestorage.com',
    bucket: 'opensquadron-releases',
    key: 'android/android-0.1.0-rc1/opensquadron-0.1.0-rc1.apk',
    body: Buffer.from('abc'),
    contentType: 'application/vnd.android.package-archive',
    cacheControl: 'public, max-age=31536000, immutable',
    accessKeyId: 'ak-1',
    secretAccessKey: 'sk-1',
    now: fixedNow,
  });
  const second = buildR2PutHeaders({
    endpoint: 'https://acct.r2.cloudflarestorage.com',
    bucket: 'opensquadron-releases',
    key: 'android/android-0.1.0-rc1/opensquadron-0.1.0-rc1.apk',
    body: Buffer.from('abc'),
    contentType: 'application/vnd.android.package-archive',
    cacheControl: 'public, max-age=31536000, immutable',
    accessKeyId: 'ak-1',
    secretAccessKey: 'sk-1',
    now: fixedNow,
  });
  assert.equal(first.signature, second.signature);
  assert.equal(first.signedHeaders, 'cache-control;content-type;host;x-amz-content-sha256;x-amz-date');
});

test('android-release workflow names its runner in one place and references existing scripts safely', () => {
  const workflowPath = join(REPO_ROOT, '.github/workflows/android-release.yml');
  const text = readFileSync(workflowPath, 'utf8');

  // Exactly one runs-on line, defaulting to the self-hosted Android labels and overridable via vars.ANDROID_RELEASE_RUNNER
  const runsOnLines = text.split('\n').filter((l) => /^\s*runs-on:/.test(l));
  assert.equal(runsOnLines.length, 1, 'runner must be named in exactly one place');
  assert.match(runsOnLines[0], /\["self-hosted","linux","x64","opensquadron-android"\]/);
  assert.doesNotMatch(text, /\b(ubuntu|windows|macos)-[A-Za-z0-9.-]+/);
  assert.match(runsOnLines[0], /vars\.ANDROID_RELEASE_RUNNER/);

  // Tag trigger covers android-0.1.0-rc1
  assert.match(text, /"android-\*"/);

  // Every referenced node script exists on disk
  const scriptMatches = [...text.matchAll(/\bnode\s+(?:--test\s+)?((?:apps\/android\/[^\s\\"]+))/g)];
  assert.ok(scriptMatches.length >= 6);
  for (const [, relPath] of scriptMatches) {
    assert.equal(existsSync(join(REPO_ROOT, relPath)), true, `workflow references missing file ${relPath}`);
  }

  // No shell injection of inputs or github.ref_name directly inside run blocks
  const runBlocks = [...text.matchAll(/^\s*run:\s*(?:\|[\s\S]*?(?=\n\s{6}-|\n\s{4}\w|$)|.+)$/gm)];
  for (const [block] of runBlocks) {
    assert.doesNotMatch(block, /\$\{\{\s*(?:inputs\.|github\.ref_name)/);
  }
});

test('CLI entrypoints execute the full release pipeline end to end with chained GITHUB_OUTPUT', async () => {
  const dir = makeTempDir('osq-cli-e2e-');
  const received = new Map();
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      received.set(req.url, body);
      const md5 = createHash('md5').update(body).digest('hex');
      res.writeHead(200, { ETag: `"${md5}"` });
      res.end();
    });
  });
  await new Promise((resolveReady) => server.listen(0, '127.0.0.1', resolveReady));
  const { port } = server.address();

  try {
    const ks = createEphemeralKeystore(dir, 'opensquadron', 'osq-cli-pw');
    const unsignedApk = join(dir, 'app-release-unsigned.apk');
    writeFileSync(
      unsignedApk,
      buildZip({
        'classes.dex': 'Lopensquadron/shell/ShellActivity;',
        'AndroidManifest.xml': 'opensquadron',
      }),
    );

    const toolsDir = join(dir, 'tools');
    execFileSync('mkdir', ['-p', toolsDir]);
    const writeTool = (name, body) => {
      const p = join(toolsDir, name);
      writeFileSync(p, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
      chmodSync(p, 0o755);
    };
    writeTool(
      'zipalign',
      `const fs=require('node:fs'),a=process.argv.slice(2); if(!a.includes('-c')) fs.copyFileSync(a[a.length-2],a[a.length-1]);`,
    );
    writeTool(
      'apksigner',
      `const fs=require('node:fs'),a=process.argv.slice(2);
      if (a[0]==='sign') { fs.copyFileSync(a[a.length-1], a[a.indexOf('--out')+1]); process.exit(0); }
      console.log('Verifies\\nVerified using v1 scheme: true\\nVerified using v2 scheme: true\\nVerified using v3 scheme: true\\nNumber of signers: 1\\nSigner #1 certificate SHA-256 digest: ${ks.certSha256.replaceAll(':', '').toLowerCase()}');`,
    );
    writeTool(
      'aapt2',
      `const a=process.argv.slice(2);
      if (a[1]==='badging') {
        console.log("package: name='com.chaintail.opensquadron' versionCode='10001' versionName='0.1.0-rc1'\\nsdkVersion:'26'\\ntargetSdkVersion:'35'");
      } else {
        console.log('E: application\\n  E: service\\n    A: android:name="opensquadron.push.PushService"\\n    A: android:enabled=false');
      }`,
    );

    const parseOut = (file) =>
      Object.fromEntries(
        readFileSync(file, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => {
            const idx = l.indexOf('=');
            return [l.slice(0, idx), l.slice(idx + 1)];
          }),
      );

    const rel = (script) => join(REPO_ROOT, 'apps/android/release', script);
    const execFileAsync = promisify(execFile);
    const runNode = async (script, args, env = {}) => {
      const { stdout } = await execFileAsync(process.execPath, [script, ...args], {
        env: { ...process.env, ...env },
        encoding: 'utf8',
      });
      return stdout;
    };

    // 1. parse-tag
    const tagOutFile = join(dir, 'tag.out');
    await runNode(rel('parse-tag.mjs'), ['--tag', 'android-0.1.0-rc1', '--github-output', tagOutFile]);
    const tagOut = parseOut(tagOutFile);
    assert.equal(tagOut.version_name, '0.1.0-rc1');
    assert.equal(tagOut.version_code, '10001');

    // 2. prepare-keystore
    const ksOutFile = join(dir, 'ks.out');
    const ksDir = join(dir, 'ks-work');
    await runNode(
      rel('prepare-keystore.mjs'),
      [
        '--out-dir',
        ksDir,
        '--expected-cert-sha256',
        ks.certSha256,
        '--expected-alias',
        ks.alias,
        '--github-output',
        ksOutFile,
      ],
      {
        ANDROID_KEYSTORE_BASE64: ks.base64,
        ANDROID_KEYSTORE_PASSWORD: ks.pass,
        ANDROID_KEY_ALIAS: ks.alias,
        ANDROID_KEY_PASSWORD: ks.pass,
        ANDROID_CERT_SHA256: ks.certSha256,
      },
    );
    const ksOut = parseOut(ksOutFile);

    // 3. prepare-firebase (no secret -> push off)
    const fbOutFile = join(dir, 'fb.out');
    const fbTarget = join(dir, 'google-services.json');
    await runNode(
      rel('prepare-firebase.mjs'),
      ['--target', fbTarget, '--github-output', fbOutFile],
      { ANDROID_GOOGLE_SERVICES_JSON: '' },
    );
    const fbOut = parseOut(fbOutFile);
    assert.equal(fbOut.push_enabled, 'false');

    // 4. sign-apk
    const signOutFile = join(dir, 'sign.out');
    const apkDest = join(dir, 'dist', tagOut.apk_filename);
    await runNode(
      rel('sign-apk.mjs'),
      [
        '--unsigned',
        unsignedApk,
        '--keystore',
        ksOut.keystore_path,
        '--out',
        apkDest,
        '--build-tools-dir',
        toolsDir,
        '--github-output',
        signOutFile,
      ],
      {
        ANDROID_KEYSTORE_PASSWORD: ks.pass,
        ANDROID_KEY_ALIAS: ks.alias,
        ANDROID_KEY_PASSWORD: ks.pass,
      },
    );
    const signOut = parseOut(signOutFile);

    // 5. check-apk (release hygiene)
    await runNode(join(REPO_ROOT, 'apps/android/gradle/ci/check-apk.mjs'), [
      '--release',
      signOut.apk_path,
      '--forbid',
      'otherproduct',
    ]);

    // 6. verify-apk
    const verifyOutFile = join(dir, 'verify.out');
    await runNode(rel('verify-apk.mjs'), [
      '--apk',
      signOut.apk_path,
      '--tag',
      tagOut.tag,
      '--expected-cert-sha256',
      ks.certSha256,
      '--expected-push',
      fbOut.push_enabled,
      '--commit',
      tagOut.commit_sha,
      '--build-tools-dir',
      toolsDir,
      '--github-output',
      verifyOutFile,
    ]);
    const verifyOut = parseOut(verifyOutFile);
    assert.equal(verifyOut.cert_sha256, ks.certSha256);
    assert.equal(verifyOut.push_enabled, 'false');

    // 7. publish-r2
    const r2OutFile = join(dir, 'r2.out');
    await runNode(
      rel('publish-r2.mjs'),
      [
        '--apk',
        signOut.apk_path,
        '--checksum',
        verifyOut.checksum_path,
        '--metadata',
        verifyOut.metadata_path,
        '--tag',
        tagOut.tag,
        '--bucket',
        'opensquadron-releases',
        '--public-url',
        'https://releases.opensquadron.invalid',
        '--endpoint',
        `http://127.0.0.1:${port}`,
        '--github-output',
        r2OutFile,
      ],
      {
        R2_ACCESS_KEY_ID: 'cli-ak',
        R2_SECRET_ACCESS_KEY: 'cli-sk',
      },
    );
    const r2Out = parseOut(r2OutFile);
    assert.equal(received.size, 4);

    // 8. release-notes (notes and summary)
    const notesPath = join(dir, 'notes.md');
    await runNode(rel('release-notes.mjs'), [
      `--metadata=${verifyOut.metadata_path}`,
      `--r2-apk-url=${r2Out.r2_apk_url}`,
      `--r2-checksum-url=${r2Out.r2_checksum_url}`,
      `--out=${notesPath}`,
    ]);
    assert.match(readFileSync(notesPath, 'utf8'), /opensquadron-0\.1\.0-rc1\.apk/);

    const summaryText = await runNode(rel('release-notes.mjs'), [
      '--summary',
      '--published',
      `--metadata=${verifyOut.metadata_path}`,
      `--r2-bucket=${r2Out.r2_bucket}`,
      `--r2-apk-key=${r2Out.r2_apk_key}`,
      `--r2-apk-url=${r2Out.r2_apk_url}`,
      '--release-url=https://github.com/chaintail/opensquadron/releases/tag/android-0.1.0-rc1',
    ]);
    assert.match(summaryText, /android-0\.1\.0-rc1/);

    // 9. cleanup
    await runNode(rel('cleanup.mjs'), ['--keystore-dir', ksDir, '--firebase-target', fbTarget]);
    assert.equal(existsSync(ksDir), false);
    assert.equal(existsSync(fbTarget), false);
  } finally {
    server.closeAllConnections?.();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
