#!/usr/bin/env node
/**
 * Offline release-artifact and web-bundle integrity verifier.
 *
 * Checks without any network or RPC calls:
 * 1. Committed vector manifests and case counts (`packages/vectors/out`) via `inspectVectors`.
 * 2. Committed proof and gate JSON inventory (`proof/`) via `inspectProof`.
 * 3. Cut 1 proof consistency and recorded hash (`tools/proof/cut1/verify.mjs`, offline 19/19).
 * 4. Built web release bundle (`apps/web/dist`):
 *    - zero forbidden/fixture strings (`tryfolio`, `privy`, `__opensquadronLocalChain`)
 *    - valid shell HTML (`ops/uptime/check.ts` `entryPoints`) served cleanly over `vite preview`
 *      with every referenced boot script, module entry, preload chunk, and stylesheet matching
 *      its on-disk SHA-256 and expected MIME type.
 */
import { readFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { preview } from 'vite';
import { filesUnder, inspectProof, inspectVectors, sha256 } from './files.mjs';
import { verifyCut1 } from '../../tools/proof/cut1/verify.mjs';
import { entryPoints } from '../../ops/uptime/check.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../..');

export const DEFAULT_FORBIDDEN_STRINGS = Object.freeze([
  'tryfolio',
  'privy',
  '__opensquadronLocalChain',
]);

/**
 * Scans every file under `distDir` for forbidden brand or test-fixture strings.
 * Rejects empty bundles, missing `index.html`, symlinks (via `filesUnder`), and any match.
 */
export async function scanBundleForForbiddenStrings(
  distDir,
  forbidden = DEFAULT_FORBIDDEN_STRINGS,
) {
  const absDist = resolve(distDir);
  const files = await filesUnder(absDist);
  if (files.length === 0) {
    throw new Error(`web bundle directory is empty: ${absDist}`);
  }
  const hasIndex = files.some((file) => relative(absDist, file) === 'index.html');
  if (!hasIndex) {
    throw new Error(`web bundle is missing index.html: ${absDist}`);
  }

  const needles = forbidden.map((term) => ({ term, lower: String(term).toLowerCase() }));
  const violations = [];
  for (const file of files) {
    const bytes = await readFile(file);
    const lowerText = bytes.toString('utf8').toLowerCase();
    for (const needle of needles) {
      if (needle.lower && lowerText.includes(needle.lower)) {
        violations.push({ file: relative(absDist, file), match: needle.term });
      }
    }
  }
  if (violations.length > 0) {
    const detail = violations
      .slice(0, 10)
      .map((v) => `${v.file} matched "${v.match}"`)
      .join('; ');
    throw new Error(`forbidden strings found in web bundle (${violations.length}): ${detail}`);
  }

  return {
    filesScanned: files.length,
    forbiddenChecked: needles.length,
  };
}

/**
 * Starts `vite preview` against `distDir` on an ephemeral loopback port and verifies:
 * - `GET /` returns 200 HTML identical to `distDir/index.html` and passes `entryPoints`
 * - every referenced startup asset (`entry`, `boot`, `style*`, `preload*`) returns 200,
 *   expected content-type, non-HTML non-empty text, and exact on-disk SHA-256.
 */
export async function verifyServedWebBundle(distDir, { timeoutMs = 15_000 } = {}) {
  const absDist = resolve(distDir);
  const diskIndex = await readFile(join(absDist, 'index.html'));
  const diskIndexSha = sha256(diskIndex);

  const server = await preview({
    root: dirname(absDist),
    configFile: false,
    build: { outDir: basename(absDist) },
    preview: { host: '127.0.0.1', port: 0, strictPort: false },
    logLevel: 'silent',
  });

  try {
    const address = server.httpServer.address();
    if (!address || typeof address === 'string') {
      throw new Error('vite preview did not bind to an IPv4/IPv6 port');
    }
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const signal = AbortSignal.timeout(timeoutMs);

    const indexRes = await fetch(`${baseUrl}/`, { redirect: 'error', signal });
    if (indexRes.status !== 200) {
      throw new Error(`GET / returned HTTP ${indexRes.status}`);
    }
    const indexType = (indexRes.headers.get('content-type') ?? '').toLowerCase();
    if (!indexType.includes('text/html')) {
      throw new Error(`GET / unexpected content-type: ${indexType || '(missing)'}`);
    }
    const servedIndex = Buffer.from(await indexRes.arrayBuffer());
    if (sha256(servedIndex) !== diskIndexSha) {
      throw new Error('served index.html digest does not match disk index.html');
    }

    const entries = entryPoints(servedIndex.toString('utf8'));
    const assets = {};
    for (const [name, assetPath] of Object.entries(entries)) {
      const diskPath = join(absDist, assetPath.replace(/^\/+/, ''));
      const diskBytes = await readFile(diskPath);
      const res = await fetch(`${baseUrl}${assetPath}`, { redirect: 'error', signal });
      if (res.status !== 200) {
        throw new Error(`GET ${assetPath} (${name}) returned HTTP ${res.status}`);
      }
      const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
      const expectedType = name.startsWith('style') ? 'text/css' : 'javascript';
      if (!contentType.includes(expectedType)) {
        throw new Error(`GET ${assetPath} (${name}) unexpected content-type: ${contentType || '(missing)'}`);
      }
      const servedBytes = Buffer.from(await res.arrayBuffer());
      const digest = sha256(servedBytes);
      if (digest !== sha256(diskBytes)) {
        throw new Error(`GET ${assetPath} (${name}) digest mismatch against disk`);
      }
      const text = servedBytes.toString('utf8');
      if (/^\s*</.test(text) || !/\S/.test(text)) {
        throw new Error(`GET ${assetPath} (${name}) served HTML or empty body`);
      }
      if (name === 'boot' && !text.includes('opensquadron.settings.v1')) {
        throw new Error('GET /boot.js missing opensquadron.settings.v1 marker');
      }
      assets[name] = { path: assetPath, sha256: digest, bytes: servedBytes.length };
    }

    return {
      indexSha256: diskIndexSha,
      assetsChecked: Object.keys(assets).length,
      assets,
    };
  } finally {
    await server.close();
  }
}

export async function verifyOfflineArtifacts({
  root = REPO_ROOT,
  vectorsDir,
  proofDir,
  webDistDir,
  skipWebDist = false,
  forbidden = DEFAULT_FORBIDDEN_STRINGS,
} = {}) {
  const absRoot = resolve(root);
  const resolvedVectors = resolve(vectorsDir ?? join(absRoot, 'packages/vectors/out'));
  const resolvedProof = resolve(proofDir ?? join(absRoot, 'proof'));
  const resolvedDist = resolve(webDistDir ?? join(absRoot, 'apps/web/dist'));

  const vectors = await inspectVectors(resolvedVectors);
  const proof = await inspectProof(resolvedProof);
  const cut1 = await verifyCut1({ proofDirectory: resolvedProof, offline: true });
  if (cut1.status !== 'PASS') {
    throw new Error(`cut1 offline verification did not PASS: ${JSON.stringify(cut1)}`);
  }
  const [cut1Passed, cut1Total] = String(cut1.checks ?? '').split('/').map(Number);
  if (!Number.isInteger(cut1Passed) || !Number.isInteger(cut1Total) || cut1Passed !== cut1Total || cut1Total < 19) {
    throw new Error(`cut1 offline check count unexpected: ${cut1.checks}`);
  }

  let webBundle = null;
  if (!skipWebDist) {
    const scan = await scanBundleForForbiddenStrings(resolvedDist, forbidden);
    const served = await verifyServedWebBundle(resolvedDist);
    webBundle = {
      filesScanned: scan.filesScanned,
      forbiddenChecked: scan.forbiddenChecked,
      indexSha256: served.indexSha256,
      assetsChecked: served.assetsChecked,
    };
  }

  return {
    status: 'PASS',
    vectors: { manifests: vectors.manifests, cases: vectors.cases, files: vectors.files.length },
    proof: { files: proof.files.length, gates: proof.gates, entries: proof.entries.length },
    cut1: { status: cut1.status, checks: cut1.checks, venues: cut1.venues, signatures: cut1.signatures },
    ...(webBundle ? { webBundle } : {}),
  };
}

function parseCliArgs(argv) {
  const opts = { forbidden: [...DEFAULT_FORBIDDEN_STRINGS], skipWebDist: false };
  const customForbidden = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--skip-web-dist') {
      opts.skipWebDist = true;
    } else if (['--root', '--dist', '--proof-dir', '--vectors-dir', '--forbid'].includes(arg)) {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error(`${arg} requires a value`);
      if (arg === '--root') opts.root = value;
      else if (arg === '--dist') opts.webDistDir = value;
      else if (arg === '--proof-dir') opts.proofDir = value;
      else if (arg === '--vectors-dir') opts.vectorsDir = value;
      else if (arg === '--forbid') customForbidden.push(value);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (customForbidden.length > 0) opts.forbidden = customForbidden;
  return opts;
}

async function main() {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const report = await verifyOfflineArtifacts(opts);
    const parts = [
      'OFFLINE-ARTIFACTS PASS',
      `vectors=${report.vectors.manifests}m/${report.vectors.cases}c`,
      `proof=${report.proof.files}f/${report.proof.entries}e`,
      `cut1=${report.cut1.checks}`,
    ];
    if (report.webBundle) {
      parts.push(`distFiles=${report.webBundle.filesScanned}`);
      parts.push(`servedAssets=${report.webBundle.assetsChecked}`);
    }
    console.log(parts.join(' '));
  } catch (error) {
    console.error(`OFFLINE-ARTIFACTS FAIL ${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
