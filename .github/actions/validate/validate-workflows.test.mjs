import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validatePublicWorkflowText } from './validate-workflows.mjs';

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
