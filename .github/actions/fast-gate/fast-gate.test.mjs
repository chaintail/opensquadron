import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { computeAffected, discoverWorkspaces } from './affected.mjs';
import { buildPlan } from './plan.mjs';
import { evaluateAutoMerge, isFrozenFile, parseTaskIdFromBranch } from './policy.mjs';
import { buildExecutionPlan } from './run-affected.mjs';
import {
  buildGuardCommands,
  extractMergeGroupPrNumbers,
  resolveMergeGroupFrozenApproval,
} from './run-guards.mjs';
import { DEFAULT_RUNNER, formatRunnerJson, resolveRunner } from './runner.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

test('runner resolution defaults to the GitHub-hosted runner and refuses self-hosted labels', () => {
  assert.equal(DEFAULT_RUNNER, 'ubuntu-latest');
  assert.equal(resolveRunner(undefined), DEFAULT_RUNNER);
  assert.equal(resolveRunner(''), 'ubuntu-latest');
  assert.deepEqual(resolveRunner('   '), DEFAULT_RUNNER);
  assert.equal(resolveRunner('ubuntu-24.04'), 'ubuntu-24.04');
  assert.deepEqual(resolveRunner('["ubuntu-24.04"]'), ['ubuntu-24.04']);
  assert.equal(formatRunnerJson(''), '"ubuntu-latest"');
  assert.equal(formatRunnerJson('["ubuntu-24.04"]'), '["ubuntu-24.04"]');

  assert.throws(() => resolveRunner('self-hosted'), /GitHub-hosted runners only/);
  assert.throws(() => resolveRunner('["self-hosted", "linux", "x64"]'), /GitHub-hosted runners only/);
  assert.throws(() => resolveRunner('["linux", "opensquadron-ci"]'), /GitHub-hosted runners only/);
  assert.throws(() => resolveRunner('[]'), /at least one/);
  assert.throws(() => resolveRunner('[not-json'), /invalid CI_RUNNER/);
  assert.throws(() => resolveRunner('["ubuntu-latest", ""]'), /non-empty/);
  assert.throws(() => resolveRunner('ubuntu-latest\nextra'), /newlines/);
});

test('workspace discovery finds all repository workspaces and reverse dependency graph', () => {
  const workspaces = discoverWorkspaces(repoRoot);
  const names = new Set(workspaces.map((w) => w.name));
  assert.ok(workspaces.length >= 20, `expected >=20 workspaces, got ${workspaces.length}`);
  assert.ok(names.has('@opensquadron/contracts'));
  assert.ok(names.has('@opensquadron/risk'));
  assert.ok(names.has('@opensquadron/web'));
  assert.ok(names.has('@opensquadron/server'));

  // Leaf workspace change affects only itself.
  const webOnly = computeAffected({
    workspaces,
    changedFiles: ['apps/web/src/app/App.tsx'],
  });
  assert.deepEqual(webOnly.direct, ['@opensquadron/web']);
  assert.deepEqual(webOnly.transitive, []);
  assert.deepEqual(webOnly.affected, ['@opensquadron/web']);
  assert.equal(webOnly.needsNpm, true);
  assert.equal(webOnly.runGuardTests, false);

  // Shared package propagates transitively and skips unrelated workspaces.
  const marketChange = computeAffected({
    workspaces,
    changedFiles: ['packages/market/src/coingecko/index.ts'],
  });
  assert.deepEqual(marketChange.direct, ['@opensquadron/market']);
  assert.ok(marketChange.affected.includes('@opensquadron/intel'));
  assert.ok(marketChange.affected.includes('@opensquadron/agent'));
  assert.ok(marketChange.affected.includes('@opensquadron/web'));
  assert.ok(marketChange.affected.includes('@opensquadron/server'));
  assert.ok(!marketChange.affected.includes('@opensquadron/risk'));
  assert.ok(!marketChange.affected.includes('@opensquadron/ui-tokens'));

  // Cyclic dependencies (squads <-> txcheck <-> decode) terminate cleanly.
  const squadsChange = computeAffected({
    workspaces,
    changedFiles: ['packages/squads/src/read/index.ts'],
  });
  assert.ok(squadsChange.affected.includes('@opensquadron/squads'));
  assert.ok(squadsChange.affected.includes('@opensquadron/txcheck'));
  assert.ok(squadsChange.affected.includes('@opensquadron/decode'));

  // Global config change triggers all workspaces.
  const globalChange = computeAffected({
    workspaces,
    changedFiles: ['tsconfig.base.json'],
  });
  assert.equal(globalChange.allWorkspaces, true);
  assert.equal(globalChange.affected.length, workspaces.length);

  // Docs/Android-only change skips npm ci and workspace tests.
  const docsChange = computeAffected({
    workspaces,
    changedFiles: ['docs/design/reference.html', 'apps/android/README.md'],
  });
  assert.deepEqual(docsChange.affected, []);
  assert.equal(docsChange.needsNpm, false);
  assert.equal(docsChange.runGuardTests, false);
  assert.equal(docsChange.runVerifyTests, false);
  assert.equal(docsChange.runCiTests, false);

  // CI and guard script changes toggle their dedicated offline test suites without forcing npm ci.
  const ciChange = computeAffected({
    workspaces,
    changedFiles: ['.github/workflows/fast.yml', 'scripts/guards/policy.mjs', 'scripts/verify.mjs'],
  });
  assert.equal(ciChange.needsNpm, false);
  assert.equal(ciChange.runGuardTests, true);
  assert.equal(ciChange.runVerifyTests, true);
  assert.equal(ciChange.runCiTests, true);
});

test('auto-merge policy admits off-loop non-frozen PRs and gates frozen, loop, integration, fork, draft, and labelled PRs', () => {
  assert.equal(parseTaskIdFromBranch('task/RISK-01'), 'RISK-01');
  assert.equal(parseTaskIdFromBranch('task/VEN-02b'), 'VEN-02b');
  assert.equal(parseTaskIdFromBranch('main'), null);
  assert.equal(parseTaskIdFromBranch('feature/foo'), null);

  assert.equal(isFrozenFile('package.json'), true);
  assert.equal(isFrozenFile('package-lock.json'), true);
  assert.equal(isFrozenFile('packages/contracts/src/core/types.ts'), true);
  assert.equal(isFrozenFile('packages/vectors/out/squads/pda.json'), true);
  assert.equal(isFrozenFile('packages/ui-tokens/tokens.json'), true);
  assert.equal(isFrozenFile('packages/risk/package.json'), true);
  assert.equal(isFrozenFile('apps/web/package.json'), true);
  assert.equal(isFrozenFile('packages/risk/src/exact/index.ts'), false);
  assert.equal(isFrozenFile('.github/workflows/fast.yml'), false);

  const baseInput = {
    eventName: 'pull_request',
    baseRef: 'main',
    headRef: 'task/RISK-01',
    headRepoFullName: 'chaintail/opensquadron',
    repository: 'chaintail/opensquadron',
    draft: false,
    labels: [],
    changedFiles: ['packages/risk/src/exact/index.ts'],
    paused: false,
  };

  const ok = evaluateAutoMerge(baseInput);
  assert.equal(ok.eligible, true);
  assert.equal(ok.taskId, 'RISK-01');

  // Frozen file blocks auto-merge even when contract-cr label is present or absent.
  const frozenNoLabel = evaluateAutoMerge({
    ...baseInput,
    changedFiles: ['packages/contracts/src/core/index.ts'],
  });
  assert.equal(frozenNoLabel.eligible, false);
  assert.match(frozenNoLabel.reason, /frozen/i);

  const frozenWithLabel = evaluateAutoMerge({
    ...baseInput,
    labels: ['contract-cr'],
    changedFiles: ['packages/contracts/src/core/index.ts'],
  });
  assert.equal(frozenWithLabel.eligible, false);
  assert.match(frozenWithLabel.reason, /contract-cr/i);

  // Loop and integration tasks require the steward.
  for (const gated of ['SQ-02', 'VEN-02', 'VEN-02b', 'DEC-03', 'WEB-07', 'WEB-14', 'SRV-05', 'A-14', 'WEB-26', 'I-09']) {
    const res = evaluateAutoMerge({ ...baseInput, headRef: `task/${gated}` });
    assert.equal(res.eligible, false, `expected ${gated} to be steward-gated`);
  }

  // Steward labels block auto-merge.
  for (const label of ['steward-review', 'hold-merge', 'do-not-merge', 'loop-task', 'integration-task']) {
    const res = evaluateAutoMerge({ ...baseInput, labels: [label] });
    assert.equal(res.eligible, false, `expected label ${label} to block auto-merge`);
  }

  // Fork, draft, non-main target, paused, and non-PR events are ineligible.
  assert.equal(evaluateAutoMerge({ ...baseInput, headRepoFullName: 'external/opensquadron' }).eligible, false);
  assert.equal(evaluateAutoMerge({ ...baseInput, draft: true }).eligible, false);
  assert.equal(evaluateAutoMerge({ ...baseInput, baseRef: 'release/cut1' }).eligible, false);
  assert.equal(evaluateAutoMerge({ ...baseInput, paused: true }).eligible, false);
  assert.equal(evaluateAutoMerge({ ...baseInput, eventName: 'merge_group' }).eligible, false);
});

test('plan builds end-to-end from a PR event in an isolated git repository', () => {
  const dir = mkdtempSync(join(tmpdir(), 'osq-f04-plan-'));
  try {
    const git = (...args) =>
      execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '-b', 'main');
    git('config', 'user.name', 'guard-test'); git('config', 'user.email', 'guard-test@example.invalid');

    mkdirSync(join(dir, 'packages/alpha/src'), { recursive: true });
    mkdirSync(join(dir, 'packages/beta/src'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'root', workspaces: ['packages/*'] }));
    writeFileSync(
      join(dir, 'packages/alpha/package.json'),
      JSON.stringify({ name: '@opensquadron/alpha', scripts: { typecheck: 'true', test: 'true' } }),
    );
    writeFileSync(
      join(dir, 'packages/beta/package.json'),
      JSON.stringify({
        name: '@opensquadron/beta',
        dependencies: { '@opensquadron/alpha': '*' },
        scripts: { typecheck: 'true', test: 'true' },
      }),
    );
    writeFileSync(join(dir, 'packages/alpha/src/index.ts'), 'export const a = 1;\n');
    writeFileSync(join(dir, 'packages/beta/src/index.ts'), 'export const b = 2;\n');
    git('add', '.');
    git('commit', '-m', 'base');
    const baseSha = git('rev-parse', 'HEAD');

    git('checkout', '-b', 'task/RISK-01');
    writeFileSync(join(dir, 'packages/alpha/src/index.ts'), 'export const a = 2;\n');
    git('add', '.');
    git('commit', '-m', 'RISK-01: update alpha');
    const headSha = git('rev-parse', 'HEAD');

    const eventPath = join(dir, 'event.json');
    writeFileSync(
      eventPath,
      JSON.stringify({
        repository: { full_name: 'chaintail/opensquadron', private: false },
        pull_request: {
          number: 17,
          draft: false,
          labels: [],
          base: { ref: 'main', sha: baseSha },
          head: { ref: 'task/RISK-01', sha: headSha, repo: { full_name: 'chaintail/opensquadron' } },
        },
      }),
    );

    const plan = buildPlan(
      { root: dir, fetch: false, json: false },
      {
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_REPOSITORY: 'chaintail/opensquadron',
        CI_RUNNER: '',
      },
    );

    assert.equal(plan.taskId, 'RISK-01');
    assert.deepEqual(plan.runner, DEFAULT_RUNNER);
    assert.deepEqual(plan.changedFiles, ['packages/alpha/src/index.ts']);
    assert.deepEqual(plan.affected.direct, ['@opensquadron/alpha']);
    assert.deepEqual(plan.affected.transitive, ['@opensquadron/beta']);
    assert.deepEqual(plan.affected.affected, ['@opensquadron/alpha', '@opensquadron/beta']);
    assert.equal(plan.autoMerge.eligible, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('guard runner builds trusted commands and verifies merge_group contract-cr approvals', async () => {
  assert.deepEqual(
    extractMergeGroupPrNumbers('refs/heads/gh-readonly-queue/main/pr-42-abcdef', [
      'Merge pull request #43 from chaintail/task/F-02',
      'Some squash commit (#44)',
    ]),
    [42, 43, 44],
  );

  const prCmds = buildGuardCommands({
    root: repoRoot,
    eventName: 'pull_request',
    baseSha: 'aaa',
    headSha: 'bbb',
    taskId: 'F-04',
    labels: ['contract-cr'],
  });
  assert.equal(prCmds.length, 1);
  assert.ok(prCmds[0].args.includes('--task'));
  assert.ok(prCmds[0].args.includes('F-04'));
  assert.ok(prCmds[0].args.includes('--label'));
  assert.ok(prCmds[0].args.includes('contract-cr'));

  const pushCmds = buildGuardCommands({
    root: repoRoot,
    eventName: 'push',
    baseSha: 'aaa',
    headSha: 'bbb',
  });
  assert.deepEqual(
    pushCmds.map((c) => c.name),
    ['check-ownership', 'check-boundaries', 'text-gate', 'secret-scan'],
  );
  assert.ok(pushCmds[0].args.includes('--whole-tree'));

  // Local HTTP server to test merge_group frozen approval end-to-end.
  let prLabels = [{ name: 'contract-cr' }];
  let prFiles = [{ filename: 'packages/contracts/src/core/index.ts' }];
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/repos/chaintail/opensquadron/pulls/55') {
      res.end(JSON.stringify({ number: 55, labels: prLabels }));
      return;
    }
    if (req.url?.startsWith('/repos/chaintail/opensquadron/pulls/55/files')) {
      res.end(JSON.stringify(prFiles));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ message: 'not found' }));
  });

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address();
  const apiBase = `http://127.0.0.1:${port}`;

  try {
    const approved = await resolveMergeGroupFrozenApproval({
      repository: 'chaintail/opensquadron',
      token: 'test-token',
      prNumbers: [55],
      changedFrozenFiles: ['packages/contracts/src/core/index.ts'],
      apiBase,
    });
    assert.equal(approved.approved, true);

    // Uncovered frozen file must fail closed.
    const uncovered = await resolveMergeGroupFrozenApproval({
      repository: 'chaintail/opensquadron',
      token: 'test-token',
      prNumbers: [55],
      changedFrozenFiles: ['packages/contracts/src/core/index.ts', 'package-lock.json'],
      apiBase,
    });
    assert.equal(uncovered.approved, false);

    // Missing contract-cr label must fail closed.
    prLabels = [{ name: 'enhancement' }];
    const unlabeled = await resolveMergeGroupFrozenApproval({
      repository: 'chaintail/opensquadron',
      token: 'test-token',
      prNumbers: [55],
      changedFrozenFiles: ['packages/contracts/src/core/index.ts'],
      apiBase,
    });
    assert.equal(unlabeled.approved, false);
  } finally {
    server.close();
  }
});

test('run-affected plans typecheck, workspace tests, and script/CI checks cleanly', () => {
  const tasks = buildExecutionPlan({
    root: repoRoot,
    workspaceNames: ['@opensquadron/risk'],
    runGuardTests: true,
    runVerifyTests: true,
    runCiTests: true,
  });
  const labels = tasks.map((t) => t.label);
  assert.ok(labels.includes('typecheck @opensquadron/risk'));
  assert.ok(labels.includes('test @opensquadron/risk'));
  assert.ok(labels.includes('test scripts/guards'));
  assert.ok(labels.includes('test scripts/verify'));
  assert.ok(labels.includes('test .github/actions'));
  assert.ok(labels.includes('validate workflows'));
});
