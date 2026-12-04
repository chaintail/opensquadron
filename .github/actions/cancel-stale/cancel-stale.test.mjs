import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { runCancelStale, selectRunsToCancel } from './cancel-stale.mjs';

test('selectRunsToCancel cancels superseded PR runs while sparing current SHA, other PRs, protected branches, and self', () => {
  const runs = [
    { id: 100, name: 'fast', status: 'in_progress', event: 'pull_request', head_branch: 'task/RISK-01', head_sha: 'oldsha1', pull_requests: [{ number: 7 }] },
    { id: 101, name: 'android-debug', status: 'queued', event: 'pull_request', head_branch: 'task/RISK-01', head_sha: 'oldsha1', pull_requests: [{ number: 7 }] },
    { id: 102, name: 'fast', status: 'in_progress', event: 'pull_request', head_branch: 'task/RISK-01', head_sha: 'newsha2', pull_requests: [{ number: 7 }] },
    { id: 103, name: 'fast', status: 'in_progress', event: 'pull_request', head_branch: 'task/SOL-01', head_sha: 'other1', pull_requests: [{ number: 8 }] },
    { id: 104, name: 'fast', status: 'in_progress', event: 'push', head_branch: 'main', head_sha: 'mainsha', pull_requests: [] },
    { id: 105, name: 'fast', status: 'in_progress', event: 'push', head_branch: 'release/cut1', head_sha: 'relsha', pull_requests: [] },
    { id: 106, name: 'cancel-stale', status: 'in_progress', event: 'pull_request', head_branch: 'task/RISK-01', head_sha: 'oldsha1', pull_requests: [{ number: 7 }] },
    { id: 107, name: 'fast', status: 'completed', event: 'pull_request', head_branch: 'task/RISK-01', head_sha: 'oldsha1', pull_requests: [{ number: 7 }] },
  ];

  // Synchronize cancels only oldsha1 runs for PR #7.
  const syncTargets = selectRunsToCancel({
    eventName: 'pull_request',
    action: 'synchronize',
    currentRunId: 999,
    pullRequest: { number: 7, head: { ref: 'task/RISK-01', sha: 'newsha2' } },
    runs,
  });
  assert.deepEqual(
    syncTargets.map((t) => t.id),
    [100, 101],
  );

  // Closed PR cancels all active runs for PR #7 including newsha2.
  const closedTargets = selectRunsToCancel({
    eventName: 'pull_request',
    action: 'closed',
    currentRunId: 999,
    pullRequest: { number: 7, head: { ref: 'task/RISK-01', sha: 'newsha2' } },
    runs,
  });
  assert.deepEqual(
    closedTargets.map((t) => t.id),
    [100, 101, 102],
  );

  // Converted to draft cancels all active runs for PR #7.
  const draftTargets = selectRunsToCancel({
    eventName: 'pull_request',
    action: 'converted_to_draft',
    currentRunId: 999,
    pullRequest: { number: 7, head: { ref: 'task/RISK-01', sha: 'newsha2' } },
    runs,
  });
  assert.deepEqual(
    draftTargets.map((t) => t.id),
    [100, 101, 102],
  );
});

test('selectRunsToCancel handles destroyed merge groups and workflow_dispatch sweeps', () => {
  const mgRuns = [
    { id: 201, name: 'fast', status: 'in_progress', event: 'merge_group', head_branch: 'gh-readonly-queue/main/pr-7-abc', head_sha: 'mgsha1' },
    { id: 202, name: 'chaincore', status: 'queued', event: 'merge_group', head_branch: 'gh-readonly-queue/main/pr-7-abc', head_sha: 'mgsha1' },
    { id: 203, name: 'fast', status: 'in_progress', event: 'merge_group', head_branch: 'gh-readonly-queue/main/pr-8-def', head_sha: 'mgsha2' },
  ];

  const destroyed = selectRunsToCancel({
    eventName: 'merge_group',
    action: 'destroyed',
    currentRunId: 999,
    mergeGroup: { head_sha: 'mgsha1', head_ref: 'refs/heads/gh-readonly-queue/main/pr-7-abc' },
    runs: mgRuns,
  });
  assert.deepEqual(
    destroyed.map((t) => t.id),
    [201, 202],
  );

  const sweepRuns = [
    { id: 301, name: 'fast', status: 'in_progress', event: 'pull_request', head_branch: 'task/A', head_sha: 'old', pull_requests: [{ number: 1 }] },
    { id: 302, name: 'fast', status: 'in_progress', event: 'pull_request', head_branch: 'task/A', head_sha: 'latest', pull_requests: [{ number: 1 }] },
    { id: 303, name: 'fast', status: 'queued', event: 'pull_request', head_branch: 'task/B', head_sha: 'closedsha', pull_requests: [{ number: 2 }] },
    { id: 304, name: 'fast', status: 'queued', event: 'pull_request', head_branch: 'task/C', head_sha: 'draftsha', pull_requests: [{ number: 3 }] },
  ];

  const openPullRequests = new Map([
    [1, { headSha: 'latest', draft: false }],
    [3, { headSha: 'draftsha', draft: true }],
  ]);

  const swept = selectRunsToCancel({
    eventName: 'workflow_dispatch',
    currentRunId: 999,
    openPullRequests,
    runs: sweepRuns,
  });
  assert.deepEqual(
    swept.map((t) => t.id),
    [301, 303, 304],
  );
});

test('runCancelStale calls GitHub REST API and tolerates 409 already-completed', async () => {
  const cancelledIds = [];
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && req.url?.startsWith('/repos/chaintail/opensquadron/actions/runs?status=in_progress')) {
      res.end(
        JSON.stringify({
          workflow_runs: [
            { id: 501, name: 'fast', status: 'in_progress', event: 'pull_request', head_branch: 'task/F-04', head_sha: 'old1', pull_requests: [{ number: 4 }] },
            { id: 502, name: 'pages', status: 'in_progress', event: 'pull_request', head_branch: 'task/F-04', head_sha: 'old1', pull_requests: [{ number: 4 }] },
            { id: 503, name: 'fast', status: 'in_progress', event: 'pull_request', head_branch: 'task/F-04', head_sha: 'new2', pull_requests: [{ number: 4 }] },
          ],
        }),
      );
      return;
    }
    if (req.method === 'GET' && req.url?.startsWith('/repos/chaintail/opensquadron/actions/runs')) {
      res.end(JSON.stringify({ workflow_runs: [] }));
      return;
    }
    const cancelMatch = /^\/repos\/chaintail\/opensquadron\/actions\/runs\/(\d+)\/cancel$/.exec(req.url ?? '');
    if (req.method === 'POST' && cancelMatch) {
      const id = Number(cancelMatch[1]);
      cancelledIds.push(id);
      res.statusCode = id === 502 ? 409 : 202;
      res.end(JSON.stringify({}));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ message: 'not found' }));
  });

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address();
  const apiBase = `http://127.0.0.1:${port}`;

  try {
    const result = await runCancelStale({
      repository: 'chaintail/opensquadron',
      token: 'test-token',
      eventName: 'pull_request',
      eventPayload: {
        action: 'synchronize',
        pull_request: { number: 4, head: { ref: 'task/F-04', sha: 'new2' } },
      },
      currentRunId: 900,
      apiBase,
    });
    assert.deepEqual(cancelledIds, [501, 502]);
    assert.deepEqual(
      result.cancelled.map((r) => r.id),
      [501],
    );
    assert.deepEqual(
      result.skipped.map((r) => ({ id: r.id, status: r.status })),
      [{ id: 502, status: 'already-completed' }],
    );
  } finally {
    server.close();
  }
});
