#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverWorkspaces } from './affected.mjs';

export function discoverTests(root, relativeDir, pattern = /\.test\.mjs$/) {
  const full = join(root, relativeDir);
  if (!existsSync(full)) return [];
  const results = [];
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), nextRel);
      else if (entry.isFile() && pattern.test(entry.name)) results.push(nextRel);
    }
  };
  walk(full, relativeDir);
  return results;
}

export function buildExecutionPlan({
  root,
  workspaceNames = [],
  runGuardTests = false,
  runVerifyTests = false,
  runCiTests = false,
}) {
  const known = new Map(discoverWorkspaces(root).map((w) => [w.name, w]));
  const tasks = [];

  for (const name of workspaceNames) {
    const ws = known.get(name);
    if (!ws) throw new Error(`unknown workspace: ${name}`);
    if (ws.scripts.typecheck) {
      tasks.push({
        label: `typecheck ${name}`,
        command: 'npm',
        args: ['-w', name, 'run', 'typecheck'],
      });
    }
    if (ws.scripts.test) {
      tasks.push({
        label: `test ${name}`,
        command: 'npm',
        args: ['-w', name, 'test'],
      });
    }
  }

  if (runGuardTests) {
    const guardTests = discoverTests(root, 'scripts/guards');
    if (guardTests.length > 0) {
      tasks.push({
        label: 'test scripts/guards',
        command: process.execPath,
        args: ['--test', ...guardTests],
      });
    }
  }

  if (runVerifyTests) {
    const verifyTests = discoverTests(root, 'scripts/verify');
    if (verifyTests.length > 0) {
      tasks.push({
        label: 'test scripts/verify',
        command: process.execPath,
        args: ['--test', ...verifyTests],
      });
    }
  }

  if (runCiTests) {
    const actionTests = discoverTests(root, '.github/actions');
    if (actionTests.length > 0) {
      tasks.push({
        label: 'test .github/actions',
        command: process.execPath,
        args: ['--test', ...actionTests],
      });
    }
    const validator = '.github/actions/validate/validate-workflows.mjs';
    if (existsSync(join(root, validator))) {
      tasks.push({
        label: 'validate workflows',
        command: process.execPath,
        args: [validator],
      });
    }
  }

  return tasks;
}

export function parseArgs(argv, env = process.env) {
  const opts = {
    root: process.cwd(),
    workspacesJson: env.AFFECTED_JSON ?? '[]',
    runGuardTests: env.RUN_GUARD_TESTS === 'true',
    runVerifyTests: env.RUN_VERIFY_TESTS === 'true',
    runCiTests: env.RUN_CI_TESTS === 'true',
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--run-guard-tests') opts.runGuardTests = true;
    else if (arg === '--run-verify-tests') opts.runVerifyTests = true;
    else if (arg === '--run-ci-tests') opts.runCiTests = true;
    else if (arg === '--root' && i + 1 < argv.length) opts.root = resolve(argv[++i]);
    else if (arg === '--workspaces-json' && i + 1 < argv.length) opts.workspacesJson = argv[++i];
    else throw new Error(`unknown or incomplete option: ${arg}`);
  }
  const parsed = JSON.parse(opts.workspacesJson);
  if (!Array.isArray(parsed)) throw new Error('workspaces-json must be a JSON array');
  return { ...opts, workspaceNames: parsed };
}

function main() {
  const opts = parseArgs(process.argv.slice(2), process.env);
  const tasks = buildExecutionPlan(opts);

  if (tasks.length === 0) {
    console.log('PASS affected checks=0 (no affected workspaces or script tests)');
    return;
  }

  if (opts.dryRun) {
    for (const task of tasks) {
      console.log(`DRY-RUN ${task.label}: ${task.command} ${task.args.join(' ')}`);
    }
    return;
  }

  const inActions = process.env.GITHUB_ACTIONS === 'true';
  const results = [];
  for (const task of tasks) {
    if (inActions) console.log(`::group::${task.label}`);
    else console.log(`==> ${task.label}`);
    const started = performance.now();
    const res = spawnSync(task.command, task.args, {
      cwd: opts.root,
      stdio: 'inherit',
    });
    const durationSec = ((performance.now() - started) / 1000).toFixed(2);
    const ok = res.status === 0;
    results.push({ label: task.label, ok, status: res.status ?? 1, durationSec });
    if (inActions) console.log('::endgroup::');
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = [
      '### Fast Gate Checks',
      '',
      '| Check | Status | Duration |',
      '| --- | --- | --- |',
      ...results.map((r) => `| \`${r.label}\` | ${r.ok ? 'PASS' : `FAIL (${r.status})`} | ${r.durationSec}s |`),
      '',
    ];
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${rows.join('\n')}\n`, 'utf8');
  }

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  console.log(`${failed === 0 ? 'PASS' : 'FAIL'} affected passed=${passed}/${results.length}`);
  if (failed > 0) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
