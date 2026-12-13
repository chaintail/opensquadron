import { execFileSync } from 'node:child_process';
import { readFileSync, lstatSync } from 'node:fs';
import { resolve, relative, posix } from 'node:path';

export function options(args) {
  const result = { root: process.cwd(), base: process.env.GUARD_BASE ?? 'main',
    task: process.env.TASK_ID, labels: [], release: [], history: false, wholeTree: false };
  const values = new Set(['root', 'base', 'head', 'task', 'label', 'release']);
  for (let i = 0; i < args.length; i++) {
    const name = args[i].replace(/^--/, '');
    if (args[i] === '--history') result.history = true;
    else if (args[i] === '--whole-tree') result.wholeTree = true;
    else if (args[i] === '--help') result.help = true;
    else if (args[i].startsWith('--') && values.has(name) && args[i + 1] && !args[i + 1].startsWith('--')) {
      const value = args[++i];
      if (name === 'label') result.labels.push(value);
      else if (name === 'release') result.release.push(value);
      else result[name] = value;
    } else throw new Error(`unknown or missing option: ${args[i]}`);
  }
  return result;
}

export function context(opts) {
  const git = (...args) => execFileSync('git', args, { cwd: opts.root, encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  const root = git('rev-parse', '--show-toplevel').trim();
  opts.root = root;
  const ref = (value) => git('rev-parse', '--verify', '--end-of-options', `${value}^{commit}`).trim();
  const base = git('merge-base', ref(opts.base), ref(opts.head ?? 'HEAD')).trim();
  const head = opts.head ? ref(opts.head) : undefined;
  // --no-renames makes a move check BOTH its old and new paths.
  const changed = new Set(git('diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', base,
    ...(head ? [head] : []), '--').split('\0').filter(Boolean));
  if (!head) for (const file of git('ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean)) changed.add(file);
  const files = head ? git('ls-tree', '-rz', '--name-only', head).split('\0').filter(Boolean) :
    [...new Set(git('ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0').filter(Boolean))];
  const cache = new Map();
  const readAt = (commit, path) => git('show', `${commit}:${path}`);
  const read = (path) => {
    if (cache.has(path)) return cache.get(path);
    let value;
    if (head) {
      if (!files.includes(path)) return undefined;
      const mode = git('ls-tree', head, '--', path).split(' ')[0];
      if (mode === '120000' || mode === '160000') throw new Error(`unsupported link or submodule: ${path}`);
      value = readAt(head, path);
    } else {
      const absolute = resolve(root, path);
      if (relative(root, absolute).startsWith('../')) throw new Error(`path outside repository: ${path}`);
      try {
        // Never follow a repository symlink while inspecting a proposed change.
        let current = root;
        for (const part of path.split('/')) {
          current = resolve(current, part);
          if (lstatSync(current).isSymbolicLink()) throw new Error(`unsupported symlink: ${path}`);
        }
        if (!lstatSync(absolute).isFile()) return undefined;
        value = readFileSync(absolute, 'utf8');
      } catch (error) {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      }
    }
    cache.set(path, value); return value;
  };
  const json = (path) => { const text = read(path); return text === undefined ? undefined : JSON.parse(text); };
  let manifests;
  const getManifests = () => {
    if (manifests) return manifests;
    manifests = new Map();
    for (const path of files.filter((p) => /^(packages\/[^/]+|apps\/(web|server))\/package\.json$/.test(p))) {
      const data = json(path);
      if (data?.name) manifests.set(data.name, { ...data, directory: posix.dirname(path) });
    }
    return manifests;
  };
  const branch = git('branch', '--show-current').trim();
  // The PR job supplies the task on detached checkouts. Keep every task/
  // branch (including misspellings) subject to base-commit permissions.
  const task = opts.task || /^task\/(.+)$/.exec(branch)?.[1];
  return { ...opts, root, base, head, changed: [...changed].sort(), files, git, read, readAt, json, get manifests() { return getManifests(); },
    wholeTree: opts.wholeTree || !task, task };
}
