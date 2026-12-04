#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  REPO_ROOT,
  parseArgs,
  parseReleaseTag,
  readOwnerAppId,
  readPinnedKeystore,
  writeGithubOutputs,
} from './lib.mjs';

function git(repoRoot, args) {
  return execFileSync('git', ['-C', repoRoot, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function isAncestor(repoRoot, commit, ref) {
  try {
    execFileSync('git', ['-C', repoRoot, 'merge-base', '--is-ancestor', commit, ref], {
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

function listRefs(repoRoot, patterns) {
  const out = git(repoRoot, ['for-each-ref', '--format=%(refname)', ...patterns]);
  return out ? out.split('\n').filter(Boolean) : [];
}

/** Verifies tag points to HEAD and HEAD is reachable from main or a release/* branch. */
export function verifyGitReleaseState(repoRoot, tag) {
  const headSha = git(repoRoot, ['rev-parse', 'HEAD']);
  let tagSha;
  try {
    tagSha = git(repoRoot, ['rev-parse', `refs/tags/${tag}^{commit}`]);
  } catch {
    throw new Error(`git tag "${tag}" does not exist in ${repoRoot}`);
  }
  if (tagSha !== headSha) {
    throw new Error(`git tag "${tag}" points to ${tagSha}, but HEAD is ${headSha}`);
  }

  const remoteRefs = listRefs(repoRoot, ['refs/remotes/origin/main', 'refs/remotes/origin/release/*']);
  const localRefs = listRefs(repoRoot, ['refs/heads/main', 'refs/heads/release/*']);
  const candidateRefs = remoteRefs.length > 0 ? remoteRefs : localRefs;
  if (candidateRefs.length === 0) {
    throw new Error('no main or release/* branch ref found to verify tag ancestry');
  }

  const matchingBranch = candidateRefs.find((ref) => isAncestor(repoRoot, headSha, ref));
  if (!matchingBranch) {
    throw new Error(
      `commit ${headSha.slice(0, 12)} for tag "${tag}" is not reachable from main or any release/* branch`,
    );
  }

  return {
    commitSha: headSha,
    releaseBranch: matchingBranch.replace(/^refs\/(?:remotes\/origin|heads)\//, ''),
  };
}

export function resolveReleasePlan({
  tag,
  publish = false,
  checkGit = false,
  repoRoot = REPO_ROOT,
  githubOutput = null,
}) {
  const parsed = parseReleaseTag(tag);
  const applicationId = readOwnerAppId(repoRoot);
  const pinnedKeystore = readPinnedKeystore(repoRoot);

  let commitSha = '';
  let releaseBranch = '';
  if (checkGit) {
    if (publish) {
      const gitState = verifyGitReleaseState(repoRoot, parsed.tag);
      commitSha = gitState.commitSha;
      releaseBranch = gitState.releaseBranch;
    } else {
      commitSha = git(repoRoot, ['rev-parse', 'HEAD']);
      releaseBranch = git(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
    }
  } else {
    try {
      commitSha = git(repoRoot, ['rev-parse', 'HEAD']);
    } catch {
      commitSha = '';
    }
  }

  const plan = {
    ...parsed,
    publish: Boolean(publish),
    applicationId,
    pinnedKeyAlias: pinnedKeystore.alias,
    pinnedCertSha256: pinnedKeystore.sha256,
    commitSha,
    releaseBranch,
  };

  writeGithubOutputs(githubOutput, {
    tag: plan.tag,
    version_name: plan.versionName,
    version_code: String(plan.versionCode),
    channel: plan.channel,
    prerelease: String(plan.prerelease),
    publish: String(plan.publish),
    apk_filename: plan.apkFilename,
    checksum_filename: plan.checksumFilename,
    metadata_filename: plan.metadataFilename,
    application_id: plan.applicationId,
    pinned_key_alias: plan.pinnedKeyAlias,
    pinned_cert_sha256: plan.pinnedCertSha256,
    commit_sha: plan.commitSha,
    release_branch: plan.releaseBranch,
  });

  return plan;
}

function parseBoolFlag(value, fallback = false) {
  if (value === undefined || value === '') return fallback;
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  throw new Error(`expected boolean true/false, got "${value}"`);
}

function main(argv) {
  const args = parseArgs(argv, new Set(['check-git']));
  const tag = args.tag ?? process.env.RELEASE_TAG;
  const publish = parseBoolFlag(args.publish ?? process.env.RELEASE_PUBLISH, false);
  const repoRoot = args['repo-root'] ? resolve(args['repo-root']) : REPO_ROOT;
  const githubOutput = args['github-output'] ?? process.env.GITHUB_OUTPUT ?? null;

  const plan = resolveReleasePlan({
    tag,
    publish,
    checkGit: Boolean(args['check-git']),
    repoRoot,
    githubOutput,
  });
  console.log(JSON.stringify(plan, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`PARSE_TAG_ERROR ${error.message}`);
    process.exitCode = 1;
  }
}
