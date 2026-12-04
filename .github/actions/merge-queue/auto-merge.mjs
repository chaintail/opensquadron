#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const VALID_METHODS = new Set(['MERGE', 'SQUASH', 'REBASE']);

const PR_STATE_QUERY = `
query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    autoMergeAllowed
    pullRequest(number: $number) {
      id
      state
      isDraft
      mergeStateStatus
      autoMergeRequest {
        enabledAt
        mergeMethod
      }
      mergeQueue {
        id
      }
      mergeQueueEntry {
        id
        state
        position
      }
    }
  }
}
`;

const ENABLE_AUTO_MERGE_MUTATION = `
mutation($pullRequestId: ID!, $mergeMethod: PullRequestMergeMethod!) {
  enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId, mergeMethod: $mergeMethod }) {
    pullRequest {
      id
      autoMergeRequest {
        enabledAt
        mergeMethod
      }
    }
  }
}
`;

const ENQUEUE_PR_MUTATION = `
mutation($pullRequestId: ID!) {
  enqueuePullRequest(input: { pullRequestId: $pullRequestId }) {
    mergeQueueEntry {
      id
      state
      position
    }
  }
}
`;

const DISABLE_AUTO_MERGE_MUTATION = `
mutation($pullRequestId: ID!) {
  disablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId }) {
    pullRequest {
      id
    }
  }
}
`;

export function normalizeMergeMethod(raw) {
  const value = String(raw || 'MERGE').trim().toUpperCase();
  if (!VALID_METHODS.has(value)) {
    throw new Error(`unsupported CI_MERGE_METHOD: ${raw} (expected MERGE, SQUASH, or REBASE)`);
  }
  return value;
}

export function planAutoMergeAction({
  eligible,
  reason = '',
  paused = false,
  autoMergeAllowed,
  pullRequest,
  mergeMethod = 'MERGE',
}) {
  const method = normalizeMergeMethod(mergeMethod);

  if (!pullRequest) {
    return { action: 'noop', summary: 'pull request not found' };
  }
  if (pullRequest.state !== 'OPEN') {
    return { action: 'noop', summary: `pull request is ${pullRequest.state}; nothing to update` };
  }
  if (pullRequest.isDraft) {
    return { action: 'noop', summary: 'pull request is a draft; waiting until ready for review' };
  }

  if (paused || !eligible) {
    const why = paused ? 'auto-merge is paused via AUTO_MERGE_PAUSED' : reason || 'steward review required';
    if (pullRequest.autoMergeRequest) {
      return { action: 'disable', summary: `disabling auto-merge (${why})` };
    }
    return { action: 'noop', summary: `steward-gated (${why})` };
  }

  if (pullRequest.mergeQueueEntry) {
    const pos = pullRequest.mergeQueueEntry.position ?? '?';
    const state = pullRequest.mergeQueueEntry.state ?? 'QUEUED';
    return { action: 'noop', summary: `already in merge queue at position ${pos} (${state})` };
  }

  if (!autoMergeAllowed) {
    return {
      action: 'warn-unconfigured',
      summary:
        'repository allow_auto_merge is disabled; run .github/actions/merge-queue/setup-merge-queue.mjs --apply once the remote exists',
    };
  }

  if (pullRequest.autoMergeRequest) {
    if (pullRequest.mergeQueue && pullRequest.mergeStateStatus === 'CLEAN') {
      return { action: 'enqueue', summary: 'auto-merge enabled and checks clean; enqueueing into merge queue' };
    }
    return { action: 'noop', summary: 'auto-merge is already enabled' };
  }

  if (pullRequest.mergeQueue && pullRequest.mergeStateStatus === 'CLEAN') {
    return {
      action: 'enable-or-enqueue',
      mergeMethod: method,
      summary: 'enabling auto-merge and entering merge queue',
    };
  }

  if (!pullRequest.mergeQueue && pullRequest.mergeStateStatus === 'CLEAN') {
    return {
      action: 'warn-no-queue',
      summary:
        'merge queue is not configured on main; run .github/actions/merge-queue/setup-merge-queue.mjs --apply to enable the merge queue ruleset',
    };
  }

  return {
    action: 'enable',
    mergeMethod: method,
    summary: `enabling auto-merge (${method}) so the PR enters the merge queue once required checks complete`,
  };
}

async function graphqlRequest({ graphqlUrl, token, query, variables, fetchImpl = fetch }) {
  const response = await fetchImpl(graphqlUrl, {
    method: 'POST',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'opensquadron-auto-merge',
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!response.ok) {
    throw new Error(`GitHub GraphQL returned HTTP ${response.status}`);
  }
  const payload = await response.json();
  if (Array.isArray(payload.errors) && payload.errors.length > 0) {
    const messages = payload.errors.map((e) => e.message).join('; ');
    const err = new Error(`GitHub GraphQL error: ${messages}`);
    err.graphqlErrors = payload.errors;
    throw err;
  }
  return payload.data;
}

export async function runAutoMerge({
  repository,
  prNumber,
  eligible,
  reason = '',
  paused = false,
  mergeMethod = 'MERGE',
  token,
  dryRun = false,
  graphqlUrl = 'https://api.github.com/graphql',
  fetchImpl = fetch,
}) {
  if (!repository || !repository.includes('/')) {
    throw new Error('REPOSITORY must be in owner/name format');
  }
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    throw new Error('PR_NUMBER must be a positive integer');
  }
  if (!token) {
    throw new Error('GITHUB_TOKEN (or MERGE_QUEUE_TOKEN) is required');
  }

  const [owner, repo] = repository.split('/');
  const data = await graphqlRequest({
    graphqlUrl,
    token,
    query: PR_STATE_QUERY,
    variables: { owner, repo, number: prNumber },
    fetchImpl,
  });

  const repoData = data?.repository;
  const pr = repoData?.pullRequest;
  const plan = planAutoMergeAction({
    eligible,
    reason,
    paused,
    autoMergeAllowed: Boolean(repoData?.autoMergeAllowed),
    pullRequest: pr,
    mergeMethod,
  });

  if (dryRun || plan.action === 'noop' || plan.action === 'warn-unconfigured' || plan.action === 'warn-no-queue') {
    return { ...plan, executed: false };
  }

  if (plan.action === 'disable') {
    await graphqlRequest({
      graphqlUrl,
      token,
      query: DISABLE_AUTO_MERGE_MUTATION,
      variables: { pullRequestId: pr.id },
      fetchImpl,
    });
    return { ...plan, executed: true };
  }

  if (plan.action === 'enqueue') {
    await graphqlRequest({
      graphqlUrl,
      token,
      query: ENQUEUE_PR_MUTATION,
      variables: { pullRequestId: pr.id },
      fetchImpl,
    });
    return { ...plan, executed: true };
  }

  if (plan.action === 'enable' || plan.action === 'enable-or-enqueue') {
    try {
      await graphqlRequest({
        graphqlUrl,
        token,
        query: ENABLE_AUTO_MERGE_MUTATION,
        variables: { pullRequestId: pr.id, mergeMethod: plan.mergeMethod },
        fetchImpl,
      });
      return { ...plan, executed: true };
    } catch (error) {
      if (plan.action === 'enable-or-enqueue' && /clean status/i.test(error.message)) {
        await graphqlRequest({
          graphqlUrl,
          token,
          query: ENQUEUE_PR_MUTATION,
          variables: { pullRequestId: pr.id },
          fetchImpl,
        });
        return {
          action: 'enqueue',
          summary: 'PR checks already clean; enqueued directly into merge queue',
          executed: true,
        };
      }
      if (/already enabled|already in a merge queue/i.test(error.message)) {
        return { action: 'noop', summary: error.message, executed: false };
      }
      throw error;
    }
  }

  return { ...plan, executed: false };
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const repository = process.env.REPOSITORY ?? process.env.GITHUB_REPOSITORY ?? '';
  const prNumber = Number(process.env.PR_NUMBER ?? '');
  const eligible = process.env.AUTO_MERGE_ELIGIBLE === 'true';
  const reason = process.env.AUTO_MERGE_REASON ?? '';
  const paused = String(process.env.AUTO_MERGE_PAUSED ?? '').toLowerCase() === 'true';
  const mergeMethod = process.env.CI_MERGE_METHOD || 'MERGE';
  const token = process.env.GITHUB_TOKEN ?? '';
  const graphqlUrl = process.env.GITHUB_GRAPHQL_URL || 'https://api.github.com/graphql';

  const result = await runAutoMerge({
    repository,
    prNumber,
    eligible,
    reason,
    paused,
    mergeMethod,
    token,
    dryRun,
    graphqlUrl,
  });

  if (result.action === 'warn-unconfigured' || result.action === 'warn-no-queue') {
    console.log(`::warning::${result.summary}`);
  } else {
    console.log(`AUTO_MERGE action=${result.action} executed=${result.executed} summary="${result.summary}"`);
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `### Merge Queue Auto-Merge\n\n- **PR:** #${prNumber}\n- **Action:** \`${result.action}\`\n- **Detail:** ${result.summary}\n\n`,
      'utf8',
    );
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`AUTO_MERGE_ERROR ${error.message}`);
    process.exitCode = 1;
  });
}
