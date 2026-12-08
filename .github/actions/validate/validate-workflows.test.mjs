import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  OWNED_ACTIONS,
  OWNED_WORKFLOWS,
  validateActionDocument,
  validateAll,
  validatePublicWorkflowText,
  validateWorkflowDocument,
} from './validate-workflows.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

test('all F-04 workflows and composite actions parse and satisfy structure and runner invariants', () => {
  const result = validateAll(repoRoot);
  assert.deepEqual(result.errors, []);
  assert.equal(result.ok, true);
  assert.equal(result.checked.length, OWNED_WORKFLOWS.length + OWNED_ACTIONS.length);
});

test('validator rejects env in runs-on, self-hosted runners, duplicated runner defaults, missing local actions, and unsafe rm', () => {
  const badDoc = {
    name: 'bad',
    on: { pull_request: {} },
    permissions: { bogus: 'write' },
    concurrency: { group: 'bad', 'cancel-in-progress': true },
    jobs: {
      one: {
        'runs-on': '${{ env.RUNNER }}',
        'timeout-minutes': 5,
        steps: [
          { uses: './.github/actions/does-not-exist' },
          { run: 'rm -rf "$TARGET_DIR"' },
        ],
      },
      two: {
        'runs-on': "${{ vars.CI_RUNNER || fromJSON('[\"self-hosted\",\"linux\"]') }}",
        'timeout-minutes': 5,
        steps: [{ run: 'echo ok' }],
      },
    },
  };

  const errors = validateWorkflowDocument(repoRoot, '.github/workflows/bad.yml', badDoc, 'name: bad\n');
  assert.ok(errors.some((e) => /unknown permission scope/i.test(e)));
  assert.ok(errors.some((e) => /must not reference env/i.test(e)));
  assert.ok(errors.some((e) => /local action not found/i.test(e)));
  assert.ok(errors.some((e) => /prohibited rm/i.test(e)));
  assert.ok(errors.some((e) => /exactly 1 job runs-on/i.test(e)));
  assert.ok(errors.some((e) => /names a self-hosted runner/i.test(e)));
  assert.ok(errors.some((e) => /overridable by repository variables/i.test(e)));

  const badActionErrors = validateActionDocument('.github/actions/bad/action.yml', {
    name: 'bad',
    description: 'bad',
    runs: { using: 'composite', steps: [{ run: 'echo hi' }] },
  });
  assert.ok(badActionErrors.some((e) => /must specify shell/i.test(e)));
});

test('every workflow is safe for a public repository: no self-hosted runner, pull_request_target or secret', () => {
  assert.deepEqual(validatePublicWorkflowText('ok.yml', [
    '# Comments may mention self-hosted runners.',
    'jobs:',
    '  a:',
    '    runs-on: ubuntu-latest',
    '    env:',
    '      GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}',
  ].join('\n')), []);
  const errors = validatePublicWorkflowText('bad.yml', [
    'on:',
    '  pull_request_target:',
    'jobs:',
    '  a:',
    '    runs-on: [self-hosted, linux, x64, opensquadron-ci]',
    '    env:',
    '      KEY: ${{ secrets.DEPLOY_KEY }}',
  ].join('\n'));
  assert.ok(errors.some((e) => /self-hosted/.test(e)));
  assert.ok(errors.some((e) => /pull_request_target/.test(e)));
  assert.ok(errors.some((e) => /secrets\.DEPLOY_KEY/.test(e)));
});
