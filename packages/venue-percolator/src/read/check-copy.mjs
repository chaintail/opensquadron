/** Apply the repository copy rules only to this task's owned files. The full guard is also recorded. */
import { context, options } from '../../../../scripts/guards/context.mjs';
import { textGate } from '../../../../scripts/guards/content.mjs';
const c = context(options(['--task', 'VEN-03']));
c.files = c.files.filter(p => p.startsWith('packages/venue-percolator/src/read/') || p === 'packages/venue-percolator/src/pins.ts' || p.startsWith('packages/venue-percolator/vendor/'));
const findings = textGate(c);
for (const f of findings) console.error(f);
console.log(`${findings.length ? 'FAIL' : 'PASS'} task-copy files=${c.files.length} errors=${findings.length}`);
process.exitCode = findings.length ? 1 : 0;
