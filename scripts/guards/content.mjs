import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { resolve, relative, join, dirname } from 'node:path';
import { tokens } from './modules.mjs';
import { sourceMap, ownGenerated } from './release-sources.mjs';

const allowlist = JSON.parse(readFileSync(new URL('./secret-allowlist.json', import.meta.url), 'utf8'));
const textAllowlist = JSON.parse(readFileSync(new URL('./text-allowlist.json', import.meta.url), 'utf8'));

const product = /^(?:apps\/(?:web|android|ios)\/|packages\/[^/]+\/src\/)/;
const support = /(?:\.(?:test|spec)\.|\/(?:fixtures?|test|tests|__tests__|testsupport|vendor|integration|e2e|debug)\/|\/src\/data\/fixture\/|\/data\/fixture\/)/i;
const branded = /(?:tryfolio|\bfolio\b)/i;
const forbidden = /\b(?:demo|mock(?:-?up)?|sample|placeholder)\b|\bcoming\s+soon\b/i;
const fixture = /\bfixtures?\b|(?:fixture|mock|sample)[-_ ](?:squadron|proposal|provider|data|wallet)|(?:squadron|proposal)[-_ ]fixture/i;
const textual = /\.(?:[cm]?[jt]sx?|json|html|css|svg|xml|kt|kts|swift|txt|md|ya?ml|map)$/i;
const script = /\.[cm]?[jt]sx?$/i;

function releaseFiles(paths) {
  const files = [];
  const walk = (path) => {
    const info = lstatSync(path);
    if (info.isSymbolicLink()) throw new Error(`release symlink is not inspected: ${path}`);
    if (info.isDirectory()) for (const entry of readdirSync(path).sort()) walk(join(path, entry));
    else if (info.isFile()) files.push(path);
  };
  for (const path of paths) walk(resolve(path));
  return [...new Set(files)];
}

function textParts(text, path, originAt = () => path) {
  const exceptions = textAllowlist.filter((entry) => entry.path === path);
  if (!/\.(?:[cm]?[jt]sx?|kt|kts|swift|json|map|html|xml|svg|css)$/i.test(path)) {
    for (const entry of exceptions) text = text.replaceAll(entry.value, '');
    return { copy: [text], references: [] };
  }
  const isScript = script.test(path);
  const comments = [];
  const parsed = tokens(text, { scriptCopy: isScript, onComment: isScript ? (start, end) => comments.push({ start, end }) : undefined });
  let comment = 0;
  const markup = [...text.matchAll(/>([^<>{}]+)</g)].filter(m => {
    while (comment < comments.length && comments[comment].end <= m.index) comment++;
    return !comments[comment] || m.index < comments[comment].start;
  }).map(m => m[1]);
  const copy = [...markup], references = [...markup];
  const scopes = [new Set()];
  for (let i = 0; i < parsed.length; i++) {
    const t = parsed[i], prev = parsed[i - 1], next = parsed[i + 1];
    const member = prev?.kind === 'punct' && (prev.value === '{' || prev.value === ',');
    const key = next?.value === ':' && (!isScript || member);
    if (t.kind !== 'string' && t.kind !== 'template') {
      if (!isScript) continue;
      if (t.value === '{') scopes.push(new Set());
      if (t.value === '}' && scopes.length > 1) scopes.pop();
      if (t.kind === 'regexp') references.push(t.value);
      if (t.kind === 'word' && fixture.test(t.value)) {
        const local = ['let', 'const', 'var'].includes(prev?.value) && parsed[i - 2]?.value !== 'export';
        if (local) scopes.at(-1).add(t.value);
        // Do not excuse a property, import/export, global or unresolved reference.
        if (prev?.value === '.' || key || prev?.value === 'default' || (member && [',', '}', 'as'].includes(next?.value)) ||
            !scopes.some(scope => scope.has(t.value))) references.push(t.value);
      }
      continue;
    }
    // Import paths, lookup keys and display values are references. A local variable
    // or comment in the original TypeScript does not establish a shipped reference.
    references.push(t.value);
    // A template expression can separate a prohibited word from following text.
    if (t.fragments) {
      for (const fragment of t.fragments) {
        references.push(fragment);
        copy.push(fragment);
      }
    }
    const excepted = t.kind === 'string' && textAllowlist.some(entry =>
      entry.value === t.value && entry.path === originAt(t.start));
    if (!key && !excepted) copy.push(t.value);
  }
  return { copy, references };
}

function withoutComments(text) {
  const chars = text.split('');
  let quote;
  for (let i = 0; i < text.length; i++) {
    if (quote) {
      if (text[i] === '\\') i++;
      else if (text[i] === quote) quote = undefined;
      continue;
    }
    if (['"', "'", '`'].includes(text[i])) { quote = text[i]; continue; }
    let end;
    if (text.startsWith('//', i)) { end = text.indexOf('\n', i); if (end < 0) end = text.length; }
    else if (text.startsWith('/*', i)) { end = text.indexOf('*/', i + 2); end = end < 0 ? text.length : end + 2; }
    if (end !== undefined) {
      for (let j = i; j < end; j++) if (text[j] !== '\n') chars[j] = ' ';
      i = end - 1;
    }
  }
  return chars.join('');
}

function fixtureStrings(ctx) {
  const markers = new Set();
  // Distinctive fixture identities/memos survive minification without a fixture
  // variable name. Do not blacklist shared symbols, program IDs or normal copy.
  const visit = (value) => {
    if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === 'object') for (const [key, child] of Object.entries(value)) {
      if (['multisig', 'memo'].includes(key) && typeof child === 'string' && child.length >= 12) markers.add(child);
      visit(child);
    }
  };
  for (const path of ctx.files.filter((p) => /(?:^|\/)fixtures?\/.*\.json$/.test(p))) {
    const text = ctx.read(path);
    if (text !== undefined) visit(JSON.parse(text));
  }
  return [...markers];
}

export function textGate(ctx) {
  const errors = [];
  for (const path of ctx.files.filter((p) => product.test(p) && textual.test(p) && !support.test(p))) {
    const text = ctx.read(path);
    if (text === undefined) continue;
    if (branded.test(text)) errors.push(`TEXT_FOREIGN_BRAND ${path} contains a prohibited product name or host`);
    // Check copy, not identifiers such as an HTML input's placeholder property.
    const { copy } = textParts(text, path);
    if (copy.some((s) => forbidden.test(s))) errors.push(`TEXT_FORBIDDEN_COPY ${path} contains prohibited product copy`);
  }
  const release = releaseFiles(ctx.release.map((path) => resolve(ctx.root, path)));
  const maps = new Map(release.filter((path) => path.endsWith('.map')).map((path) => [path, sourceMap(path, ctx.root)]));
  const markers = release.length ? fixtureStrings(ctx) : [];
  const markerSet = new Set(markers);
  if (ctx.release.length && !release.length) errors.push('TEXT_RELEASE_EMPTY no release files were inspected');
  for (const path of release) {
    // Inspect every byte (including native binary string tables), never assume an
    // APK/IPA/ZIP is plain text. Archives must be unpacked before calling this gate.
    const bytes = readFileSync(path), text = bytes.toString('utf8'), name = relative(ctx.root, path);
    if (bytes.subarray(0, 2).equals(Buffer.from('PK')) || bytes.subarray(0, 2).equals(Buffer.from([0x1f, 0x8b]))) {
      errors.push(`TEXT_RELEASE_ARCHIVE ${name} must be unpacked before scanning`); continue;
    }
    const inspect = (value, source, originAt, embedded = false) => {
      const { copy, references } = textParts(value, source, originAt);
      // Generated bytes, filenames, all distinctive fixture identities and all
      // non-script sources are always inspected. Only a map's original JS/TS
      // syntax needs to distinguish local names from actual literal references.
      const inCode = (!embedded || !script.test(source)) && fixture.test(value);
      if ([value, source].some((s) => branded.test(s))) errors.push(`TEXT_FOREIGN_BRAND ${source} contains a prohibited product name or host`);
      if (inCode || fixture.test(source) || references.some((s) => fixture.test(s) || markerSet.has(s)) ||
          markers.some((s) => value.includes(s)))
        errors.push(`TEXT_RELEASE_FIXTURE ${source} contains fixture data or references`);
      if (copy.some((s) => forbidden.test(s))) errors.push(`TEXT_FORBIDDEN_COPY ${source} contains prohibited product copy`);
    };
    if (maps.has(path)) {
      for (const source of maps.get(path).sources) {
        if (!source.vendor && source.text != null) inspect(source.text, source.path, undefined, true);
      }
      continue;
    }
    let map = maps.get(`${path}.map`);
    const reference = /[#@]\s*sourceMappingURL=([^\s*]+)/.exec(text)?.[1];
    if (reference) {
      map = maps.get(resolve(dirname(path), reference));
      if (!map) { errors.push(`TEXT_RELEASE_MAP ${name} references an uninspected source map`); continue; }
    }
    if (map) {
      const own = ownGenerated(text, map);
      inspect(own.text, name, own.originAt);
    } else {
      inspect(text, name);
      inspect(bytes.toString('utf16le'), name);
    }
  }
  return errors;
}

export function secretFindings(text, path) {
  if (text.includes('\0')) return [];
  const errors = [], seen = new Set();
  const report = (code, offset) => {
    const line = text.slice(0, offset).split('\n').length, key = `${code}:${line}`;
    if (!seen.has(key)) { seen.add(key); errors.push(`${code} ${path}:${line} contains credential material (value redacted)`); }
  };
  // The rule is intentionally independent of variable names and covers JSON,
  // Uint8Array, Kotlin byteArrayOf and Swift arrays. Comments cannot hide bytes.
  const uncommented = withoutComments(text);
  const arrays = /(?:\[|\bbyteArrayOf\s*\()\s*((?:(?:0[xX][\da-fA-F]+|\d+)\s*,\s*){63}(?:0[xX][\da-fA-F]+|\d+)\s*,?\s*)(?:\]|\))/g;
  for (const match of uncommented.matchAll(arrays)) {
    const values = match[1].split(',').map((v) => v.trim()).filter(Boolean).map(Number);
    if (values.length === 64 && values.every((v) => v >= 0 && v <= 255)) report('SECRET_KEY_ARRAY_64', match.index);
  }
  const rules = [
    ['SECRET_PRIVATE_KEY', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/g],
    ['SECRET_PROVIDER_TOKEN', /\b(?:AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{20,})\b/g],
    ['SECRET_LITERAL', /\b(?:[\w-]*(?:api[_-]?key|private[_-]?key|secret[_-]?key|client[_-]?secret|access[_-]?token)|password)\b["']?\s*[:=]\s*["']([A-Za-z0-9+/_=-]{16,})["']/gi],
    ['SECRET_CREDENTIAL_URL', /(?:https?|postgres(?:ql)?|mysql):\/\/[^\s/:]+:[^\s/@]+@/g],
    ['SECRET_KEY_QUERY', /[?&](?:api[-_]?key|access_token|token|secret)=([A-Za-z0-9_-]{16,})/gi],
  ];
  for (const [code, pattern] of rules) for (const match of text.matchAll(pattern)) report(code, match.index);
  return errors;
}

export function secrets(ctx) {
  const errors = [], scanned = new Set(), blobs = new Set();
  const inspect = (text, path, suffix = '') => {
    if (text === undefined) return;
    const hash = createHash('sha256').update(text).digest('hex'), key = `${path}\0${hash}`;
    if (scanned.has(key)) return;
    scanned.add(key);
    const exceptions = allowlist.filter((a) => a.path === path && a.sha256 === hash);
    errors.push(...secretFindings(text, `${path}${suffix}`).filter((finding) =>
      !exceptions.some((a) => finding.startsWith(`${a.code} `))));
  };
  for (const path of ctx.changed) inspect(ctx.read(path), path);
  const commits = ctx.git('rev-list', ...(ctx.history ? ['--all'] : [`${ctx.base}..${ctx.head ?? 'HEAD'}`])).trim().split('\n').filter(Boolean);
  for (const commit of commits) {
    if (ctx.history) {
      // A path/blob pair needs inspection only once across the reachable history.
      // This avoids repeatedly reading large unchanged vector and binary assets.
      for (const record of ctx.git('ls-tree', '-rz', commit).split('\0').filter(Boolean)) {
        const separator = record.indexOf('\t'), header = record.slice(0, separator), path = record.slice(separator + 1);
        const [, type, blob] = header.split(' ');
        const key = `${path}\0${blob}`;
        if (type !== 'blob' || blobs.has(key)) continue;
        blobs.add(key); inspect(ctx.readAt(commit, path), path, `@${commit.slice(0, 12)}`);
      }
    } else {
      const paths = ctx.git('diff-tree', '--root', '--no-commit-id', '-m', '--no-renames', '--diff-filter=ACM', '-r', '-z', '--name-only', commit);
      for (const path of paths.split('\0').filter(Boolean)) inspect(ctx.readAt(commit, path), path, `@${commit.slice(0, 12)}`);
    }
  }
  return errors;
}
