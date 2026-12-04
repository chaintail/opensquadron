import { posix } from 'node:path';
import { builtinModules } from 'node:module';
import { imports } from './modules.mjs';

const code = /\.(?:[cm]?[jt]sx?)$/;
const test = /(?:\.(?:test|spec|check)\.|\/(?:__tests__|test|tests|fixtures|testsupport)\/)/i;
export const secretName = /\b(?:[A-Z][A-Z0-9_]*(?:API_KEY|PRIVATE_KEY|SECRET_KEY|ACCESS_TOKEN|CLIENT_SECRET|SECRET_ACCESS_KEY)|HELIUS_KEY|COINGECKO_KEY|CMC_KEY|AGENT_KEY|DATABASE_URL|API_KEY|PRIVATE_KEY|SECRET_KEY|ACCESS_TOKEN|CLIENT_SECRET)\b/;
const builtin = new Set(builtinModules.map((p) => p.replace(/^node:/, '')));
const serverModule = (name) => name.startsWith('node:') || builtin.has(name) ||
  /^(?:express|better-sqlite3|sqlite3|pg|mysql2?|oidc-provider|dotenv|server-only)(?:\/|$)/.test(name);
const serverPath = (path) => path.startsWith('apps/server/') || /(?:^|\/)server(?:\.|\/|$)/.test(path);

function exported(manifest, subpath) {
  const exports = manifest.exports;
  if (typeof exports === 'string' || (exports && !Object.keys(exports).some((k) => k.startsWith('.')))) return subpath === '.' ? exports : undefined;
  if (!exports) return subpath === '.' ? (manifest.module ?? manifest.main ?? './src/index.ts') : undefined;
  if (Object.hasOwn(exports, subpath)) return exports[subpath];
  for (const [key, target] of Object.entries(exports)) {
    const [prefix, suffix] = key.split('*');
    // Node package-export wildcards also replace nested path segments.
    if (suffix !== undefined && subpath.startsWith(prefix) && subpath.endsWith(suffix)) {
      const match = subpath.slice(prefix.length, subpath.length - suffix.length || undefined);
      const substitute = (v) => typeof v === 'string' ? v.replaceAll('*', match) :
        Object.fromEntries(Object.entries(v).map(([k, value]) => [k, substitute(value)]));
      return substitute(target);
    }
  }
  return undefined;
}
function target(value) {
  if (typeof value === 'string') return value;
  if (value && !Array.isArray(value)) return target(value.browser ?? value.import ?? value.default ?? value.node);
  return undefined;
}

export function boundaries(ctx) {
  const errors = new Set(), fileSet = new Set(ctx.files), edges = new Map();
  const source = ctx.files.filter((p) => code.test(p) && /^(packages|apps\/(web|server))\//.test(p));
  const owner = (path) => [...ctx.manifests.values()].find((m) => path.startsWith(`${m.directory}/`));
  const resolveFile = (path) => {
    const candidates = [path, ...['.ts', '.tsx', '.mts', '.js', '.jsx', '/index.ts', '/index.tsx', '/index.js'].map((ext) => path + ext)];
    if (/\.[cm]?jsx?$/.test(path)) candidates.push(path.replace(/\.[cm]?jsx?$/, '.ts'), path.replace(/\.[cm]?jsx?$/, '.tsx'));
    return candidates.find((p) => fileSet.has(p));
  };
  for (const path of source) {
    const text = ctx.read(path);
    if (text === undefined) continue;
    const from = owner(path), runtimeEdges = [];
    for (const edge of imports(text)) {
      const spec = edge.specifier;
      if (spec === undefined) { runtimeEdges.push({ ...edge }); continue; }
      let to, resolved, invalid;
      if (spec.startsWith('.')) {
        resolved = resolveFile(posix.normalize(posix.join(posix.dirname(path), spec)));
        to = resolved ? owner(resolved) : undefined;
        // Resolve the directory even when the proposed target does not exist yet.
        const logical = posix.normalize(posix.join(posix.dirname(path), spec));
        to ??= owner(logical);
        if (to && from?.name !== to.name) invalid = `BOUNDARY_DEEP_IMPORT ${path} imports ${spec}; use ${to.name}'s public export`;
      } else if (spec.startsWith('@opensquadron/')) {
        const parts = spec.split('/'), name = parts.slice(0, 2).join('/');
        to = ctx.manifests.get(name);
        const subpath = parts.length > 2 ? `./${parts.slice(2).join('/')}` : '.';
        const declaration = to && exported(to, subpath);
        if (!to || declaration === undefined) invalid = `BOUNDARY_DEEP_IMPORT ${path} imports undeclared workspace export ${spec}`;
        else {
          const destination = target(declaration);
          if (destination) resolved = resolveFile(posix.normalize(posix.join(to.directory, destination)));
          if (subpath !== '.' && subpath !== './server' && destination?.includes('/src/') && !destination.endsWith('/index.ts')) {
            invalid = `BOUNDARY_DEEP_IMPORT ${path} imports ${spec}; use the package index`;
          }
        }
      } else if (spec.startsWith('/') || spec.startsWith('file:')) {
        invalid = `BOUNDARY_ABSOLUTE_IMPORT ${path} imports ${spec}`;
      }
      if (invalid) errors.add(invalid);
      if (!test.test(path) && !edge.typeOnly && from && to && from.name !== to.name &&
          ['@opensquadron/contracts', '@opensquadron/risk', '@opensquadron/policy'].includes(from.name)) {
        errors.add(`BOUNDARY_RUNTIME_DEPENDENCY ${path} depends on ${to.name}; ${from.name} must have no workspace runtime dependency`);
      }
      if (!edge.typeOnly) runtimeEdges.push({ ...edge, resolved });
      // A server import in web is rejected even when it only imports types.
      if (path.startsWith('apps/web/src/') && !test.test(path) && (serverModule(spec) || serverPath(spec) || (resolved && serverPath(resolved)))) {
        errors.add(`BOUNDARY_SERVER_IMPORT ${path} imports server-only module ${spec}`);
      }
    }
    edges.set(path, runtimeEdges);
  }
  // Manifest-only runtime dependencies count, even before source uses them.
  for (const name of ['contracts', 'risk', 'policy']) {
    const m = ctx.manifests.get(`@opensquadron/${name}`);
    if (!m) continue;
    for (const dep of Object.keys({ ...m.dependencies, ...m.optionalDependencies, ...m.peerDependencies })) {
      if (dep.startsWith('@opensquadron/')) errors.add(`BOUNDARY_RUNTIME_DEPENDENCY ${m.directory}/package.json declares ${dep}`);
    }
  }
  const roots = source.filter((p) => p.startsWith('apps/web/src/') && !test.test(p));
  for (const name of ['agent', 'mcp']) {
    const m = ctx.manifests.get(`@opensquadron/${name}`), entry = m && target(exported(m, '.'));
    if (entry) { const file = resolveFile(posix.join(m.directory, entry)); if (file) roots.push(file); }
  }
  const visited = new Set();
  const walk = (path, chain) => {
    if (visited.has(path)) return;
    visited.add(path);
    const text = ctx.read(path);
    if (text === undefined) return;
    const secret = secretName.exec(text);
    if (secret) errors.add(`BOUNDARY_CLIENT_SECRET ${path} contains server secret name ${secret[0]} (via ${chain})`);
    for (const edge of edges.get(path) ?? []) {
      if (!edge.specifier) errors.add(`BOUNDARY_DYNAMIC_IMPORT ${path} has a computed import/require that cannot be checked`);
      else if (serverModule(edge.specifier) || serverPath(edge.specifier) || (edge.resolved && serverPath(edge.resolved))) {
        errors.add(`BOUNDARY_SERVER_IMPORT ${path} imports server-only module ${edge.specifier} (via ${chain})`);
      } else if (edge.resolved) walk(edge.resolved, `${chain} -> ${edge.resolved}`);
    }
  };
  for (const path of roots) walk(path, path);
  return [...errors];
}
