import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { normalizeMergeMethod, planAutoMergeAction, runAutoMerge } from './auto-merge.mjs';
import {
  applyMergeQueueSetup,
  buildMergeQueueRulesetPayload,
  buildRepositorySettingsPayload,
  readDefaultRepository,
  REQUIRED_CHECK_CONTEXT,
  RULESET_NAME,
} from './setup-merge-queue.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

test('planAutoMergeAction covers enable, enqueue, disable, idempotency, and unconfigured states', () => {
  assert.equal(normalizeMergeMethod('squash'), 'SQUASH');
  assert.equal(normalizeMergeMethod(''), 'MERGE');
  assert.throws(() => normalizeMergeMethod('FAST_FORWARD'), /unsupported/);

  const openPr = {
    id: 'PR_1',
    state: 'OPEN',
    isDraft: false,
    mergeStateStatus: 'BLOCKED',
    autoMergeRequest: null,
    mergeQueue: { id: 'MQ_1' },
    mergeQueueEntry: null,
  };

  // Pending required checks -> enable auto-merge.
  assert.equal(
    planAutoMergeAction({ eligible: true, autoMergeAllowed: true, pullRequest: openPr }).action,
    'enable',
  );

  // Merge queue present and checks clean -> enable-or-enqueue.
  assert.equal(
    planAutoMergeAction({
      eligible: true,
      autoMergeAllowed: true,
      pullRequest: { ...openPr, mergeStateStatus: 'CLEAN' },
    }).action,
    'enable-or-enqueue',
  );

  // Already enabled and checks clean on a merge-queued branch -> enqueue.
  assert.equal(
    planAutoMergeAction({
      eligible: true,
      autoMergeAllowed: true,
      pullRequest: {
        ...openPr,
        mergeStateStatus: 'CLEAN',
        autoMergeRequest: { enabledAt: '2026-12-04T00:00:00Z', mergeMethod: 'MERGE' },
      },
    }).action,
    'enqueue',
  );

  // Already in merge queue -> noop.
  assert.equal(
    planAutoMergeAction({
      eligible: true,
      autoMergeAllowed: true,
      pullRequest: { ...openPr, mergeQueueEntry: { id: 'MQE_1', position: 1, state: 'QUEUED' } },
    }).action,
    'noop',
  );

  // Ineligible with existing auto-merge -> disable.
  assert.equal(
    planAutoMergeAction({
      eligible: false,
      reason: 'steward label present: hold-merge',
      autoMergeAllowed: true,
      pullRequest: { ...openPr, autoMergeRequest: { enabledAt: '2026-12-04T00:00:00Z', mergeMethod: 'MERGE' } },
    }).action,
    'disable',
  );

  // Paused with existing auto-merge -> disable.
  assert.equal(
    planAutoMergeAction({
      eligible: true,
      paused: true,
      autoMergeAllowed: true,
      pullRequest: { ...openPr, autoMergeRequest: { enabledAt: '2026-12-04T00:00:00Z', mergeMethod: 'MERGE' } },
    }).action,
    'disable',
  );

  // Unconfigured repo settings -> warning without crash.
  assert.equal(
    planAutoMergeAction({ eligible: true, autoMergeAllowed: false, pullRequest: openPr }).action,
    'warn-unconfigured',
  );

  // Clean PR with no merge queue configured -> warning without bypassing merge queue.
  assert.equal(
    planAutoMergeAction({
      eligible: true,
      autoMergeAllowed: true,
      pullRequest: { ...openPr, mergeQueue: null, mergeStateStatus: 'CLEAN' },
    }).action,
    'warn-no-queue',
  );

  // Draft or merged PR -> noop.
  assert.equal(
    planAutoMergeAction({ eligible: true, autoMergeAllowed: true, pullRequest: { ...openPr, isDraft: true } }).action,
    'noop',
  );
  assert.equal(
    planAutoMergeAction({ eligible: true, autoMergeAllowed: true, pullRequest: { ...openPr, state: 'MERGED' } }).action,
    'noop',
  );
});

test('runAutoMerge executes GraphQL mutations including clean-status fallback to enqueuePullRequest', async () => {
  const calls = [];
  let state = {
    autoMergeAllowed: true,
    pullRequest: {
      id: 'PR_kwDO123',
      state: 'OPEN',
      isDraft: false,
      mergeStateStatus: 'CLEAN',
      autoMergeRequest: null,
      mergeQueue: { id: 'MQ_1' },
      mergeQueueEntry: null,
    },
  };
  let failEnableWithCleanStatus = true;

  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const { query, variables } = JSON.parse(body);
      res.setHeader('Content-Type', 'application/json');
      if (query.includes('autoMergeAllowed')) {
        calls.push({ op: 'query', variables });
        res.end(JSON.stringify({ data: { repository: state } }));
        return;
      }
      if (query.includes('enablePullRequestAutoMerge')) {
        calls.push({ op: 'enable', variables });
        if (failEnableWithCleanStatus) {
          res.end(JSON.stringify({ errors: [{ message: 'Pull request is in clean status' }] }));
          return;
        }
        res.end(JSON.stringify({ data: { enablePullRequestAutoMerge: { pullRequest: { id: variables.pullRequestId } } } }));
        return;
      }
      if (query.includes('enqueuePullRequest')) {
        calls.push({ op: 'enqueue', variables });
        res.end(JSON.stringify({ data: { enqueuePullRequest: { mergeQueueEntry: { id: 'MQE_1', position: 1, state: 'QUEUED' } } } }));
        return;
      }
      if (query.includes('disablePullRequestAutoMerge')) {
        calls.push({ op: 'disable', variables });
        res.end(JSON.stringify({ data: { disablePullRequestAutoMerge: { pullRequest: { id: variables.pullRequestId } } } }));
        return;
      }
      res.statusCode = 400;
      res.end(JSON.stringify({ errors: [{ message: 'unexpected query' }] }));
    });
  });

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address();
  const graphqlUrl = `http://127.0.0.1:${port}/graphql`;

  try {
    // 1. Clean PR with merge queue falls back from enable -> enqueue cleanly.
    const enqueued = await runAutoMerge({
      repository: 'chaintail/opensquadron',
      prNumber: 12,
      eligible: true,
      token: 'test-token',
      graphqlUrl,
    });
    assert.equal(enqueued.action, 'enqueue');
    assert.equal(enqueued.executed, true);
    assert.deepEqual(
      calls.map((c) => c.op),
      ['query', 'enable', 'enqueue'],
    );

    // 2. Previously enabled PR becomes ineligible -> disables auto-merge.
    calls.length = 0;
    state.pullRequest.autoMergeRequest = { enabledAt: '2026-12-04T00:00:00Z', mergeMethod: 'MERGE' };
    const disabled = await runAutoMerge({
      repository: 'chaintail/opensquadron',
      prNumber: 12,
      eligible: false,
      reason: 'touches frozen file(s): package.json',
      token: 'test-token',
      graphqlUrl,
    });
    assert.equal(disabled.action, 'disable');
    assert.equal(disabled.executed, true);
    assert.deepEqual(
      calls.map((c) => c.op),
      ['query', 'disable'],
    );
  } finally {
    server.close();
  }
});

test('setup-merge-queue reads owner.json default and creates/updates the main merge queue ruleset', async () => {
  assert.equal(readDefaultRepository(repoRoot), 'chaintail/opensquadron');
  assert.deepEqual(buildRepositorySettingsPayload(), {
    allow_auto_merge: true,
    delete_branch_on_merge: true,
  });

  const payload = buildMergeQueueRulesetPayload();
  assert.equal(payload.name, RULESET_NAME);
  assert.deepEqual(payload.conditions.ref_name.include, ['refs/heads/main']);
  const checksRule = payload.rules.find((r) => r.type === 'required_status_checks');
  assert.deepEqual(checksRule.parameters.required_status_checks, [{ context: REQUIRED_CHECK_CONTEXT }]);
  const mqRule = payload.rules.find((r) => r.type === 'merge_queue');
  assert.equal(mqRule.parameters.merge_method, 'MERGE');

  const requests = [];
  let existingRulesets = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null });
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'PATCH' && req.url === '/repos/chaintail/opensquadron') {
        res.end(JSON.stringify({ allow_auto_merge: true }));
        return;
      }
      if (req.method === 'GET' && req.url?.startsWith('/repos/chaintail/opensquadron/rulesets')) {
        res.end(JSON.stringify(existingRulesets));
        return;
      }
      if (req.method === 'POST' && req.url === '/repos/chaintail/opensquadron/rulesets') {
        existingRulesets = [{ id: 901, name: RULESET_NAME }];
        res.end(JSON.stringify({ id: 901, name: RULESET_NAME }));
        return;
      }
      if (req.method === 'PUT' && req.url === '/repos/chaintail/opensquadron/rulesets/901') {
        res.end(JSON.stringify({ id: 901, name: RULESET_NAME }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ message: 'not found' }));
    });
  });

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address();
  const apiBase = `http://127.0.0.1:${port}`;

  try {
    const first = await applyMergeQueueSetup({
      repository: 'chaintail/opensquadron',
      token: 'test-token',
      apiBase,
    });
    assert.equal(first.action, 'created');
    assert.equal(first.rulesetId, 901);

    const second = await applyMergeQueueSetup({
      repository: 'chaintail/opensquadron',
      token: 'test-token',
      apiBase,
    });
    assert.equal(second.action, 'updated');
    assert.equal(second.rulesetId, 901);
  } finally {
    server.close();
  }
});
