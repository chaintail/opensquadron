import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { resolve, relative, join } from 'node:path';
import { tokens } from './modules.mjs';

const allowlist = JSON.parse(readFileSync(new URL('./secret-allowlist.json', import.meta.url), 'utf8'));

const product = /^(?:apps\/(?:web|android|ios)\/|packages\/[^/]+\/src\/)/;
const support = /(?:\.(?:test|spec)\.|\/(?:fixtures?|test|tests|__tests__|testsupport|vendor|integration|e2e|debug)\/|\/src\/data\/fixture\/|\/data\/fixture\/)/i;
const branded = /(?:tryfolio|\bfolio\b)/i;
const forbidden = /\b(?:demo|mock(?:-?up)?|sample|placeholder)\b|\bcoming\s+soon\b/i;
const fixture = /\bfixtures?\b|(?:fixture|mock|sample)[-_ ](?:squadron|proposal|provider|data|wallet)|(?:squadron|proposal)[-_ ]fixture/i;
const textual = /\.(?:[cm]?[jt]sx?|json|html|css|svg|xml|kt|kts|swift|txt|md|ya?ml|map)$/i;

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

function copyStrings(text, path) {
  if (!/\.(?:[cm]?[jt]sx?|kt|kts|swift|json|map|html|xml|svg|css)$/.test(path)) return [text];
  const parsed = tokens(text);
  return parsed.filter((t, i) => (t.kind === 'string' || t.kind === 'template') && parsed[i + 1]?.value !== ':')
    .map((t) => t.value).concat([...text.matchAll(/>([^<>{}]+)</g)].map((m) => m[1]));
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
    const literals = copyStrings(text, path);
    if (literals.some((s) => forbidden.test(s))) errors.push(`TEXT_FORBIDDEN_COPY ${path} contains prohibited product copy`);
  }
  const release = releaseFiles(ctx.release.map((path) => resolve(ctx.root, path)));
  const markers = release.length ? fixtureStrings(ctx) : [];
  if (ctx.release.length && !release.length) errors.push('TEXT_RELEASE_EMPTY no release files were inspected');
  for (const path of release) {
    // Inspect every byte (including native binary string tables), never assume an
    // APK/IPA/ZIP is plain text. Archives must be unpacked before calling this gate.
    const bytes = readFileSync(path), text = bytes.toString('utf8'), name = relative(ctx.root, path);
    if (bytes.subarray(0, 2).equals(Buffer.from('PK')) || bytes.subarray(0, 2).equals(Buffer.from([0x1f, 0x8b]))) {
      errors.push(`TEXT_RELEASE_ARCHIVE ${name} must be unpacked before scanning`); continue;
    }
    const utf16 = bytes.toString('utf16le');
    if ([text, utf16, name].some((s) => branded.test(s))) errors.push(`TEXT_FOREIGN_BRAND ${name} contains a prohibited product name or host`);
    if ([text, utf16, name].some((s) => fixture.test(s)) || markers.some((s) => text.includes(s) || utf16.includes(s))) errors.push(`TEXT_RELEASE_FIXTURE ${name} contains fixture data or references`);
    if ([text, utf16].flatMap((s) => copyStrings(s, name)).some((s) => forbidden.test(s))) errors.push(`TEXT_FORBIDDEN_COPY ${name} contains prohibited product copy`);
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
