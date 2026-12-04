import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';

export const GLOBAL_TRIGGER_FILES = new Set([
  'package.json',
  'package-lock.json',
  'tsconfig.base.json',
  '.nvmrc',
  '.npmrc',
  'docs/decisions/owner.json',
]);

function normalizePath(path) {
  return path.replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Discover all npm workspaces declared in the repository root package.json.
 */
export function discoverWorkspaces(root) {
  const rootManifestPath = join(root, 'package.json');
  const rootManifest = JSON.parse(readFileSync(rootManifestPath, 'utf8'));
  const patterns = Array.isArray(rootManifest.workspaces) ? rootManifest.workspaces : [];
  const dirs = new Set();

  for (const rawPattern of patterns) {
    const pattern = normalizePath(String(rawPattern)).replace(/\/+$/, '');
    if (pattern.endsWith('/*')) {
      const parent = pattern.slice(0, -2);
      const fullParent = join(root, parent);
      if (!existsSync(fullParent)) continue;
      for (const entry of readdirSync(fullParent, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const relDir = posix.join(parent, entry.name);
        if (existsSync(join(root, relDir, 'package.json'))) {
          dirs.add(relDir);
        }
      }
    } else if (existsSync(join(root, pattern, 'package.json'))) {
      dirs.add(pattern);
    }
  }

  const rawWorkspaces = [];
  for (const dir of [...dirs].sort()) {
    const pkg = JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8'));
    if (!pkg.name) continue;
    const allDeps = {
      ...pkg.dependencies,
      ...pkg.devDependencies,
      ...pkg.peerDependencies,
      ...pkg.optionalDependencies,
    };
    rawWorkspaces.push({
      name: pkg.name,
      dir,
      scripts: {
        typecheck: typeof pkg.scripts?.typecheck === 'string',
        test: typeof pkg.scripts?.test === 'string',
      },
      allDepNames: Object.keys(allDeps),
    });
  }

  const knownNames = new Set(rawWorkspaces.map((w) => w.name));
  return rawWorkspaces
    .map((w) => ({
      name: w.name,
      dir: w.dir,
      scripts: w.scripts,
      internalDeps: w.allDepNames.filter((dep) => knownNames.has(dep) && dep !== w.name).sort(),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Compute directly changed workspaces, transitive reverse dependents, and
 * repository script/workflow test flags from a list of changed repository paths.
 */
export function computeAffected({ workspaces, changedFiles, runAll = false }) {
  const normalized = [...new Set(changedFiles.map(normalizePath).filter(Boolean))].sort();
  const reverseDeps = new Map();
  for (const ws of workspaces) reverseDeps.set(ws.name, new Set());
  for (const ws of workspaces) {
    for (const dep of ws.internalDeps) {
      if (reverseDeps.has(dep)) reverseDeps.get(dep).add(ws.name);
    }
  }

  const runGuardTests = runAll || normalized.some(
    (file) => file === 'OWNERS.md' || file.startsWith('scripts/guards/'),
  );
  const runVerifyTests = runAll || normalized.some(
    (file) => file === 'scripts/verify.mjs' || file.startsWith('scripts/verify/'),
  );
  const runCiTests = runAll || normalized.some(
    (file) =>
      file === '.github/workflows/fast.yml' ||
      file === '.github/workflows/cancel-stale.yml' ||
      file.startsWith('.github/actions/'),
  );

  const globalTrigger = runAll || normalized.some((file) => GLOBAL_TRIGGER_FILES.has(file));
  if (globalTrigger) {
    const allNames = workspaces.map((w) => w.name).sort();
    return {
      allWorkspaces: true,
      direct: allNames,
      transitive: [],
      affected: allNames,
      runGuardTests,
      runVerifyTests,
      runCiTests,
      needsNpm: allNames.length > 0,
    };
  }

  const directSet = new Set();
  for (const file of normalized) {
    for (const ws of workspaces) {
      if (file === ws.dir || file.startsWith(`${ws.dir}/`)) {
        directSet.add(ws.name);
      }
    }
  }

  // BFS over reverse dependencies; visited set handles cycles (e.g. squads <-> txcheck <-> decode).
  const visited = new Set(directSet);
  const queue = [...directSet];
  while (queue.length > 0) {
    const current = queue.shift();
    for (const dependent of reverseDeps.get(current) ?? []) {
      if (!visited.has(dependent)) {
        visited.add(dependent);
        queue.push(dependent);
      }
    }
  }

  const direct = [...directSet].sort();
  const affected = [...visited].sort();
  const transitive = affected.filter((name) => !directSet.has(name));

  return {
    allWorkspaces: false,
    direct,
    transitive,
    affected,
    runGuardTests,
    runVerifyTests,
    runCiTests,
    needsNpm: affected.length > 0,
  };
}
