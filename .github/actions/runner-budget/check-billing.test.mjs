import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkRunnerBudget, evaluateBillingStatus, readRepoDecision } from './check-billing.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

test('readRepoDecision reads the repo decision from docs/decisions/owner.json', () => {
  const decision = readRepoDecision(repoRoot);
  const entry = JSON.parse(readFileSync(join(repoRoot, 'docs/decisions/owner.json'), 'utf8')).decisions.find((d) => d.key === 'repo');
  assert.equal(decision.repo, 'chaintail/opensquadron');
  assert.equal(decision.visibility, (entry.answered ? entry.answer : entry.default).visibility);
});

test('evaluateBillingStatus enforces zero paid minutes policy', () => {
  const pub = evaluateBillingStatus({ visibility: 'public', billing: null });
  assert.equal(pub.hostedMinutesFree, true);
  assert.equal(pub.allowHeavyHostedJobs, true);

  const privUnread = evaluateBillingStatus({ visibility: 'private', billing: null });
  assert.equal(privUnread.hostedMinutesFree, false);
  assert.equal(privUnread.allowHeavyHostedJobs, false);

  const privHealthy = evaluateBillingStatus({
    visibility: 'private',
    billing: { total_minutes_used: 150, included_minutes: 2000, total_paid_minutes_used: 0 },
  });
  assert.equal(privHealthy.allowHeavyHostedJobs, true);
  assert.equal(privHealthy.remainingMinutes, 1850);

  const privLow = evaluateBillingStatus({
    visibility: 'private',
    billing: { total_minutes_used: 1900, included_minutes: 2000, total_paid_minutes_used: 0 },
  });
  assert.equal(privLow.allowHeavyHostedJobs, false);

  const privPaid = evaluateBillingStatus({
    visibility: 'private',
    billing: { total_minutes_used: 500, included_minutes: 2000, total_paid_minutes_used: 5 },
  });
  assert.equal(privPaid.allowHeavyHostedJobs, false);
});

test('checkRunnerBudget queries repository visibility and org Actions billing when private', async () => {
  let isPrivate = true;
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/repos/chaintail/opensquadron') {
      res.end(JSON.stringify({ private: isPrivate, owner: { type: 'Organization' } }));
      return;
    }
    if (req.url === '/orgs/chaintail/settings/billing/actions') {
      res.end(JSON.stringify({ total_minutes_used: 40, included_minutes: 2000, total_paid_minutes_used: 0 }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ message: 'not found' }));
  });

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address();
  const apiBase = `http://127.0.0.1:${port}`;

  try {
    const privReport = await checkRunnerBudget({
      repository: 'chaintail/opensquadron',
      token: 'test-token',
      apiBase,
    });
    assert.equal(privReport.visibility, 'private');
    assert.equal(privReport.evaluation.allowHeavyHostedJobs, true);
    assert.equal(privReport.evaluation.remainingMinutes, 1960);

    isPrivate = false;
    const pubReport = await checkRunnerBudget({
      repository: 'chaintail/opensquadron',
      token: 'test-token',
      apiBase,
    });
    assert.equal(pubReport.visibility, 'public');
    assert.equal(pubReport.billing, null);
    assert.equal(pubReport.evaluation.hostedMinutesFree, true);
  } finally {
    server.close();
  }
});
