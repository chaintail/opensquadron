#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ACTIVE_STATUSES = ['in_progress', 'queued', 'waiting', 'pending', 'requested'];
const ACTIVE_STATUS_SET = new Set(ACTIVE_STATUSES);

function isProtectedBranch(branch) {
  return branch === 'main' || (typeof branch === 'string' && branch.startsWith('release/'));
}

function runBelongsToPullRequest(run, prNumber, prHeadRef) {
  const linked = Array.isArray(run.pull_requests) ? run.pull_requests : [];
  if (linked.some((p) => Number(p?.number) === Number(prNumber))) {
    return true;
  }
  if (linked.length > 0) {
    // Explicitly linked to another PR number.
    return false;
  }
  return run.event === 'pull_request' && Boolean(prHeadRef) && run.head_branch === prHeadRef;
}

/**
 * Pure selection logic for stale/superseded GitHub Actions workflow runs.
 */
export function selectRunsToCancel({
  eventName,
  action = '',
  currentRunId,
  pullRequest = null,
  mergeGroup = null,
  openPullRequests = new Map(),
  runs = [],
}) {
  const selected = [];
  const seenIds = new Set();

  for (const run of runs) {
    if (!run || seenIds.has(run.id)) continue;
    seenIds.add(run.id);

    if (Number(run.id) === Number(currentRunId)) continue;
    if (!ACTIVE_STATUS_SET.has(run.status)) continue;
    if (run.name === 'cancel-stale') continue;

    if (eventName === 'pull_request' && pullRequest) {
      if (isProtectedBranch(run.head_branch)) continue;
      if (!runBelongsToPullRequest(run, pullRequest.number, pullRequest.head?.ref)) continue;

      if (action === 'synchronize') {
        if (pullRequest.head?.sha && run.head_sha !== pullRequest.head.sha) {
          selected.push({
            id: run.id,
            name: run.name,
            headSha: run.head_sha,
            reason: `superseded by ${pullRequest.head.sha.slice(0, 7)} on PR #${pullRequest.number}`,
          });
        }
      } else if (action === 'closed' || action === 'converted_to_draft') {
        selected.push({
          id: run.id,
          name: run.name,
          headSha: run.head_sha,
          reason: `PR #${pullRequest.number} ${action}`,
        });
      }
      continue;
    }

    if (eventName === 'merge_group' && action === 'destroyed' && mergeGroup) {
      if (run.event !== 'merge_group') continue;
      const mgBranch = String(mergeGroup.head_ref ?? '').replace(/^refs\/heads\//, '');
      const matchesSha = Boolean(mergeGroup.head_sha) && run.head_sha === mergeGroup.head_sha;
      const matchesBranch = Boolean(mgBranch) && run.head_branch === mgBranch;
      if (matchesSha || matchesBranch) {
        selected.push({
          id: run.id,
          name: run.name,
          headSha: run.head_sha,
          reason: `merge group destroyed (${(mergeGroup.head_sha || mgBranch).slice(0, 12)})`,
        });
      }
      continue;
    }

    if (eventName === 'workflow_dispatch') {
      if (run.event !== 'pull_request') continue;
      if (isProtectedBranch(run.head_branch)) continue;
      const linked = Array.isArray(run.pull_requests) ? run.pull_requests : [];
      if (linked.length === 0) continue;

      const allStale = linked.every((linkedPr) => {
        const current = openPullRequests.get(Number(linkedPr.number));
        if (!current) return true;
        if (current.draft) return true;
        return Boolean(current.headSha) && run.head_sha !== current.headSha;
      });

      if (allStale) {
        const prList = linked.map((p) => `#${p.number}`).join(', ');
        selected.push({
          id: run.id,
          name: run.name,
          headSha: run.head_sha,
          reason: `stale pull_request run for ${prList}`,
        });
      }
    }
  }

  return selected.sort((a, b) => a.id - b.id);
}

async function restRequest({ apiBase, path, method = 'GET', token, fetchImpl = fetch }) {
  const response = await fetchImpl(`${apiBase}${path}`, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'opensquadron-cancel-stale',
    },
  });
  return response;
}

async function listActiveRuns({ apiBase, repository, token, fetchImpl = fetch }) {
  const runs = [];
  for (const status of ACTIVE_STATUSES) {
    for (let page = 1; page <= 5; page++) {
      const response = await restRequest({
        apiBase,
        path: `/repos/${repository}/actions/runs?status=${encodeURIComponent(status)}&per_page=100&page=${page}`,
        token,
        fetchImpl,
      });
      if (!response.ok) {
        throw new Error(`failed to list ${status} runs: HTTP ${response.status}`);
      }
      const data = await response.json();
      const batch = Array.isArray(data.workflow_runs) ? data.workflow_runs : [];
      runs.push(...batch);
      if (batch.length < 100) break;
    }
  }
  return runs;
}

async function listOpenPullRequests({ apiBase, repository, token, fetchImpl = fetch }) {
  const map = new Map();
  for (let page = 1; page <= 10; page++) {
    const response = await restRequest({
      apiBase,
      path: `/repos/${repository}/pulls?state=open&per_page=100&page=${page}`,
      token,
      fetchImpl,
    });
    if (!response.ok) {
      throw new Error(`failed to list open pull requests: HTTP ${response.status}`);
    }
    const batch = await response.json();
    if (!Array.isArray(batch) || batch.length === 0) break;
    for (const pr of batch) {
      map.set(Number(pr.number), { headSha: pr.head?.sha ?? '', draft: Boolean(pr.draft) });
    }
    if (batch.length < 100) break;
  }
  return map;
}

export async function runCancelStale({
  repository,
  token,
  eventName,
  eventPayload = {},
  currentRunId = 0,
  dryRun = false,
  apiBase = 'https://api.github.com',
  fetchImpl = fetch,
}) {
  if (!repository || !repository.includes('/')) {
    throw new Error('GITHUB_REPOSITORY must be in owner/name format');
  }
  if (!token) {
    throw new Error('GITHUB_TOKEN is required');
  }

  const runs = await listActiveRuns({ apiBase, repository, token, fetchImpl });
  const openPullRequests =
    eventName === 'workflow_dispatch'
      ? await listOpenPullRequests({ apiBase, repository, token, fetchImpl })
      : new Map();

  const targets = selectRunsToCancel({
    eventName,
    action: eventPayload.action ?? '',
    currentRunId,
    pullRequest: eventPayload.pull_request ?? null,
    mergeGroup: eventPayload.merge_group ?? null,
    openPullRequests,
    runs,
  });

  const cancelled = [];
  const skipped = [];

  for (const target of targets) {
    if (dryRun) {
      skipped.push({ ...target, status: 'dry-run' });
      continue;
    }
    const response = await restRequest({
      apiBase,
      path: `/repos/${repository}/actions/runs/${target.id}/cancel`,
      method: 'POST',
      token,
      fetchImpl,
    });
    if (response.status === 202 || response.ok) {
      cancelled.push(target);
    } else if (response.status === 409) {
      skipped.push({ ...target, status: 'already-completed' });
    } else {
      throw new Error(`failed to cancel run ${target.id}: HTTP ${response.status}`);
    }
  }

  return { inspected: runs.length, targets, cancelled, skipped };
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const repository = process.env.GITHUB_REPOSITORY ?? '';
  const token = process.env.GITHUB_TOKEN ?? '';
  const eventName = process.env.GITHUB_EVENT_NAME ?? 'workflow_dispatch';
  const currentRunId = Number(process.env.GITHUB_RUN_ID ?? '0');
  const apiBase = process.env.GITHUB_API_URL || 'https://api.github.com';
  const eventPayload =
    process.env.GITHUB_EVENT_PATH && existsSync(process.env.GITHUB_EVENT_PATH)
      ? JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'))
      : {};

  const result = await runCancelStale({
    repository,
    token,
    eventName,
    eventPayload,
    currentRunId,
    dryRun,
    apiBase,
  });

  console.log(
    `CANCEL_STALE event=${eventName} inspected=${result.inspected} targets=${result.targets.length} cancelled=${result.cancelled.length} skipped=${result.skipped.length}`,
  );

  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = [
      '### Stale Run Cancellation',
      '',
      `- **Event:** \`${eventName}${eventPayload.action ? `:${eventPayload.action}` : ''}\``,
      `- **Active runs inspected:** ${result.inspected}`,
      `- **Cancelled:** ${result.cancelled.length}`,
      ...result.cancelled.map((r) => `  - Run \`${r.id}\` (${r.name}): ${r.reason}`),
      '',
    ];
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`, 'utf8');
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`CANCEL_STALE_ERROR ${error.message}`);
    process.exitCode = 1;
  });
}
