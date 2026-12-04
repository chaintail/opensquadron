#!/usr/bin/env node
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  REPO_ROOT,
  parseArgs,
  parseGoogleServicesJson,
  readOwnerAppId,
  writeGithubOutputs,
} from './lib.mjs';

/**
 * Configures optional Firebase push config (`apps/android/app/google-services.json`).
 * When ANDROID_GOOGLE_SERVICES_JSON is unset or empty, ensures the file is absent so
 * Gradle compiles with pushEnabled=false.
 */
export function prepareFirebase({
  env = process.env,
  repoRoot = REPO_ROOT,
  targetPath = null,
  applicationId = null,
  githubOutput = null,
}) {
  const appId = applicationId ?? readOwnerAppId(repoRoot);
  const dest = targetPath ?? join(repoRoot, 'apps/android/app/google-services.json');
  const raw = env.ANDROID_GOOGLE_SERVICES_JSON;

  if (!raw || !String(raw).trim()) {
    rmSync(dest, { force: true });
    writeGithubOutputs(githubOutput, { push_enabled: 'false' });
    return { pushEnabled: false, targetPath: dest, projectId: null };
  }

  const parsed = parseGoogleServicesJson(String(raw), appId);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, parsed.jsonText, { mode: 0o600 });
  chmodSync(dest, 0o600);
  writeGithubOutputs(githubOutput, { push_enabled: 'true' });
  return {
    pushEnabled: true,
    targetPath: dest,
    projectId: parsed.projectId,
  };
}

function main(argv) {
  const args = parseArgs(argv);
  const repoRoot = args['repo-root'] ? resolve(args['repo-root']) : REPO_ROOT;
  const result = prepareFirebase({
    env: process.env,
    repoRoot,
    targetPath: args.target ? resolve(args.target) : null,
    applicationId: args['application-id'] ?? null,
    githubOutput: args['github-output'] ?? process.env.GITHUB_OUTPUT ?? null,
  });
  if (result.pushEnabled) {
    console.log(`PASS prepare-firebase push_enabled=true project_id=${result.projectId ?? 'unknown'}`);
  } else {
    console.log('PASS prepare-firebase push_enabled=false reason=no-firebase-secret');
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`FIREBASE_CONFIG_ERROR ${error.message}`);
    process.exitCode = 1;
  }
}
