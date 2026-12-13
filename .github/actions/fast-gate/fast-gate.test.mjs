import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { computeAffected, discoverWorkspaces } from './affected.mjs';
import { buildPlan } from './plan.mjs';
import { buildExecutionPlan } from './run-affected.mjs';
import { DEFAULT_RUNNER } from './runner.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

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
