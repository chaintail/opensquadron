import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_FORBIDDEN_STRINGS,
  scanBundleForForbiddenStrings,
  verifyOfflineArtifacts,
  verifyServedWebBundle,
} from './offline-artifacts.mjs';

async function makeMinimalBundle(t, { extraJs = 'console.log("ok");\n', htmlOverride } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'osq-dist-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'assets'), { recursive: true });
  const html = htmlOverride ?? [
    '<!doctype html>',
    '<html lang="en"><head>',
    '<title>OpenSquadron</title>',
    '<script src="/boot.js"></script>',
    '<script type="module" crossorigin src="/assets/index-Ab12Cd34.js"></script>',
    '<link rel="modulepreload" crossorigin href="/assets/chunk-Ef56Gh78.js">',
    '<link rel="stylesheet" crossorigin href="/assets/index-Ij90Kl12.css">',
    '</head><body><div id="root"></div></body></html>',
  ].join('\n');
  await writeFile(join(dir, 'index.html'), html);
  await writeFile(join(dir, 'boot.js'), 'localStorage.getItem("opensquadron.settings.v1");\n');
  await writeFile(join(dir, 'assets/index-Ab12Cd34.js'), extraJs);
  await writeFile(join(dir, 'assets/chunk-Ef56Gh78.js'), 'export const ok = true;\n');
  await writeFile(join(dir, 'assets/index-Ij90Kl12.css'), 'body{margin:0}\n');
  return dir;
}

test('clean web bundle passes forbidden-string scan and live vite preview asset checks', async (t) => {
  const dir = await makeMinimalBundle(t);
  const scan = await scanBundleForForbiddenStrings(dir);
  assert.equal(scan.filesScanned, 5);
  assert.equal(scan.forbiddenChecked, DEFAULT_FORBIDDEN_STRINGS.length);

  const served = await verifyServedWebBundle(dir);
  assert.equal(served.assetsChecked, 4);
  assert.equal(served.assets.entry.path, '/assets/index-Ab12Cd34.js');
  assert.equal(served.assets.boot.path, '/boot.js');
  assert.equal(served.assets.style.path, '/assets/index-Ij90Kl12.css');
  assert.equal(served.assets.preload1.path, '/assets/chunk-Ef56Gh78.js');
});

test('forbidden brand and fixture strings fail bundle scan case-insensitively', async (t) => {
  for (const leak of ['https://TryFolio.io', 'privy_embedded', 'window.__opensquadronLocalChain']) {
    const dir = await makeMinimalBundle(t, { extraJs: `export const x = ${JSON.stringify(leak)};\n` });
    await assert.rejects(
      () => scanBundleForForbiddenStrings(dir),
      /forbidden strings found in web bundle/,
    );
  }
});

test('missing startup asset fails vite preview verification', async (t) => {
  const dir = await makeMinimalBundle(t);
  await rm(join(dir, 'assets/chunk-Ef56Gh78.js'));
  await assert.rejects(() => verifyServedWebBundle(dir), /ENOENT|HTTP/);
});

test('invalid shell HTML fails entryPoints validation during preview verification', async (t) => {
  const dir = await makeMinimalBundle(t, {
    htmlOverride: '<!doctype html><html><head><title>Wrong</title></head><body></body></html>',
  });
  await assert.rejects(() => verifyServedWebBundle(dir), /client-shell/);
});

test('repository vectors, proof manifests, and cut1 offline check pass together', async () => {
  const report = await verifyOfflineArtifacts({ skipWebDist: true });
  assert.equal(report.status, 'PASS');
  assert.ok(report.vectors.manifests >= 1);
  assert.ok(report.vectors.cases > 0);
  assert.ok(report.proof.files > 0);
  assert.equal(report.cut1.status, 'PASS');
  assert.equal(report.cut1.checks, '19/19');
});
