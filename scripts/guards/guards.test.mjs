import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, renameSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { matches, overlaps } from './globs.mjs';
import { imports } from './modules.mjs';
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

test('glob matching and intersection include unborn paths and zero-depth **', () => {
  for (const [pattern, path] of [['a/**', 'a/b/c'], ['**/x.ts', 'x.ts'], ['a/**/x', 'a/x'], ['a/*/c', 'a/b/c'], ['a/?.ts', 'a/b.ts']]) assert.ok(matches(pattern, path));
  assert.equal(matches('a/*/c', 'a/b/d/c'), false);
  for (const [a, b] of [['a/**', 'a/b/**'], ['**/x.ts', 'a/*.ts'], ['a/**/c', 'a/c'], ['a*/x', '*b/x']]) assert.ok(overlaps(a, b), `${a} ${b}`);
  for (const [a, b] of [['a/**', 'ab/**'], ['a/*.ts', 'a/*.js'], ['a/*/x', 'a/x']]) assert.equal(overlaps(a, b), false, `${a} ${b}`);
  assert.throws(() => overlaps('a/[x]', 'a/x'), /unsupported/);
});

test('clean owned pull request passes all five guards', (t) => {
  const f = fixture(t); f.write('scripts/guards/new.mjs', 'export {};'); f.expect('all');
});

test('acceptance: a foreign-file pull request is rejected distinctly', (t) => {
  const f = fixture(t); f.write('apps/web/src/foreign.ts', 'export {};'); f.git('add', '.'); f.git('commit', '-m', 'foreign edit'); f.expect('check-ownership', 'OWNERSHIP_FOREIGN');
});

test('acceptance: a frozen-file pull request needs exact contract-cr label', (t) => {
  const f = fixture(t); f.write('packages/contracts/src/index.ts', 'export const changed = true;'); f.git('add', '.'); f.git('commit', '-m', 'frozen edit');
  f.expect('check-frozen', 'FROZEN_FILE'); f.expect('check-frozen', 'FROZEN_FILE', '--label', 'not-contract-cr');
  f.expect('check-frozen', undefined, '--label', 'contract-cr');
  // Contract approval does not grant ownership.
  f.expect('check-ownership', 'OWNERSHIP_FOREIGN', '--label', 'contract-cr');
});

test('all frozen classes include deleted files and workspace manifests', (t) => {
  const f = fixture(t);
  for (const path of ['packages/ui-tokens/tokens.json', 'packages/vectors/out/a.json', 'packages/new/package.json', 'apps/server/package.json', 'package-lock.json', 'package.json']) f.write(path, '{}');
  rmSync(join(f.root, 'packages/contracts/src/index.ts'));
  const output = f.expect('check-frozen', 'FROZEN_FILE');
  for (const path of ['tokens.json', 'out/a.json', 'new/package.json', 'server/package.json', 'package-lock.json', 'package.json', 'contracts/src/index.ts']) assert.ok(output.includes(path));
});

test('acceptance: server module imported by web is rejected distinctly', (t) => {
  const f = fixture(t); f.write('apps/web/src/index.ts', "import '@opensquadron/agent/server';"); f.git('add', '.'); f.git('commit', '-m', 'server import');
  f.expect('check-boundaries', 'BOUNDARY_SERVER_IMPORT');
});

test('acceptance: a 64-byte key array is rejected without echoing its values', (t) => {
  const f = fixture(t), bytes = Array.from({ length: 64 }, (_, i) => String(i)).join(',');
  f.write('scripts/guards/key.json', `[${bytes}]`); f.git('add', '.'); f.git('commit', '-m', 'key array');
  const output = f.expect('secret-scan', 'SECRET_KEY_ARRAY_64'); assert.ok(!output.includes(bytes));
});

test('acceptance: overlapping OWNERS globs fail even without matching files', (t) => {
  const f = fixture(t); f.write('OWNERS.md', 'F-08: scripts/guards/**\nOTHER-01: scripts/guards/unborn/**\n');
  f.expect('check-ownership', 'OWNERSHIP_OVERLAP');
});

test('duplicate overlapping patterns within one owner are rejected', (t) => {
  const f = fixture(t); f.write('OWNERS.md', 'F-08: scripts/guards/** scripts/guards/new/*\n');
  f.expect('check-ownership', 'OWNERSHIP_OVERLAP');
});

test('an edited OWNERS record cannot self-authorize a foreign path', (t) => {
  const f = fixture(t); f.write('OWNERS.md', 'F-08: **\n'); f.write('foreign.txt', 'changed');
  f.expect('check-ownership', 'OWNERSHIP_FOREIGN');
});

test('a rename checks both source and destination ownership', (t) => {
  const f = fixture(t); renameSync(join(f.root, 'apps/web/src/index.ts'), join(f.root, 'scripts/guards/moved.ts'));
  const output = f.expect('check-ownership', 'OWNERSHIP_FOREIGN'); assert.ok(output.includes('apps/web/src/index.ts'));
});

test('--head reads committed contents rather than a clean or dirty checkout', (t) => {
  const f = fixture(t); f.write('apps/web/src/index.ts', "import '@opensquadron/agent/server';");
  f.git('add', '.'); f.git('commit', '-m', 'bad boundary'); const bad = f.git('rev-parse', 'HEAD');
  f.write('apps/web/src/index.ts', 'export {};');
  f.expect('check-boundaries'); f.expect('check-boundaries', 'BOUNDARY_SERVER_IMPORT', '--head', bad);
});

test('type-only imports into pure packages pass, runtime imports fail', (t) => {
  const f = fixture(t);
  f.write('packages/risk/src/index.ts', "import type { Price } from '@opensquadron/market';\nexport type { Price };\n"); f.expect('check-boundaries');
  f.write('packages/risk/src/index.ts', "export { price } from '@opensquadron/market';");
  f.expect('check-boundaries', 'BOUNDARY_RUNTIME_DEPENDENCY');
});

test('manifest runtime dependencies of pure packages are rejected', (t) => {
  const f = fixture(t); f.write('packages/policy/package.json', JSON.stringify({ name: '@opensquadron/policy', dependencies: { '@opensquadron/market': '*' } }));
  f.expect('check-boundaries', 'BOUNDARY_RUNTIME_DEPENDENCY');
});

test('deep workspace imports and cross-package relative imports fail', (t) => {
  const f = fixture(t); f.write('packages/market/src/index.ts', "import '@opensquadron/agent/src/server.ts';");
  f.expect('check-boundaries', 'BOUNDARY_DEEP_IMPORT');
  f.write('packages/market/src/index.ts', "export * from '../../agent/src/server.ts';");
  f.expect('check-boundaries', 'BOUNDARY_DEEP_IMPORT');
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

test('computed client loads fail; import.meta.glob is supported', (t) => {
  const f = fixture(t); f.write('apps/web/src/index.ts', 'const x = import.meta.glob("./features/*/route.tsx");'); f.expect('check-boundaries');
  f.write('apps/web/src/index.ts', 'const x = import(somePath);'); f.expect('check-boundaries', 'BOUNDARY_DYNAMIC_IMPORT');
});

test('static dynamic imports, require, escaped names and node builtins fail in browser', (t) => {
  const f = fixture(t);
  for (const source of ["const x = import('@opensquadron/agent/server');", "const x = require('node:fs');", "import 'express';", "import '@opensquadron/agent/ser\\u0076er';", 'const x = import(`node:sqlite`);']) {
    f.write('apps/web/src/index.ts', source); f.expect('check-boundaries', 'BOUNDARY_SERVER_IMPORT');
  }
});

test('module extraction ignores comments/ordinary strings and recognizes inline type imports', () => {
  const edges = imports('// import "node:fs";\nconst x = "require(\'node:fs\')";\nimport { type A, type B } from "@opensquadron/contracts";\nexport * from "./read.ts";');
  assert.equal(edges.length, 2); assert.equal(edges[0].typeOnly, true); assert.equal(edges[1].specifier, './read.ts');
});

test('foreign product branding and forbidden UI copy fail; tests and legal docs stay usable', (t) => {
  const f = fixture(t); f.write('apps/web/src/index.ts', 'export const title = "Folio";'); f.expect('text-gate', 'TEXT_FOREIGN_BRAND');
  f.write('apps/web/src/index.ts', 'export const title = "Coming soon";'); f.expect('text-gate', 'TEXT_FORBIDDEN_COPY');
  f.write('apps/web/src/index.ts', 'export const title = "Squadrons";');
  f.write('docs/decisions/licence.md', 'Folio licence notice'); f.write('apps/web/src/view.test.ts', 'const title = "partner sample";'); f.expect('text-gate');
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

test('symlinks are rejected instead of following files outside the repository', (t) => {
  const f = fixture(t); symlinkSync('/etc/passwd', join(f.root, 'scripts/guards/external.txt'));
  assert.equal(f.run('secret-scan').status, 2);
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

test('Node-only test/config tools are allowed unless imported into the client', (t) => {
  const f = fixture(t); f.write('apps/web/src/tool.check.ts', "import 'node:fs';");
  f.write('apps/web/src/tool.test.ts', "import 'node:test';");
  f.write('apps/web/vite.config.ts', "import 'node:path';"); f.expect('check-boundaries');
  f.write('apps/web/src/index.ts', "import './tool.test.ts';"); f.expect('check-boundaries', 'BOUNDARY_SERVER_IMPORT');
});


test('frozen edits retain their diagnostic even if a proposed manifest is invalid', (t) => {
  const f = fixture(t); f.write('packages/agent/package.json', '{'); f.expect('check-frozen', 'FROZEN_FILE');
});


test('server imports inside template interpolation cannot hide from the browser walk', (t) => {
  const f = fixture(t); f.write('apps/web/src/index.ts', 'const text = `${import("node:fs")}`;');
  f.expect('check-boundaries', 'BOUNDARY_SERVER_IMPORT');
});


test('existing non-secret exceptions cannot exempt changed files or a credential in another path', (t) => {
  const f = fixture(t); const bytes = Array(64).fill('0').join(',');
  f.write('packages/vectors/out/squads/accounts.json', `[${bytes}]`);
  f.expect('secret-scan', 'SECRET_KEY_ARRAY_64');
  f.write('apps/web/src/app/settings.test.ts', 'const url = "https://' + 'user:password' + '@rpc.example";');
  f.expect('secret-scan', 'SECRET_CREDENTIAL_URL');
});


test('release copy checks permit an input placeholder property and reject its forbidden label', (t) => {
  const f = fixture(t); f.write('dist/app.js', 'const input={placeholder:"Enter address"};');
  f.expect('text-gate', undefined, '--release', 'dist');
  f.write('dist/app.js', 'const input={label:"Placeholder"};'); f.expect('text-gate', 'TEXT_FORBIDDEN_COPY', '--release', 'dist');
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

test('source and generated scripts inspect conditionals, escapes, divisions and template expressions', (t) => {
  const f = fixture(t);
  f.write('apps/web/src/form.tsx', 'const term=/["/]/g; const panel=<input placeholder="Wallet" />;');
  f.write('dist/input.js', 'const fields={"placeholder":"Amount"};');
  f.expect('text-gate', undefined, '--release', 'dist');
  for (const code of [
    'const title=ready?"Demo":"Ready";',
    'const label="Sa\\u{6D}ple\\n";',
    'const title=`${/[",]/.test(q) ? `Sample` : "Ready"}`;',
    'const title=`Sample${name}label`;',
    'const label=x / "Sample" / y;',
    'const cost=fee++ / "Sample" / scale;',
    'const message=lookup.return / "Demo" / d;',
  ]) {
    f.write('dist/input.js', code);
    f.expect('text-gate', 'TEXT_FORBIDDEN_COPY', '--release', 'dist');
  }
  f.write('apps/web/src/form.tsx', beforeForm[0] + 'const field=<input placeholder="Sample" />;');
  f.expect('text-gate', 'TEXT_FORBIDDEN_COPY');
});

test('a real minified form with both slash patterns retains source and generated checks', async (t) => {
  const { build } = await import('esbuild');
  const f = fixture(t);
  const source = 'apps/web/src/form.tsx';
  const compile = async (text) => {
    f.write(source, beforeForm.join('\n') + '\nrender(<input placeholder="' + text + '" value={csv(clean(lines))} />);');
    await build({ entryPoints: [join(f.root, source)], outfile: join(f.root, 'dist/form.js'),
      bundle: true, minify: true, sourcemap: true, target: 'es2022', logLevel: 'silent' });
  };
  await compile('Wallet');
  f.expect('text-gate', undefined, '--release', 'dist');
  await compile('Sample');
  const findings = f.expect('text-gate', 'TEXT_FORBIDDEN_COPY', '--release', 'dist');
  assert.match(findings, /TEXT_FORBIDDEN_COPY dist\/form\.js /);
  assert.match(findings, /TEXT_FORBIDDEN_COPY apps\/web\/src\/form\.tsx /);
});

test('original scripts distinguish private syntax from data, loaders, display text and public references', (t) => {
  const f = fixture(t);
  const mapped = text => f.write('dist/form.js.map', JSON.stringify({
    version: 3, names: [], mappings: 'AAAA', sources: ['../apps/web/src/form.tsx'], sourcesContent: [text],
  }));
  f.write('dist/form.js', 'console.log("Wallet");\n//# sourceMappingURL=form.js.map');
  const syntax = '/* A fixture for <small>Sample</small> */\nlet fixture: Loader | null = null;\n' +
    'function get(){const fixture = useContext(dev); return fixture ? fixture() : null}';
  mapped(syntax);
  f.expect('text-gate', undefined, '--release', 'dist');
  for (const reference of [
    'const load=()=>import("./fixture/local.ts")',
    'const load=()=>import("./fi\\u0078ture/local.ts")',
    'const ref=`./fixture/${kind}`',
    'export const fixture = make()',
    'import { fixture } from "./hidden.ts"',
    'const fixture = make(); const publicData = {fixture}',
    'const fixture = make(); export default fixture',
    'const ref=window.fixture',
    'const ref={fixture: true}',
    'const ref="RecordedTreasuryIdentity12345"',
    'const ref="Rec\\u006FrdedTreasuryIdentity12345"',
    '// RecordedTreasuryIdentity12345',
  ]) {
    f.write('apps/web/fixtures/ledger.json', '{"multisig":"RecordedTreasuryIdentity12345"}');
    mapped(reference);
    f.expect('text-gate', 'TEXT_RELEASE_FIXTURE', '--release', 'dist');
  }
  mapped(syntax + '\nconst text=<small>Sample</small>');
  f.expect('text-gate', 'TEXT_FORBIDDEN_COPY', '--release', 'dist');
  mapped(syntax);
  f.write('dist/form.js', 'const fixture = make();');
  f.expect('text-gate', 'TEXT_RELEASE_FIXTURE', '--release', 'dist');
});

test('a URL before a key array cannot masquerade as a line comment', () => {
  const bytes = Array(64).fill('1').join(',');
  assert.ok(secretFindings('const url="https://rpc.example"; const key=[' + bytes + '];', 'keys').some((s) => s.startsWith('SECRET_KEY_ARRAY_64')));
});


test('declared contract fixture export patterns support nested paths', (t) => {
  const f = fixture(t); f.write('packages/contracts/package.json', JSON.stringify({ name: '@opensquadron/contracts', exports: { '.': './src/index.ts', './fixtures/*': './fixtures/*' } }));
  f.write('packages/contracts/fixtures/core/input.json', '{}');
  f.write('packages/market/src/index.ts', "import data from '@opensquadron/contracts/fixtures/core/input.json' with { type: 'json' };");
  f.expect('check-boundaries');
});

test('provider-owned exact identifiers pass while the same word in UI copy fails', (t) => {
  const f = fixture(t);
  const provider = 'packages/market/src/coingecko/index.ts';
  const identifiers = 'export const plan="demo"; export const header="x-cg-demo-api-key";';
  f.write(provider, identifiers);
  f.write('packages/market/src/coingecko/README.md', '| demo | `x-cg-demo-api-key` |\nUse `demo`.');
  f.expect('text-gate');
  f.write('apps/web/src/index.ts', 'export const title="demo";');
  f.expect('text-gate', 'TEXT_FORBIDDEN_COPY');
  f.write('apps/web/src/index.ts', 'export {};');
  f.write(provider, identifiers + 'export const title="Demo squadron";');
  f.expect('text-gate', 'TEXT_FORBIDDEN_COPY');
  f.write(provider, identifiers + 'export const header2="x-cg-demo-api-key-extra";');
  f.expect('text-gate', 'TEXT_FORBIDDEN_COPY');
});

test('whole-tree ownership on main covers tracked and new paths without needing a task', (t) => {
  const f = fixture(t, { 'OWNERS.md': 'F-01: OWNERS.md\nF-08: scripts/guards/**\nWEB-01: apps/web/**\nPKG-01: packages/**\n' });
  f.git('checkout', 'main');
  f.expect('check-ownership');
  f.write('unowned.txt', 'new');
  f.expect('check-ownership', 'OWNERSHIP_UNOWNED');
  f.git('add', 'unowned.txt'); f.git('commit', '-m', 'unowned control');
  f.expect('check-ownership', 'OWNERSHIP_UNOWNED', '--head', 'HEAD');
  f.expect('check-ownership', undefined, '--head', 'HEAD~1');
  f.git('checkout', '-b', 'task/unlisted');
  f.expect('check-ownership', 'OWNERSHIP_UNOWNED', '--whole-tree');
});

test('release PRs and detached CI verify the whole tree, task branches remain restricted', (t) => {
  const f = fixture(t, { 'OWNERS.md': 'F-01: OWNERS.md\nF-08: scripts/guards/**\nWEB-01: apps/web/**\nPKG-01: packages/**\n' });
  f.git('checkout', '-b', 'dev');
  f.write('apps/web/src/view.ts', 'export {};');
  f.expect('check-ownership');
  f.expect('check-ownership', 'OWNERSHIP_FOREIGN', '--task', 'F-08');
  f.git('checkout', '--detach');
  f.expect('check-ownership', undefined, '--head', 'HEAD');
  f.write('no-owner.txt', 'unassigned');
  f.expect('check-ownership', 'OWNERSHIP_UNOWNED');
  f.git('checkout', '-b', 'task/not-registered');
  f.expect('check-ownership', 'OWNERSHIP_TASK');
  f.git('checkout', 'task/F-08');
  f.expect('check-ownership', 'OWNERSHIP_FOREIGN');
});

test('whole-tree ownership still rejects unborn overlapping globs', (t) => {
  const f = fixture(t);
  f.write('OWNERS.md', 'F-01: **\nF-08: unborn/**\n');
  f.expect('check-ownership', 'OWNERSHIP_OVERLAP', '--whole-tree');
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

test('release map attribution preserves path-scoped provider exceptions', (t) => {
  const f = fixture(t), map = mappedRelease(f, 'demo');
  map.sources[1] = '../packages/market/src/coingecko/index.ts';
  f.write('dist/app.js.map', JSON.stringify(map));
  f.expect('text-gate', undefined, '--release', 'dist');
  map.sources[1] = '../apps/web/src/index.ts';
  f.write('dist/app.js.map', JSON.stringify(map));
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
