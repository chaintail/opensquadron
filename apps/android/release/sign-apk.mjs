#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBuildToolsDir, parseArgs, resolveBuildTool, writeGithubOutputs } from './lib.mjs';

const REQUIRED_ENV = ['ANDROID_KEYSTORE_PASSWORD', 'ANDROID_KEY_ALIAS', 'ANDROID_KEY_PASSWORD'];

/**
 * Aligns an unsigned release APK with `zipalign -p -f 4` and signs it with `apksigner sign`
 * using v1, v2, and v3 APK signature schemes. Passwords are read from the environment by
 * `apksigner` (`env:ANDROID_KEYSTORE_PASSWORD` and `env:ANDROID_KEY_PASSWORD`), never passed on argv.
 */
export function signApk({
  unsignedApk,
  keystorePath,
  outApk,
  minSdk = '26',
  buildToolsDir = undefined,
  env = process.env,
  githubOutput = null,
}) {
  if (!unsignedApk || !existsSync(unsignedApk)) {
    throw new Error(`unsigned APK not found: ${unsignedApk}`);
  }
  if (!keystorePath || !existsSync(keystorePath)) {
    throw new Error(`keystore file not found: ${keystorePath}`);
  }
  if (!outApk) {
    throw new Error('output APK path (--out) is required');
  }
  const missing = REQUIRED_ENV.filter((name) => !env[name] || !String(env[name]).trim());
  if (missing.length > 0) {
    throw new Error(`missing required signing environment variables: ${missing.join(', ')}`);
  }

  const resolvedBuildTools =
    buildToolsDir !== undefined ? buildToolsDir : findBuildToolsDir();
  const zipalignBin = resolveBuildTool('zipalign', resolvedBuildTools);
  const apksignerBin = resolveBuildTool('apksigner', resolvedBuildTools);

  const outDir = dirname(outApk);
  mkdirSync(outDir, { recursive: true });
  const alignedApk = join(outDir, `.aligned-${process.pid}.apk`);

  try {
    execFileSync(zipalignBin, ['-p', '-f', '4', unsignedApk, alignedApk], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    execFileSync(
      apksignerBin,
      [
        'sign',
        '--ks',
        keystorePath,
        '--ks-key-alias',
        String(env.ANDROID_KEY_ALIAS).trim(),
        '--ks-pass',
        'env:ANDROID_KEYSTORE_PASSWORD',
        '--key-pass',
        'env:ANDROID_KEY_PASSWORD',
        '--min-sdk-version',
        String(minSdk),
        '--v1-signing-enabled',
        'true',
        '--v2-signing-enabled',
        'true',
        '--v3-signing-enabled',
        'true',
        '--v4-signing-enabled',
        'false',
        '--out',
        outApk,
        alignedApk,
      ],
      {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
  } finally {
    rmSync(alignedApk, { force: true });
  }

  if (!existsSync(outApk)) {
    throw new Error(`apksigner completed without writing output APK: ${outApk}`);
  }
  writeGithubOutputs(githubOutput, { apk_path: outApk });
  return { outApk };
}

function main(argv) {
  const args = parseArgs(argv);
  const result = signApk({
    unsignedApk: args.unsigned ? resolve(args.unsigned) : null,
    keystorePath: args.keystore ? resolve(args.keystore) : null,
    outApk: args.out ? resolve(args.out) : null,
    minSdk: args['min-sdk'] ?? '26',
    buildToolsDir: args['build-tools-dir'] ? resolve(args['build-tools-dir']) : undefined,
    env: process.env,
    githubOutput: args['github-output'] ?? process.env.GITHUB_OUTPUT ?? null,
  });
  console.log(`PASS sign-apk out=${result.outApk}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`SIGN_APK_ERROR ${error.message}`);
    process.exitCode = 1;
  }
}
