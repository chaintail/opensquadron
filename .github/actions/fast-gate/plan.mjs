#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeAffected, discoverWorkspaces } from './affected.mjs';
import { evaluateAutoMerge, parseTaskIdFromBranch } from './policy.mjs';
import { DEFAULT_RUNNER, formatRunnerJson, resolveRunner } from './runner.mjs';

export const ZERO_SHA = '0000000000000000000000000000000000000000';

function git(root, ...args) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function hasCommit(root, ref) {
  if (!ref || ref === ZERO_SHA) return false;
  try {
    git(root, 'cat-file', '-e', `${ref}^{commit}`);
    return true;
  } catch {
    return false;
  }
}

function ensureCommit(root, ref, allowFetch) {
  if (!ref || ref === ZERO_SHA) return false;
  if (hasCommit(root, ref)) return true;
  if (!allowFetch) return false;
  try {
    git(root, 'fetch', '--no-tags', '--depth=1', 'origin', ref);
    return hasCommit(root, ref);
  } catch {
    return false;
  }
}

export function listChangedFiles(root, baseSha, headSha, allowFetch = false) {
  if (!headSha) {
    const base = baseSha && hasCommit(root, baseSha) ? git(root, 'merge-base', `${baseSha}^{commit}`, 'HEAD').trim() : null;
    if (!base) return [];
    const diff = git(root, 'diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', base, '--')
      .split('\0')
      .filter(Boolean);
    const untracked = git(root, 'ls-files', '--others', '--exclude-standard', '-z')
      .split('\0')
      .filter(Boolean);
    return [...new Set([...diff, ...untracked])].sort();
  }

  if (!baseSha || baseSha === ZERO_SHA || baseSha === headSha) return [];

  ensureCommit(root, baseSha, allowFetch);
  ensureCommit(root, headSha, allowFetch);

  if (!hasCommit(root, baseSha) || !hasCommit(root, headSha)) {
    throw new Error(`unable to resolve commits for diff: base=${baseSha} head=${headSha}`);
  }

  let mergeBase;
  try {
    mergeBase = git(root, 'merge-base', `${baseSha}^{commit}`, `${headSha}^{commit}`).trim();
  } catch {
    if (allowFetch) {
      git(root, 'fetch', '--no-tags', '--unshallow', 'origin');
      mergeBase = git(root, 'merge-base', `${baseSha}^{commit}`, `${headSha}^{commit}`).trim();
    } else {
      throw new Error(`unable to compute merge-base between ${baseSha} and ${headSha}`);
    }
  }

  return git(root, 'diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', mergeBase, `${headSha}^{commit}`, '--')
    .split('\0')
    .filter(Boolean)
    .sort();
}

export function parseArgs(argv) {
  const opts = {
    root: process.cwd(),
    fetch: false,
    json: false,
    runAll: undefined,
    event: undefined,
    base: undefined,
    head: undefined,
    baseRef: undefined,
    headRef: undefined,
    repository: undefined,
    headRepo: undefined,
    draft: undefined,
    labels: undefined,
    runner: undefined,
    paused: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--fetch') opts.fetch = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--all') opts.runAll = true;
    else if (arg === '--draft') opts.draft = true;
    else if (arg === '--paused') opts.paused = true;
    else if (arg.startsWith('--') && i + 1 < argv.length) {
      const value = argv[++i];
      if (arg === '--root') opts.root = resolve(value);
      else if (arg === '--event') opts.event = value;
      else if (arg === '--base') opts.base = value;
      else if (arg === '--head') opts.head = value;
      else if (arg === '--base-ref') opts.baseRef = value;
      else if (arg === '--head-ref') opts.headRef = value;
      else if (arg === '--repository') opts.repository = value;
      else if (arg === '--head-repo') opts.headRepo = value;
      else if (arg === '--runner') opts.runner = value;
      else if (arg === '--labels') {
        opts.labels = value ? value.split(',').map((s) => s.trim()).filter(Boolean) : [];
      } else {
        throw new Error(`unknown option: ${arg}`);
      }
    } else {
      throw new Error(`unknown or incomplete option: ${arg}`);
    }
  }
  return opts;
}

export function buildPlan(opts, env = process.env) {
  const root = git(opts.root, 'rev-parse', '--show-toplevel').trim();
  const eventPayload =
    env.GITHUB_EVENT_PATH && existsSync(env.GITHUB_EVENT_PATH)
      ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'))
      : {};

  const eventName = opts.event ?? env.GITHUB_EVENT_NAME ?? 'local';
  const repository = opts.repository ?? env.GITHUB_REPOSITORY ?? eventPayload.repository?.full_name ?? '';
  const isPrivate =
    typeof eventPayload.repository?.private === 'boolean' ? eventPayload.repository.private : null;

  let baseSha = opts.base;
  let headSha = opts.head;
  let baseRef = opts.baseRef ?? '';
  let headRef = opts.headRef ?? '';
  let headRepoFullName = opts.headRepo ?? '';
  let draft = opts.draft ?? false;
  let labels = opts.labels ?? [];
  let runAll = opts.runAll ?? false;

  if (eventName === 'pull_request' && eventPayload.pull_request) {
    const pr = eventPayload.pull_request;
    baseSha ??= pr.base?.sha;
    headSha ??= pr.head?.sha;
    baseRef ||= pr.base?.ref ?? '';
    headRef ||= pr.head?.ref ?? '';
    headRepoFullName ||= pr.head?.repo?.full_name ?? '';
    if (opts.draft === undefined) draft = Boolean(pr.draft);
    if (opts.labels === undefined) {
      labels = (pr.labels ?? []).map((l) => l?.name).filter(Boolean);
    }
  } else if (eventName === 'merge_group' && eventPayload.merge_group) {
    const mg = eventPayload.merge_group;
    baseSha ??= mg.base_sha;
    headSha ??= mg.head_sha;
    baseRef ||= (mg.base_ref ?? '').replace(/^refs\/heads\//, '');
    headRef ||= (mg.head_ref ?? '').replace(/^refs\/heads\//, '');
  } else if (eventName === 'push') {
    headSha ??= env.GITHUB_SHA || git(root, 'rev-parse', 'HEAD').trim();
    const before = eventPayload.before;
    baseSha ??= before && before !== ZERO_SHA && hasCommit(root, before) ? before : headSha;
    baseRef ||= (env.GITHUB_REF_NAME ?? '').trim();
    headRef ||= baseRef;
    if (opts.runAll === undefined) runAll = true;
  } else if (eventName === 'workflow_dispatch') {
    headSha ??= env.GITHUB_SHA || git(root, 'rev-parse', 'HEAD').trim();
    baseSha ??= headSha;
    baseRef ||= (env.GITHUB_REF_NAME ?? '').trim();
    headRef ||= baseRef;
    if (opts.runAll === undefined) {
      runAll = env.INPUT_RUN_ALL !== 'false';
    }
  } else {
    headRef ||= git(root, 'branch', '--show-current').trim();
    baseRef ||= 'main';
    baseSha ??= hasCommit(root, 'main') ? git(root, 'rev-parse', 'main^{commit}').trim() : undefined;
    headRepoFullName ||= repository;
  }

  const changedFiles = listChangedFiles(root, baseSha, headSha, opts.fetch);
  const workspaces = discoverWorkspaces(root);
  const affected = computeAffected({ workspaces, changedFiles, runAll });
  const paused = opts.paused ?? String(env.AUTO_MERGE_PAUSED ?? '').toLowerCase() === 'true';

  const autoMerge = evaluateAutoMerge({
    eventName,
    baseRef,
    headRef,
    headRepoFullName,
    repository,
    draft,
    labels,
    changedFiles,
    paused,
  });

  const runnerRaw = opts.runner !== undefined ? opts.runner : env.CI_RUNNER;
  const runner = resolveRunner(runnerRaw, DEFAULT_RUNNER);
  const runnerJson = formatRunnerJson(runnerRaw, DEFAULT_RUNNER);
  const taskId = parseTaskIdFromBranch(headRef) ?? '';

  return {
    eventName,
    repository,
    isPrivate,
    baseSha: baseSha ?? '',
    headSha: headSha ?? '',
    baseRef,
    headRef,
    taskId,
    labels,
    changedFiles,
    runner,
    runnerJson,
    affected,
    autoMerge,
  };
}

function writeGitHubOutput(outputPath, values) {
  const lines = [];
  for (const [key, rawValue] of Object.entries(values)) {
    const value = String(rawValue ?? '').replace(/[\r\n]+/g, ' ');
    lines.push(`${key}=${value}`);
  }
  appendFileSync(outputPath, `${lines.join('\n')}\n`, 'utf8');
}

function writeStepSummary(summaryPath, plan) {
  const runnerDisplay = Array.isArray(plan.runner) ? plan.runner.join(', ') : plan.runner;
  const visibilityLine =
    plan.isPrivate === false
      ? 'public (GitHub-hosted runner minutes are free)'
      : plan.isPrivate === true
        ? 'private (GitHub-hosted runs draw on included minutes; run `.github/actions/runner-budget/check-billing.mjs` or set `vars.CI_RUNNER` to self-hosted labels)'
        : 'unknown (local or non-GitHub run)';

  const lines = [
    '### Fast Gate Plan',
    '',
    `- **Event:** \`${plan.eventName}\``,
    `- **Runner:** \`${runnerDisplay}\` (configured via \`vars.CI_RUNNER\`, default \`${DEFAULT_RUNNER}\`)`,
    `- **Repository visibility:** ${visibilityLine}`,
    `- **Changed files:** ${plan.changedFiles.length}`,
    `- **Affected workspaces (${plan.affected.affected.length}):** ${plan.affected.affected.length ? plan.affected.affected.map((w) => `\`${w}\``).join(', ') : 'none'}`,
    `- **Extra checks:** guards=${plan.affected.runGuardTests}, verify=${plan.affected.runVerifyTests}, ci=${plan.affected.runCiTests}`,
    `- **Auto-merge:** ${plan.autoMerge.eligible ? 'eligible' : 'steward-gated'} (${plan.autoMerge.reason})`,
    '',
  ];
  appendFileSync(summaryPath, `${lines.join('\n')}\n`, 'utf8');
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const plan = buildPlan(opts, process.env);

  if (process.env.GITHUB_OUTPUT) {
    writeGitHubOutput(process.env.GITHUB_OUTPUT, {
      runner: plan.runnerJson,
      base_sha: plan.baseSha,
      head_sha: plan.headSha,
      task_id: plan.taskId,
      changed_count: String(plan.changedFiles.length),
      affected_json: JSON.stringify(plan.affected.affected),
      affected_count: String(plan.affected.affected.length),
      needs_npm: String(plan.affected.needsNpm),
      run_guard_tests: String(plan.affected.runGuardTests),
      run_verify_tests: String(plan.affected.runVerifyTests),
      run_ci_tests: String(plan.affected.runCiTests),
      auto_merge_eligible: String(plan.autoMerge.eligible),
      auto_merge_reason: plan.autoMerge.reason,
    });
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    writeStepSummary(process.env.GITHUB_STEP_SUMMARY, plan);
  }

  if (opts.json) {
    console.log(JSON.stringify(plan, null, 2));
  } else {
    console.log(
      `PLAN event=${plan.eventName} changed=${plan.changedFiles.length} ` +
        `affected=${plan.affected.affected.length} needs_npm=${plan.affected.needsNpm} ` +
        `auto_merge=${plan.autoMerge.eligible} (${plan.autoMerge.reason})`,
    );
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
