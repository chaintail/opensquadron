#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  REPO_ROOT,
  certDerToSha256,
  normalizeCertSha256,
  parseArgs,
  parseCertSha256List,
  readPinnedKeystore,
  writeGithubOutputs,
} from './lib.mjs';

const REQUIRED_SECRETS = [
  'ANDROID_KEYSTORE_BASE64',
  'ANDROID_KEYSTORE_PASSWORD',
  'ANDROID_KEY_ALIAS',
  'ANDROID_KEY_PASSWORD',
];

function decodeBase64Strict(raw) {
  const compact = raw.replace(/\s+/g, '');
  if (!compact || !/^[A-Za-z0-9+/]+=*$/.test(compact) || compact.length % 4 !== 0) {
    throw new Error('ANDROID_KEYSTORE_BASE64 is not valid base64');
  }
  const bytes = Buffer.from(compact, 'base64');
  if (bytes.length === 0) {
    throw new Error('ANDROID_KEYSTORE_BASE64 decoded to zero bytes');
  }
  return bytes;
}

/**
 * Decodes the release keystore from CI secrets into a mode-0700 directory, extracts the
 * certificate for ANDROID_KEY_ALIAS via `keytool -exportcert`, and verifies its SHA-256
 * fingerprint against the pinned fingerprint before Gradle runs.
 */
export function prepareKeystore({
  env = process.env,
  outDir,
  repoRoot = REPO_ROOT,
  expectedCertSha256 = null,
  expectedAlias = null,
  assetlinksCertSha256 = null,
  keytoolBin = 'keytool',
  githubOutput = null,
}) {
  const missing = REQUIRED_SECRETS.filter((name) => !env[name] || !String(env[name]).trim());
  if (missing.length > 0) {
    throw new Error(`missing required signing secrets: ${missing.join(', ')}`);
  }

  const pinned = !expectedCertSha256 || !expectedAlias ? readPinnedKeystore(repoRoot) : null;
  const targetCertSha256 = normalizeCertSha256(expectedCertSha256 ?? pinned.sha256);
  const targetAlias = (expectedAlias ?? pinned.alias).trim();
  const alias = String(env.ANDROID_KEY_ALIAS).trim();

  if (alias !== targetAlias) {
    throw new Error(`ANDROID_KEY_ALIAS "${alias}" does not match expected alias "${targetAlias}"`);
  }

  const keystoreBytes = decodeBase64Strict(String(env.ANDROID_KEYSTORE_BASE64));
  const dir = outDir ?? join(env.RUNNER_TEMP || tmpdir(), 'opensquadron-android-keystore');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const keystorePath = join(dir, 'release.keystore');
  writeFileSync(keystorePath, keystoreBytes, { mode: 0o600 });
  chmodSync(keystorePath, 0o600);

  let certSha256;
  try {
    const der = execFileSync(
      keytoolBin,
      [
        '-exportcert',
        '-keystore',
        keystorePath,
        '-alias',
        alias,
        '-storepass:env',
        'ANDROID_KEYSTORE_PASSWORD',
      ],
      {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    certSha256 = certDerToSha256(der);
    if (certSha256 !== targetCertSha256) {
      throw new Error(
        `keystore certificate SHA-256 mismatch: expected ${targetCertSha256}, got ${certSha256}`,
      );
    }

    const assetlinksList = parseCertSha256List(assetlinksCertSha256 ?? env.ANDROID_CERT_SHA256 ?? '');
    if (assetlinksList.length > 0 && !assetlinksList.includes(certSha256)) {
      throw new Error(
        `keystore certificate SHA-256 ${certSha256} is not listed in ANDROID_CERT_SHA256 (${assetlinksList.join(', ')})`,
      );
    }
  } catch (error) {
    rmSync(keystorePath, { force: true });
    throw error;
  }

  writeGithubOutputs(githubOutput, {
    keystore_dir: dir,
    keystore_path: keystorePath,
    cert_sha256: certSha256,
  });

  return {
    keystoreDir: dir,
    keystorePath,
    alias,
    certSha256,
  };
}

function main(argv) {
  const args = parseArgs(argv);
  const result = prepareKeystore({
    env: process.env,
    outDir: args['out-dir'] ? resolve(args['out-dir']) : undefined,
    repoRoot: args['repo-root'] ? resolve(args['repo-root']) : REPO_ROOT,
    expectedCertSha256: args['expected-cert-sha256'] ?? null,
    expectedAlias: args['expected-alias'] ?? null,
    assetlinksCertSha256: args['assetlinks-cert-sha256'] ?? null,
    keytoolBin: args.keytool ?? 'keytool',
    githubOutput: args['github-output'] ?? process.env.GITHUB_OUTPUT ?? null,
  });
  console.log(
    `PASS prepare-keystore alias=${result.alias} cert_sha256=${result.certSha256}`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`KEYSTORE_ERROR ${error.message}`);
    process.exitCode = 1;
  }
}
