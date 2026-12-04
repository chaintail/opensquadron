#!/usr/bin/env node
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT, parseArgs } from './lib.mjs';

/**
 * Removes transient release secrets (decoded keystore directory and temporary
 * apps/android/app/google-services.json). Safe to run repeatedly and on failure.
 */
export function cleanupReleaseSecrets({
  repoRoot = REPO_ROOT,
  keystoreDir = null,
  firebaseTarget = null,
  keystoreOnly = false,
  firebaseOnly = false,
  env = process.env,
} = {}) {
  const removed = [];
  const ksDir =
    keystoreDir ?? join(env.RUNNER_TEMP || tmpdir(), 'opensquadron-android-keystore');
  const fbFile = firebaseTarget ?? join(repoRoot, 'apps/android/app/google-services.json');

  if (!firebaseOnly) {
    rmSync(ksDir, { recursive: true, force: true });
    removed.push(ksDir);
  }
  if (!keystoreOnly) {
    rmSync(fbFile, { force: true });
    removed.push(fbFile);
  }
  return { removed };
}

function main(argv) {
  const args = parseArgs(argv, new Set(['keystore-only', 'firebase-only']));
  const result = cleanupReleaseSecrets({
    repoRoot: args['repo-root'] ? resolve(args['repo-root']) : REPO_ROOT,
    keystoreDir: args['keystore-dir'] ? resolve(args['keystore-dir']) : null,
    firebaseTarget: args['firebase-target'] ? resolve(args['firebase-target']) : null,
    keystoreOnly: Boolean(args['keystore-only']),
    firebaseOnly: Boolean(args['firebase-only']),
    env: process.env,
  });
  console.log(`PASS cleanup removed=${result.removed.length}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`CLEANUP_ERROR ${error.message}`);
    process.exitCode = 1;
  }
}
