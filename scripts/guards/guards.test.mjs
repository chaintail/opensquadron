import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { secretFindings } from './content.mjs';

const guards = resolve('scripts/guards');
function fixture(t, extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'opensquadron-f08-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (path, text) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
  const manifest = (name, deps = {}) => JSON.stringify({ name: `@opensquadron/${name}`, type: 'module',
    exports: { '.': './src/index.ts', ...(name === 'agent' || name === 'mcp' ? { './server': './src/server.ts' } : {}) }, dependencies: deps });
  git('init', '-b', 'main');
  // Preserve the host's configured identity. A bare runner may lack a default.
  if (spawnSync('git', ['var', 'GIT_AUTHOR_IDENT'], { cwd: root }).status !== 0) {
    git('config', 'user.name', 'guard-test'); git('config', 'user.email', 'guard-test@example.invalid');
  }
  write('OWNERS.md', '# OWNERS\n```\nF-08: scripts/guards/**\nWEB-01: apps/web/**\nF-02: packages/contracts/**\nOTHER-01: packages/agent/**\n```\n');
  write('scripts/guards/owned.txt', 'owned\n');
  write('apps/web/package.json', manifest('web'));
  write('apps/web/src/index.ts', 'export {};\n');
  for (const name of ['contracts', 'risk', 'policy', 'agent', 'mcp', 'market']) {
    write(`packages/${name}/package.json`, manifest(name));
    write(`packages/${name}/src/index.ts`, 'export {};\n');
  }
  write('packages/agent/src/server.ts', 'export {};\n');
  for (const [path, content] of Object.entries(extra)) write(path, content);
  git('add', '.'); git('commit', '-m', 'guard baseline'); git('checkout', '-b', 'task/F-08');
  const run = (name, ...args) => spawnSync(process.execPath, [join(guards, name), '--root', root, '--base', 'main', ...args], { encoding: 'utf8' });
  const expect = (name, code, ...args) => {
    const result = run(name, ...args), output = result.stdout + result.stderr;
    assert.equal(result.status, code ? 1 : 0, output);
    if (code) assert.ok(output.includes(code), output);
    else assert.ok(output.includes('PASS'), output);
    return output;
  };
  return { root, write, git, run, expect };
}

test('clean owned pull request passes all five guards', (t) => {
  const f = fixture(t); f.write('scripts/guards/new.mjs', 'export {};'); f.expect('all');
});

test('acceptance: a 64-byte key array is rejected without echoing its values', (t) => {
  const f = fixture(t), bytes = Array.from({ length: 64 }, (_, i) => String(i)).join(',');
  f.write('scripts/guards/key.json', `[${bytes}]`); f.git('add', '.'); f.git('commit', '-m', 'key array');
  const output = f.expect('secret-scan', 'SECRET_KEY_ARRAY_64'); assert.ok(!output.includes(bytes));
});

test('browser dependency walk catches indirect server re-exports and secrets', (t) => {
  const f = fixture(t); f.write('apps/web/src/index.ts', "import '@opensquadron/market';");
  f.write('packages/market/src/index.ts', "export * from './feed.ts';");
  f.write('packages/market/src/feed.ts', "export * from '@opensquadron/agent/server';");
  f.expect('check-boundaries', 'BOUNDARY_SERVER_IMPORT');
  f.write('packages/market/src/feed.ts', 'export const setting = process.env.HELIUS_API_KEY;');
  f.expect('check-boundaries', 'BOUNDARY_CLIENT_SECRET');
});

test('agent public index cannot re-export its server entry', (t) => {
  const f = fixture(t); f.write('packages/agent/src/index.ts', "export * from './server.ts';");
  f.expect('check-boundaries', 'BOUNDARY_SERVER_IMPORT');
});

test('release gate catches fixtures, foreign hosts, forbidden copy and packed archives', (t) => {
  const f = fixture(t); const release = join(f.root, 'dist');
  f.write('dist/app.js', 'const title="Squadrons";'); f.expect('text-gate', undefined, '--release', release);
  for (const [text, code] of [['"Fixture Squadron"', 'TEXT_RELEASE_FIXTURE'], ['"https://api.tryfolio.com"', 'TEXT_FOREIGN_BRAND'], ['"Sample squadron"', 'TEXT_FORBIDDEN_COPY'], ['PK\x03\x04', 'TEXT_RELEASE_ARCHIVE']]) {
    f.write('dist/app.js', text); f.expect('text-gate', code, '--release', release);
  }
});

test('empty release output fails closed and missing refs cannot pass', (t) => {
  const f = fixture(t); mkdirSync(join(f.root, 'dist')); f.expect('text-gate', 'TEXT_RELEASE_EMPTY', '--release', join(f.root, 'dist'));
  assert.equal(f.run('check-frozen', '--base', 'missing-ref').status, 2);
});

test('secret formats: typed, commented, hexadecimal, native arrays and serialized keys', () => {
  const values = Array.from({ length: 64 }, (_, i) => `0x${i.toString(16)}`).join(',/* byte */');
  for (const source of [`new Uint8Array([${values}])`, `byteArrayOf(${values})`, `[${values},]`]) {
    assert.ok(secretFindings(source, 'key').some((s) => s.startsWith('SECRET_KEY_ARRAY_64')));
  }
  assert.deepEqual(secretFindings('[1, 2, 3]', 'safe'), []);
  assert.ok(secretFindings('-----BEGIN ' + 'PRIVATE KEY-----', 'key').length);
  assert.ok(secretFindings('const apiKey = "' + 'A'.repeat(32) + '";', 'key').length);
  assert.ok(secretFindings('https://rpc.test/?api-key=' + 'z'.repeat(32), 'key').length);
  assert.ok(secretFindings('const token = "gh' + 'p_' + 'b'.repeat(40) + '";', 'key').length);
});

test('a credential committed then deleted still fails the PR secret scan', (t) => {
  const f = fixture(t); f.write('scripts/guards/secret.txt', '-----BEGIN ' + 'PRIVATE KEY-----');
  f.git('add', '.'); f.git('commit', '-m', 'credential'); f.git('rm', 'scripts/guards/secret.txt'); f.git('commit', '-m', 'delete credential');
  f.expect('secret-scan', 'SECRET_PRIVATE_KEY');
});

test('full-history mode checks baseline secrets', (t) => {
  const f = fixture(t, { 'old-secret.txt': '-----BEGIN ' + 'PRIVATE KEY-----' });
  f.expect('secret-scan'); f.expect('secret-scan', 'SECRET_PRIVATE_KEY', '--history');
});

test('minified release fixture identities are detected without fixture labels', (t) => {
  const f = fixture(t); f.write('packages/contracts/fixtures/core/treasury.json', JSON.stringify({ multisig: 'RecordedTreasuryIdentity12345', memo: 'A distinctive recorded invoice' }));
  f.write('dist/app.js', 'const a={multisig:"RecordedTreasuryIdentity12345"};');
  f.expect('text-gate', 'TEXT_RELEASE_FIXTURE', '--release', 'dist');
});

test('existing non-secret exceptions cannot exempt changed files or a credential in another path', (t) => {
  const f = fixture(t); const bytes = Array(64).fill('0').join(',');
  f.write('packages/vectors/out/squads/accounts.json', `[${bytes}]`);
  f.expect('secret-scan', 'SECRET_KEY_ARRAY_64');
  f.write('apps/web/src/app/settings.test.ts', 'const url = "https://' + 'user:password' + '@rpc.example";');
  f.expect('secret-scan', 'SECRET_CREDENTIAL_URL');
});

// Reduced from the URL encoder and CSV formatter in the application bundles.
// Both used to reverse the meaning of quotes in the following DOM options.
const beforeForm = [
  'const clean=s=>s.replace(/\\//g,`_`);const lines=rows.join(`\n`);',
  'function csv(v){return /[",\\r\\n]/.test(v)?`"${v.replace(/"/g,`""`)}"`:v}',
];

test('regular expressions cannot turn DOM keys into text or hide the corresponding display value', (t) => {
  const f = fixture(t);
  for (const prefix of beforeForm) {
    f.write('dist/input.js', prefix + 'const input={type:`text`,placeholder:`Wallet`};');
    f.expect('text-gate', undefined, '--release', 'dist');
    for (const label of ['`Sample`', '"Demo"', '`${ready ? "Ready" : "Coming soon"}`']) {
      f.write('dist/input.js', prefix + 'const input={type:`text`,placeholder:' + label + '};');
      f.expect('text-gate', 'TEXT_FORBIDDEN_COPY', '--release', 'dist');
    }
  }
});

test('a URL before a key array cannot masquerade as a line comment', () => {
  const bytes = Array(64).fill('1').join(',');
  assert.ok(secretFindings('const url="https://rpc.example"; const key=[' + bytes + '];', 'keys').some((s) => s.startsWith('SECRET_KEY_ARRAY_64')));
});

function mappedRelease(f, own = 'Squadrons', vendor = 'Sample placeholder fixtures') {
  const code = [`console.log(${JSON.stringify(vendor)});`, `console.log(${JSON.stringify(own)});`];
  f.write('dist/app.js', code.join('\n') + '\n//# sourceMappingURL=app.js.map');
  const map = { version: 3, sources: ['../node_modules/react-dom/index.js', '../apps/web/src/index.ts'],
    sourcesContent: code, names: [], mappings: 'AAAA;ACAA' };
  f.write('dist/app.js.map', JSON.stringify(map));
  return map;
}

test('release provenance permits vendor copy and checks our bundled strings and source map content', (t) => {
  const f = fixture(t);
  mappedRelease(f);
  f.expect('text-gate', undefined, '--release', 'dist');
  mappedRelease(f, 'Sample');
  f.expect('text-gate', 'TEXT_FORBIDDEN_COPY', '--release', 'dist');
  const map = mappedRelease(f, 'Sample');
  // A stale map cannot hide what our module actually contributed to the bundle.
  map.sourcesContent[1] = 'console.log("Squadrons");';
  f.write('dist/app.js.map', JSON.stringify(map));
  f.expect('text-gate', 'TEXT_FORBIDDEN_COPY', '--release', 'dist');
  mappedRelease(f);
  f.write('dist/vendor.js', 'console.log("Sample");');
  f.expect('text-gate', 'TEXT_FORBIDDEN_COPY', '--release', 'dist');
});

test('release provenance works without embedded sources and never exempts unmapped text', (t) => {
  const f = fixture(t), map = mappedRelease(f);
  delete map.sourcesContent;
  f.write('dist/app.js.map', JSON.stringify(map));
  f.expect('text-gate', undefined, '--release', 'dist');
  map.mappings = 'AAAA;A';
  f.write('dist/app.js.map', JSON.stringify(map));
  f.write('dist/app.js', 'console.log("Squadrons");\nconsole.log("Sample");');
  f.expect('text-gate', 'TEXT_FORBIDDEN_COPY', '--release', 'dist');
});

test('release map references and malformed mappings fail closed', (t) => {
  const f = fixture(t);
  f.write('dist/app.js', 'console.log("Squadrons");\n//# sourceMappingURL=missing.map');
  f.expect('text-gate', 'TEXT_RELEASE_MAP', '--release', 'dist');
  const map = mappedRelease(f);
  map.mappings = '!';
  f.write('dist/app.js.map', JSON.stringify(map));
  assert.equal(f.run('text-gate', '--release', 'dist').status, 2);
});

test('workspace modules under node_modules remain first-party release code', (t) => {
  const f = fixture(t), map = mappedRelease(f, 'Sample');
  map.sources[1] = '../node_modules/@opensquadron/ui-web/src/index.ts';
  map.sourcesContent[1] = 'console.log("Squadrons");';
  f.write('dist/app.js.map', JSON.stringify(map));
  f.expect('text-gate', 'TEXT_FORBIDDEN_COPY', '--release', 'dist');
  // A third-party dependency nested within a workspace remains third-party.
  map.sources[1] = '../node_modules/@opensquadron/ui-web/node_modules/provider/index.js';
  f.write('dist/app.js.map', JSON.stringify(map));
  f.expect('text-gate', undefined, '--release', 'dist');
});

test('real bundled multiline vendor strings pass while our generated copy still fails', async (t) => {
  const { build } = await import('esbuild');
  const f = fixture(t);
  f.write('node_modules/provider/index.js', 'export const text=`<div>We can\'t find a wallet.</div>\n<div class="permission-prompt-mock">Sample</div>`;');
  f.write('apps/web/src/index.ts', 'import {text} from "provider"; console.log(text,"Squadrons");');
  await build({ entryPoints: [join(f.root, 'apps/web/src/index.ts')], outfile: join(f.root, 'dist/app.js'),
    bundle: true, minify: true, sourcemap: true, target: 'es2022', logLevel: 'silent' });
  f.expect('text-gate', undefined, '--release', 'dist');
  // Keep the bundle and map frozen: change only generated first-party copy.
  const { readFileSync } = await import('node:fs');
  const bundle = readFileSync(join(f.root, 'dist/app.js'), 'utf8');
  f.write('dist/app.js', bundle.replace('Squadrons', 'Sample   '));
  f.expect('text-gate', 'TEXT_FORBIDDEN_COPY', '--release', 'dist');
});
