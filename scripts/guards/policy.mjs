import { parseOwners, matches, overlaps } from './globs.mjs';

export function ownership(ctx) {
  const errors = [], original = parseOwners(ctx.readAt(ctx.base, 'OWNERS.md'));
  const currentText = ctx.read('OWNERS.md');
  const current = currentText === undefined ? new Map() : parseOwners(currentText);
  const examined = new Set();
  for (const records of [original, current]) {
    const globs = [...records].flatMap(([task, list]) => list.map((glob) => ({ task, glob })));
    for (let i = 0; i < globs.length; i++) for (let j = i + 1; j < globs.length; j++) {
      const a = globs[i], b = globs[j], key = `${a.task}:${a.glob}|${b.task}:${b.glob}`;
      if (examined.has(key)) continue;
      examined.add(key);
      if (overlaps(a.glob, b.glob)) errors.push(`OWNERSHIP_OVERLAP ${a.task} ${a.glob} overlaps ${b.task} ${b.glob}`);
    }
  }
  if (ctx.wholeTree) {
    const globs = [...current.values()].flat();
    for (const path of ctx.files) {
      if (!globs.some((glob) => matches(glob, path))) errors.push(`OWNERSHIP_UNOWNED ${path} has no owner in OWNERS.md`);
    }
  } else if (!ctx.task || !original.has(ctx.task)) errors.push(`OWNERSHIP_TASK unknown or missing task: ${ctx.task ?? '(unset)'}`);
  else for (const path of ctx.changed) {
    if (!original.get(ctx.task).some((glob) => matches(glob, path))) errors.push(`OWNERSHIP_FOREIGN ${ctx.task} may not edit ${path}`);
  }
  if (currentText === undefined) errors.push('OWNERSHIP_MISSING OWNERS.md was removed');
  return errors;
}

export function frozen(ctx) {
  if (ctx.labels.includes('contract-cr')) return [];
  return ctx.changed.filter((p) => p === 'package-lock.json' || p === 'package.json' ||
    p.startsWith('packages/contracts/') || p.startsWith('packages/vectors/out/') ||
    p === 'packages/ui-tokens/tokens.json' || /^(packages\/[^/]+|apps\/(web|server))\/package\.json$/.test(p))
    .map((p) => `FROZEN_FILE ${p} requires the contract-cr label`);
}
