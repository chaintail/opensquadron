import { options, context } from './context.mjs';
import { ownership, frozen } from './policy.mjs';
import { boundaries } from './boundaries.mjs';
import { textGate, secrets } from './content.mjs';

const checks = { 'check-ownership': ownership, 'check-frozen': frozen,
  'check-boundaries': boundaries, 'text-gate': textGate, 'secret-scan': secrets };

export function run(name, args = process.argv.slice(2)) {
  const start = performance.now();
  try {
    const opts = options(args);
    if (opts.help) {
      console.log(`usage: scripts/guards/${name} [--root PATH] [--base REF] [--head REF] [--task ID] [--whole-tree] [--label LABEL] [--release PATH] [--history]\n` +
        'Default base: GUARD_BASE or main; default task: TASK_ID or task/<id> branch.\n' +
        'No --head: include working changes and untracked files. --head: inspect only that commit.\n' +
        '--label is repeatable (trusted PR metadata); --release is repeatable (unpacked release outputs).\n' +
        '--history scans all reachable Git history for secrets.\n' +
        '--whole-tree checks all inspected paths for ownership instead of task diff permissions.'); return;
    }
    const ctx = context(opts), selected = name === 'all' ? Object.entries(checks) : [[name, checks[name]]];
    const errors = [];
    for (const [check, execute] of selected) {
      if (!execute) throw new Error(`unknown guard: ${check}`);
      errors.push(...execute(ctx));
    }
    for (const error of errors) console.error(error);
    console.log(`${errors.length ? 'FAIL' : 'PASS'} ${name} checks=${selected.length} changed=${ctx.changed.length} errors=${errors.length} duration=${((performance.now() - start) / 1000).toFixed(3)}s`);
    process.exitCode = errors.length ? 1 : 0;
  } catch (error) {
    console.error(`GUARD_INPUT ${error.message.split('\n')[0]}`);
    console.log(`FAIL ${name} errors=1 duration=${((performance.now() - start) / 1000).toFixed(3)}s`);
    process.exitCode = 2;
  }
}
