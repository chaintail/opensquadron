#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isFrozenFile, parseTaskIdFromBranch } from './policy.mjs';
import { listChangedFiles, ZERO_SHA } from './plan.mjs';

export function extractMergeGroupPrNumbers(headRef = '', commitSubjects = []) {
  const numbers = new Set();
  const refMatch = /\/pr-(\d+)(?:-|$)/.exec(String(headRef));
  if (refMatch) numbers.add(Number(refMatch[1]));
  for (const subject of commitSubjects) {
    for (const match of String(subject).matchAll(/\(#(\d+)\)|Merge pull request #(\d+)\b/g)) {
      const num = Number(match[1] ?? match[2]);
      if (Number.isInteger(num) && num > 0) numbers.add(num);
    }
  }
  return [...numbers].sort((a, b) => a - b);
}

async function githubGetJson(apiBase, path, token, fetchImpl = fetch) {
  const response = await fetchImpl(`${apiBase}${path}`, {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'opensquadron-fast-gate',
    },
  });
  if (!response.ok) {
    throw new Error(`GitHub API ${path} returned ${response.status}`);
  }
  return response.json();
}

/**
 * For merge_group runs that modify frozen files, verify through trusted GitHub
 * PR metadata that every queued PR touching any frozen file carries the exact
 * `contract-cr` label and that every changed frozen file is accounted for.
 * Fails closed (returns false) whenever verification cannot be completed.
 */
export async function resolveMergeGroupFrozenApproval({
  repository,
  token,
  prNumbers,
  changedFrozenFiles,
  apiBase = 'https://api.github.com',
  fetchImpl = fetch,
}) {
  if (!changedFrozenFiles.length) return { approved: false, reason: 'no frozen files changed' };
  if (!repository || !token || !prNumbers.length) {
    return { approved: false, reason: 'missing repository, token, or pull request numbers' };
  }

  const coveredFrozen = new Set();
  for (const prNumber of prNumbers) {
    const pr = await githubGetJson(apiBase, `/repos/${repository}/pulls/${prNumber}`, token, fetchImpl);
    const prFiles = [];
    for (let page = 1; page <= 10; page++) {
      const batch = await githubGetJson(
        apiBase,
        `/repos/${repository}/pulls/${prNumber}/files?per_page=100&page=${page}`,
        token,
        fetchImpl,
      );
      if (!Array.isArray(batch) || batch.length === 0) break;
      prFiles.push(...batch);
      if (batch.length < 100) break;
    }

    const touchedFrozen = new Set();
    for (const file of prFiles) {
      if (file.filename && isFrozenFile(file.filename)) touchedFrozen.add(file.filename);
      if (file.previous_filename && isFrozenFile(file.previous_filename)) {
        touchedFrozen.add(file.previous_filename);
      }
    }
    if (touchedFrozen.size === 0) continue;

    const labels = (pr.labels ?? []).map((l) => l?.name);
    if (!labels.includes('contract-cr')) {
      return {
        approved: false,
        reason: `PR #${prNumber} touches frozen file(s) without the contract-cr label`,
      };
    }
    for (const path of touchedFrozen) coveredFrozen.add(path);
  }

  const uncovered = changedFrozenFiles.filter((file) => !coveredFrozen.has(file));
  if (uncovered.length > 0) {
    return {
      approved: false,
      reason: `frozen file(s) not attributed to a contract-cr PR: ${uncovered.join(', ')}`,
    };
  }

  return { approved: true, reason: `all frozen changes approved via contract-cr on PR(s): ${prNumbers.join(', ')}` };
}

export function buildGuardCommands({
  root,
  eventName,
  baseSha,
  headSha,
  taskId,
  labels = [],
  mergeGroupContractCrApproved = false,
}) {
  const refArgs = [];
  if (baseSha && baseSha !== ZERO_SHA) refArgs.push('--base', baseSha);
  if (headSha) refArgs.push('--head', headSha);

  if (eventName === 'pull_request' || eventName === 'local') {
    const args = [join(root, 'scripts/guards/all'), ...refArgs];
    if (taskId) args.push('--task', taskId);
    for (const label of labels) args.push('--label', label);
    return [{ name: 'all', command: process.execPath, args }];
  }

  if (eventName === 'merge_group') {
    const args = [join(root, 'scripts/guards/all'), ...refArgs, '--whole-tree'];
    if (mergeGroupContractCrApproved) args.push('--label', 'contract-cr');
    return [{ name: 'all', command: process.execPath, args }];
  }

  // push (main / release/**) and workflow_dispatch verify whole-tree ownership,
  // boundaries, text-gate, and secret-scan; check-frozen is a PR-time gate.
  return [
    {
      name: 'check-ownership',
      command: process.execPath,
      args: [join(root, 'scripts/guards/check-ownership'), ...refArgs, '--whole-tree'],
    },
    {
      name: 'check-boundaries',
      command: process.execPath,
      args: [join(root, 'scripts/guards/check-boundaries'), ...refArgs],
    },
    {
      name: 'text-gate',
      command: process.execPath,
      args: [join(root, 'scripts/guards/text-gate'), ...refArgs],
    },
    {
      name: 'secret-scan',
      command: process.execPath,
      args: [join(root, 'scripts/guards/secret-scan'), ...refArgs],
    },
  ];
}

export function parseArgs(argv) {
  const opts = {
    root: process.cwd(),
    event: undefined,
    base: undefined,
    head: undefined,
    task: undefined,
    labels: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--') && i + 1 < argv.length) {
      const value = argv[++i];
      if (arg === '--root') opts.root = resolve(value);
      else if (arg === '--event') opts.event = value;
      else if (arg === '--base') opts.base = value;
      else if (arg === '--head') opts.head = value;
      else if (arg === '--task') opts.task = value;
      else if (arg === '--label') {
        opts.labels ??= [];
        opts.labels.push(value);
      } else {
        throw new Error(`unknown option: ${arg}`);
      }
    } else {
      throw new Error(`unknown or incomplete option: ${arg}`);
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], {
    cwd: opts.root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

  const eventPayload =
    process.env.GITHUB_EVENT_PATH && existsSync(process.env.GITHUB_EVENT_PATH)
      ? JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'))
      : {};

  const eventName = opts.event ?? process.env.GITHUB_EVENT_NAME ?? 'local';
  let baseSha = opts.base ?? process.env.GUARD_BASE_SHA ?? '';
  let headSha = opts.head ?? process.env.GUARD_HEAD_SHA ?? '';
  let taskId = opts.task ?? process.env.GUARD_TASK_ID ?? '';
  let labels = opts.labels;

  if (eventName === 'pull_request' && eventPayload.pull_request) {
    const pr = eventPayload.pull_request;
    baseSha ||= pr.base?.sha ?? '';
    headSha ||= pr.head?.sha ?? '';
    taskId ||= parseTaskIdFromBranch(pr.head?.ref ?? '') ?? '';
    if (labels === undefined) {
      labels = (pr.labels ?? []).map((l) => l?.name).filter(Boolean);
    }
  } else if (eventName === 'merge_group' && eventPayload.merge_group) {
    baseSha ||= eventPayload.merge_group.base_sha ?? '';
    headSha ||= eventPayload.merge_group.head_sha ?? '';
  } else if (eventName === 'push' || eventName === 'workflow_dispatch') {
    headSha ||= process.env.GITHUB_SHA || execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    const before = eventPayload.before;
    baseSha ||= before && before !== ZERO_SHA ? before : headSha;
  }

  let mergeGroupContractCrApproved = false;
  if (eventName === 'merge_group' && baseSha && headSha) {
    const changed = listChangedFiles(root, baseSha, headSha, false);
    const changedFrozen = changed.filter(isFrozenFile);
    if (changedFrozen.length > 0) {
      let subjects = [];
      try {
        subjects = execFileSync('git', ['log', '--format=%s', `${baseSha}..${headSha}`], {
          cwd: root,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        })
          .split('\n')
          .filter(Boolean);
      } catch {
        subjects = [];
      }
      const prNumbers = extractMergeGroupPrNumbers(eventPayload.merge_group?.head_ref ?? '', subjects);
      try {
        const result = await resolveMergeGroupFrozenApproval({
          repository: process.env.GITHUB_REPOSITORY ?? '',
          token: process.env.GITHUB_TOKEN ?? '',
          prNumbers,
          changedFrozenFiles: changedFrozen,
        });
        mergeGroupContractCrApproved = result.approved;
        console.log(`MERGE_GROUP_FROZEN approved=${result.approved} reason="${result.reason}"`);
      } catch (error) {
        console.error(`MERGE_GROUP_FROZEN verification failed closed: ${error.message}`);
        mergeGroupContractCrApproved = false;
      }
    }
  }

  const commands = buildGuardCommands({
    root,
    eventName,
    baseSha,
    headSha,
    taskId,
    labels: labels ?? [],
    mergeGroupContractCrApproved,
  });

  // Never let ambient TASK_ID or GUARD_BASE leak into guard invocation.
  const childEnv = { ...process.env };
  delete childEnv.TASK_ID;
  delete childEnv.GUARD_BASE;

  let failed = false;
  for (const item of commands) {
    console.log(`==> guard: ${item.name}`);
    const result = spawnSync(item.command, item.args, {
      cwd: root,
      env: childEnv,
      stdio: 'inherit',
    });
    if (result.status !== 0) {
      failed = true;
      process.exitCode = result.status ?? 1;
    }
  }
  if (!failed) process.exitCode = 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`RUN_GUARDS_ERROR ${error.message}`);
    process.exitCode = 2;
  });
}
