#!/usr/bin/env node
/**
 * Local offline validator for F-04 GitHub Actions workflows and composite actions.
 *
 * Parses YAML (using PyYAML via python3 when installed), checks workflow structure,
 * runner-in-one-place invariants, local action references, least-privilege permissions,
 * shell safety, and optionally invokes actionlint if installed on PATH.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_RUNNER } from '../fast-gate/runner.mjs';

export const OWNED_WORKFLOWS = [
  '.github/workflows/fast.yml',
  '.github/workflows/cancel-stale.yml',
];

export const OWNED_ACTIONS = [
  '.github/actions/fast-gate/action.yml',
  '.github/actions/merge-queue/action.yml',
  '.github/actions/cancel-stale/action.yml',
];

const VALID_PERMISSIONS = new Set([
  'actions',
  'attestations',
  'checks',
  'contents',
  'deployments',
  'discussions',
  'id-token',
  'issues',
  'models',
  'packages',
  'pages',
  'pull-requests',
  'repository-projects',
  'security-events',
  'statuses',
]);

const VALID_PERMISSION_LEVELS = new Set(['read', 'write', 'none']);

export function parseYamlFile(filePath) {
  const script = `
import json, sys, yaml
with open(sys.argv[1], 'r', encoding='utf-8') as f:
    data = yaml.safe_load(f)
print(json.dumps(data))
`;
  const output = execFileSync('python3', ['-c', script, filePath], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return JSON.parse(output);
}

function checkPermissions(scopeLabel, permissions, errors) {
  if (permissions === undefined) return;
  if (typeof permissions === 'string') {
    if (!['read-all', 'write-all'].includes(permissions)) {
      errors.push(`${scopeLabel}: invalid permissions string ${permissions}`);
    }
    return;
  }
  if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions)) {
    errors.push(`${scopeLabel}: permissions must be a mapping`);
    return;
  }
  for (const [scope, level] of Object.entries(permissions)) {
    if (!VALID_PERMISSIONS.has(scope)) {
      errors.push(`${scopeLabel}: unknown permission scope "${scope}"`);
    }
    if (!VALID_PERMISSION_LEVELS.has(level)) {
      errors.push(`${scopeLabel}: invalid permission level "${level}" for "${scope}"`);
    }
  }
}

function checkShellSafety(scopeLabel, runScript, errors) {
  if (typeof runScript !== 'string') return;
  // Never write rm with a path built from a shell variable or command substitution.
  if (/\brm\s+[^\n;#]*(?:\$|\`)/.test(runScript)) {
    errors.push(`${scopeLabel}: prohibited rm with variable or command substitution`);
  }
}

export function validateWorkflowDocument(root, relPath, doc, rawText) {
  const errors = [];
  if (!doc || typeof doc !== 'object') {
    return [`${relPath}: YAML did not parse into a mapping`];
  }
  if (typeof doc.name !== 'string' || !doc.name.trim()) {
    errors.push(`${relPath}: missing workflow name`);
  }
  // PyYAML 1.1 safe_load parses unquoted `on:` as boolean True ("true" in JSON).
  const triggers = doc.on ?? doc.true;
  if (!triggers || typeof triggers !== 'object') {
    errors.push(`${relPath}: missing "on" trigger block`);
  }
  if (!doc.jobs || typeof doc.jobs !== 'object' || Object.keys(doc.jobs).length === 0) {
    errors.push(`${relPath}: missing "jobs" block`);
    return errors;
  }

  checkPermissions(`${relPath} (top-level)`, doc.permissions, errors);

  if (!doc.concurrency || typeof doc.concurrency !== 'object' || !doc.concurrency.group) {
    errors.push(`${relPath}: missing concurrency group`);
  }

  // Verify the default runner label is named in exactly one runs-on place per workflow.
  let hardcodedRunnerPlaces = 0;
  for (const [jobId, job] of Object.entries(doc.jobs)) {
    const scope = `${relPath}#jobs.${jobId}`;
    if (!job || typeof job !== 'object') {
      errors.push(`${scope}: invalid job object`);
      continue;
    }
    checkPermissions(scope, job.permissions, errors);

    if (!job['runs-on']) {
      errors.push(`${scope}: missing runs-on`);
    } else {
      const runsOnStr = typeof job['runs-on'] === 'string' ? job['runs-on'] : JSON.stringify(job['runs-on']);
      // Public repository: fork pull requests must never reach a self-hosted runner, and a repository
      // variable must not be able to move a job onto one.
      if (/self-hosted|opensquadron-(ci|android)/i.test(runsOnStr)) {
        errors.push(`${scope}: runs-on names a self-hosted runner; the public repository uses GitHub-hosted runners only`);
      }
      if (/\benv\./.test(runsOnStr)) {
        errors.push(`${scope}: runs-on must not reference env context`);
      }
      if (/\bvars\./.test(runsOnStr)) {
        errors.push(`${scope}: runs-on must not be overridable by repository variables`);
      }
      const inheritsFromNeeds = /\bneeds\.[A-Za-z0-9_-]+\.outputs\./.test(runsOnStr);
      if (!inheritsFromNeeds) {
        hardcodedRunnerPlaces++;
        if (runsOnStr !== DEFAULT_RUNNER) {
          errors.push(`${scope}: runs-on must be ${DEFAULT_RUNNER}`);
        }
      }
    }

    if (typeof job['timeout-minutes'] !== 'number' || job['timeout-minutes'] <= 0) {
      errors.push(`${scope}: missing positive timeout-minutes`);
    }

    if (!Array.isArray(job.steps) || job.steps.length === 0) {
      errors.push(`${scope}: missing steps`);
      continue;
    }

    for (let idx = 0; idx < job.steps.length; idx++) {
      const step = job.steps[idx];
      const stepScope = `${scope}.steps[${idx}]`;
      if (!step.uses && !step.run) {
        errors.push(`${stepScope}: step must specify uses or run`);
      }
      if (typeof step.uses === 'string' && step.uses.startsWith('./')) {
        const localAction = join(root, step.uses, 'action.yml');
        const localActionYaml = join(root, step.uses, 'action.yaml');
        if (!existsSync(localAction) && !existsSync(localActionYaml)) {
          errors.push(`${stepScope}: local action not found at ${step.uses}`);
        }
      }
      checkShellSafety(stepScope, step.run, errors);
    }
  }

  if (hardcodedRunnerPlaces !== 1) {
    errors.push(
      `${relPath}: expected runner default to be named in exactly 1 job runs-on (found ${hardcodedRunnerPlaces})`,
    );
  }

  // Ensure YAML anchors are not used (GitHub Actions does not support YAML anchors).
  if (/^\s*[^#\n]*\s[&*][A-Za-z0-9_-]+/m.test(rawText)) {
    errors.push(`${relPath}: YAML anchors/aliases are not supported by GitHub Actions`);
  }

  return errors;
}

export function validateActionDocument(relPath, doc) {
  const errors = [];
  if (!doc || typeof doc !== 'object') {
    return [`${relPath}: YAML did not parse into a mapping`];
  }
  if (typeof doc.name !== 'string' || !doc.name.trim()) {
    errors.push(`${relPath}: missing action name`);
  }
  if (typeof doc.description !== 'string' || !doc.description.trim()) {
    errors.push(`${relPath}: missing action description`);
  }
  if (!doc.runs || doc.runs.using !== 'composite' || !Array.isArray(doc.runs.steps) || doc.runs.steps.length === 0) {
    errors.push(`${relPath}: composite action must declare runs.using=composite with steps`);
    return errors;
  }
  for (let idx = 0; idx < doc.runs.steps.length; idx++) {
    const step = doc.runs.steps[idx];
    const stepScope = `${relPath}#runs.steps[${idx}]`;
    if (step.run && !step.shell) {
      errors.push(`${stepScope}: composite action run step must specify shell`);
    }
    checkShellSafety(stepScope, step.run, errors);
  }
  return errors;
}

/**
 * Every workflow in the repository (not only the F-04 ones) must be safe to run from a public repository:
 * no self-hosted runner labels, no pull_request_target, and no secret other than the built-in GITHUB_TOKEN.
 */
export function validatePublicWorkflowText(relPath, rawText) {
  const errors = [];
  const code = rawText.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
  if (/self-hosted|opensquadron-(ci|android)\b/i.test(code)) {
    errors.push(`${relPath}: names a self-hosted runner; public workflows use GitHub-hosted runners only`);
  }
  if (/\bpull_request_target\b/.test(code)) {
    errors.push(`${relPath}: pull_request_target runs fork code with base-repository privileges`);
  }
  for (const match of code.matchAll(/\bsecrets\.([A-Za-z0-9_]+)/g)) {
    if (match[1] !== 'GITHUB_TOKEN') errors.push(`${relPath}: uses secrets.${match[1]}; public workflows use no repository secret`);
  }
  return errors;
}

export function listWorkflowFiles(root) {
  const dir = join(root, '.github/workflows');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => /\.ya?ml$/.test(name))
    .sort()
    .map((name) => `.github/workflows/${name}`);
}

export function validateAll(root) {
  const errors = [];
  const checked = [];

  for (const relPath of listWorkflowFiles(root)) {
    errors.push(...validatePublicWorkflowText(relPath, readFileSync(join(root, relPath), 'utf8')));
  }

  for (const relPath of OWNED_WORKFLOWS) {
    const abs = join(root, relPath);
    if (!existsSync(abs)) {
      errors.push(`${relPath}: file not found`);
      continue;
    }
    const raw = readFileSync(abs, 'utf8');
    try {
      const doc = parseYamlFile(abs);
      errors.push(...validateWorkflowDocument(root, relPath, doc, raw));
      checked.push(relPath);
    } catch (error) {
      errors.push(`${relPath}: YAML parse error: ${error.message}`);
    }
  }

  for (const relPath of OWNED_ACTIONS) {
    const abs = join(root, relPath);
    if (!existsSync(abs)) {
      errors.push(`${relPath}: file not found`);
      continue;
    }
    try {
      const doc = parseYamlFile(abs);
      errors.push(...validateActionDocument(relPath, doc));
      checked.push(relPath);
    } catch (error) {
      errors.push(`${relPath}: YAML parse error: ${error.message}`);
    }
  }

  let actionlintStatus = 'not-installed';
  const which = spawnSync('which', ['actionlint'], { encoding: 'utf8' });
  if (which.status === 0 && which.stdout.trim()) {
    const lint = spawnSync(
      'actionlint',
      OWNED_WORKFLOWS.map((p) => join(root, p)),
      { cwd: root, encoding: 'utf8' },
    );
    if (lint.status === 0) {
      actionlintStatus = 'pass';
    } else {
      actionlintStatus = 'fail';
      errors.push(`actionlint failed:\n${lint.stdout}${lint.stderr}`.trim());
    }
  }

  return { ok: errors.length === 0, checked, errors, actionlintStatus };
}

function main() {
  const rootArgIndex = process.argv.indexOf('--root');
  const root = rootArgIndex >= 0 && process.argv[rootArgIndex + 1]
    ? resolve(process.argv[rootArgIndex + 1])
    : process.cwd();

  const result = validateAll(root);
  for (const err of result.errors) console.error(`WORKFLOW_VALIDATE ${err}`);
  console.log(
    `${result.ok ? 'PASS' : 'FAIL'} workflow-validate files=${result.checked.length} errors=${result.errors.length} actionlint=${result.actionlintStatus}`,
  );
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
